import { deviceTypeBase } from "../../lib/device-types";
import { formatVlanLabel } from "../../lib/network-labels";
import type {
  Device, DeviceStatus, DeviceTypeDefinition, IpAssignment, Port, PortLink,
  Rack, Room, Subnet, Vlan, WifiClientAssociation, WifiRadio, WifiSsid,
} from "../../lib/types";

export type Owner = { kind: "device" | "vlan" | "ssid"; id: string };
export type Point = { x: number; y: number };
export type CanvasMove = Owner & { expected: Point | null; position: Point | null };
export type Health = { id: string; status: DeviceStatus; monitors: number; passing: number; failing: number };
export interface CanvasData {
  positions: (Owner & Point)[];
  dockerIds: string[];
  lxcIds: string[];
  documentationLinks: { deviceId: string; documentationPageId: string }[];
  health: Health[];
  inferredLinks?: { fromDeviceId: string; toDeviceId: string; source: string }[];
}

export interface Inventory {
  lab: { id: string };
  devices: Device[];
  deviceTypes: DeviceTypeDefinition[];
  ports: Port[];
  portLinks: PortLink[];
  rooms: Room[];
  racks: Rack[];
  vlans: Vlan[];
  subnets: Subnet[];
  ipAssignments: IpAssignment[];
  wifiSsids: WifiSsid[];
  wifiRadios: WifiRadio[];
  wifiClientAssociations: WifiClientAssociation[];
}

export const categories = [
  "router", "firewall", "switch", "ap", "vlan", "ssid", "server", "storage",
  "vm", "lxc", "docker", "container", "endpoint", "iot", "other",
] as const;
export type Category = (typeof categories)[number];
export type LogicalNode = Owner & {
  key: string;
  category: Category;
  name: string;
  device?: Device;
  health?: Health;
  position?: Point;
};
export type LogicalLink = {
  source: string;
  target: string;
  type: "host" | "cable" | "wifi" | "vlan" | "ssid" | "inferred";
  evidence?: string;
};
export type GroupBy = "host" | "room" | "rack" | "vlan" | "ssid";
export type LogicalGroup = {
  key: string;
  name: string;
  anchor?: string;
  members: Set<string>;
};
export type LogicalGraph = {
  nodes: Map<string, LogicalNode>;
  links: LogicalLink[];
  groups: Record<GroupBy, Map<string, LogicalGroup>>;
};

function categoryFor(d: Device, types: DeviceTypeDefinition[], docker: Set<string>, lxc: Set<string>): Category {
  const base = deviceTypeBase(d.deviceType, types);
  const labels = new Set([d.deviceType, ...(d.tags ?? [])].map(value => value.trim().toLowerCase()));
  if (docker.has(d.id)) return "docker";
  if (lxc.has(d.id)) return "lxc";
  if (base === "container") {
    if (labels.has("lxc") || /^lxc( container)?$/i.test(d.model ?? "")) return "lxc";
    if (labels.has("docker") || /^docker$/i.test(d.manufacturer ?? "")) return "docker";
  }
  if (labels.has("iot")) return "iot";
  if (d.deviceType === "lxc" || d.deviceType === "docker") return d.deviceType;
  return categories.find(kind => kind === base && kind !== "vlan" && kind !== "ssid") ?? "other";
}

export const ownerKey = ({ kind, id }: Owner) => kind + ":" + id;
const deviceKey = (id: string) => "device:" + id;
const pair = (a: string, b: string) => JSON.stringify([a, b].sort());

export function logicalGraph(inventory: Inventory, data: CanvasData): LogicalGraph {
  const nodes = new Map<string, LogicalNode>();
  const groups: LogicalGraph["groups"] = {
    host: new Map(), room: new Map(), rack: new Map(), vlan: new Map(), ssid: new Map(),
  };
  const links: LogicalLink[] = [];
  const pins = new Map(data.positions.map(p => [ownerKey(p), { x: p.x, y: p.y }]));
  const docker = new Set(data.dockerIds);
  const lxc = new Set(data.lxcIds);
  const health = new Map(data.health.map(h => [h.id, h]));
  const local = (row: { labId: string }) => row.labId === inventory.lab.id;
  const devices = inventory.devices.filter(local);
  const rooms = new Map(inventory.rooms.filter(local).map(r => [r.id, r.name]));
  const racks = new Map(inventory.racks.filter(local).map(r => [r.id, r]));
  const add = (node: Omit<LogicalNode, "key">) => {
    const key = ownerKey(node);
    nodes.set(key, { ...node, key, position: pins.get(key) });
  };
  for (const d of devices) {
    add({
      kind: "device", id: d.id, category: categoryFor(d, inventory.deviceTypes, docker, lxc),
      name: d.displayName || d.hostname, device: d, health: health.get(d.id),
    });
  }
  for (const v of inventory.vlans.filter(local)) {
    add({ kind: "vlan", id: v.id, category: "vlan", name: formatVlanLabel(v, " · ") });
  }
  const ssids = new Map(inventory.wifiSsids.filter(local).map(s => [s.id, s]));
  for (const s of ssids.values()) add({ kind: "ssid", id: s.id, category: "ssid", name: s.name });

  const documented = new Set<string>();
  const seen = new Set<string>();
  function connect(source: string, target: string, type: LogicalLink["type"], evidence?: string, hidden = false) {
    if (source === target || !nodes.has(source) || !nodes.has(target)) return;
    const key = pair(source, target);
    if (type === "inferred" && documented.has(key)) return;
    if (type !== "inferred") documented.add(key);
    if (hidden || seen.has(type + key)) return;
    seen.add(type + key);
    links.push({ source, target, type, evidence });
  }
  function member(by: GroupBy, key: string, child: string, placeName?: string) {
    const name = placeName ?? nodes.get(key)?.name;
    if (name == null || key === child || !nodes.has(child)) return;
    let group = groups[by].get(key);
    if (!group) {
      group = { key, name, anchor: placeName == null ? key : undefined, members: new Set() };
      groups[by].set(key, group);
    }
    group.members.add(child);
  }
  function vlanMember(key: string, vlanId?: string | null) {
    if (!vlanId) return;
    connect("vlan:" + vlanId, key, "vlan");
    member("vlan", "vlan:" + vlanId, key);
  }

  for (const device of devices) {
    const key = deviceKey(device.id);
    if (device.parentDeviceId) {
      const parent = deviceKey(device.parentDeviceId);
      connect(parent, key, "host");
      member("host", parent, key);
    }
    let location: Device | undefined = device;
    const visited = new Set<string>();
    while (location && !visited.has(location.id)) {
      visited.add(location.id);
      const rack = location.rackId ? racks.get(location.rackId) : undefined;
      const roomId = rack?.roomId ?? location.roomId;
      const room = roomId ? rooms.get(roomId) : undefined;
      if (rack || room) {
        if (room) member("room", "room:" + roomId, key, room);
        if (rack) member("rack", "rack:" + rack.id, key, [room, rack.name].filter(Boolean).join(" / "));
        break;
      }
      location = location.parentDeviceId ? nodes.get(deviceKey(location.parentDeviceId))?.device : undefined;
    }
  }
  const ports = new Map(inventory.ports.filter(p => nodes.has(deviceKey(p.deviceId))).map(p => [p.id, p]));
  for (const port of ports.values()) {
    vlanMember(deviceKey(port.deviceId), port.vlanId);
    for (const id of port.allowedVlanIds ?? []) vlanMember(deviceKey(port.deviceId), id);
  }
  for (const link of inventory.portLinks) {
    const from = ports.get(link.fromPortId), to = ports.get(link.toPortId);
    if (from && to) connect(deviceKey(from.deviceId), deviceKey(to.deviceId), "cable",
      from.name + " ↔ " + to.name, link.visible === false);
  }
  const subnets = new Map(inventory.subnets.filter(local).map(s => [s.id, s]));
  for (const ip of inventory.ipAssignments) {
    if (ip.integrity && ip.integrity.state !== "ok") continue;
    const id = ip.deviceId ?? ip.vmId ?? ip.containerId ?? (ip.portId && ports.get(ip.portId)?.deviceId);
    if (id) vlanMember(deviceKey(id), subnets.get(ip.subnetId)?.vlanId);
  }
  for (const ssid of ssids.values()) vlanMember("ssid:" + ssid.id, ssid.vlanId);
  for (const radio of inventory.wifiRadios) {
    for (const id of radio.ssidIds) connect(deviceKey(radio.apDeviceId), "ssid:" + id, "ssid");
  }
  for (const client of inventory.wifiClientAssociations) {
    const key = deviceKey(client.clientDeviceId);
    connect(deviceKey(client.apDeviceId), key, "wifi");
    const ssid = client.ssidId && ssids.get(client.ssidId);
    if (ssid) {
      connect("ssid:" + ssid.id, key, "ssid");
      member("ssid", "ssid:" + ssid.id, key);
      if (ssid.vlanId) member("vlan", "vlan:" + ssid.vlanId, key);
    }
  }
  // Existing relationships, including deliberately hidden cables, win in either direction.
  for (const link of data.inferredLinks ?? []) {
    connect(deviceKey(link.fromDeviceId), deviceKey(link.toDeviceId), "inferred", link.source);
  }
  return { nodes, groups, links };
}

export type Filters = {
  by: GroupBy;
  focus?: string;
  collapsed: Set<string>;
  hidden: Set<Category | "unmanaged">;
  search: string;
  inferred: boolean;
};

export const nodeSize = { width: 212, height: 82 };
export function projectCanvas(graph: LogicalGraph, filters: Filters) {
  const { by, search, collapsed, hidden, inferred } = filters;
  const groups = graph.groups[by];
  const focus = filters.focus && groups.get(filters.focus);
  const groupFor = new Map<string, LogicalGroup>();
  const excluded = new Set<string>();
  for (const group of groups.values()) {
    if (focus && group !== focus) continue;
    if (group.anchor) groupFor.set(group.anchor, group);
    for (const key of group.members) {
      if (!groupFor.has(key)) groupFor.set(key, group);
    }
    if (!collapsed.has(group.key)) continue;
    const pending = [...group.members];
    while (pending.length) {
      const key = pending.pop()!;
      if (key === group.anchor || excluded.has(key)) continue;
      excluded.add(key);
      if (by === "host") pending.push(...(groups.get(key)?.members ?? []));
    }
  }
  const query = search.trim().toLowerCase();
  const visible = [...graph.nodes.values()].filter(n =>
    !excluded.has(n.key) && (!focus || groupFor.has(n.key)) && !hidden.has(n.category) &&
    !(hidden.has("unmanaged") && (n.health?.status ?? n.device?.status) === "unmanaged") &&
    (!query || [n.name, n.device?.hostname, n.device?.managementIp, ...(n.device?.tags ?? [])]
      .some(value => value?.toLowerCase().includes(query))),
  );
  const rank = (n: LogicalNode) => categories.indexOf(n.category);
  const segment = (n: LogicalNode) => groupFor.get(n.key)?.key ?? (rank(n) <= 5 ? "0" : "1");
  visible.sort((a, b) => {
    const ga = groupFor.get(a.key), gb = groupFor.get(b.key);
    return (ga?.name ?? "").localeCompare(gb?.name ?? "") ||
      segment(a).localeCompare(segment(b)) ||
      Number(gb?.anchor === b.key) - Number(ga?.anchor === a.key) ||
      rank(a) - rank(b) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
  });

  // Place only unpinned nodes. Reserve all grid slots intersecting any saved
  // rectangle, including pins between cells or temporarily hidden by filters.
  const dx = nodeSize.width + 64, dy = nodeSize.height + 48;
  const occupied = new Set<string>();
  for (const { position } of graph.nodes.values()) {
    if (!position) continue;
    const col = Math.floor(position.x / dx), row = Math.floor(position.y / dy);
    for (const x of [col, col + 1]) for (const y of [row, row + 1]) {
      if (Math.abs(position.x - x * dx) < nodeSize.width && Math.abs(position.y - y * dy) < nodeSize.height)
        occupied.add(x + "," + y);
    }
  }
  const columns = Math.min(10, Math.max(3, Math.ceil(Math.sqrt(visible.length))));
  let index = 0, last: string | undefined;
  const nodes = visible.map(node => {
    const group = groupFor.get(node.key);
    if (node.position) return { node, group, point: node.position };
    if (last !== segment(node)) index = Math.ceil(index / columns) * columns;
    last = segment(node);
    while (occupied.has(index % columns + "," + Math.floor(index / columns))) index++;
    const point = { x: index % columns * dx, y: Math.floor(index / columns) * dy };
    index++;
    return { node, group, point };
  });
  const shown = new Set(visible.map(n => n.key));
  const links = graph.links.filter(l => shown.has(l.source) && shown.has(l.target) && (inferred || l.type !== "inferred"));
  return { nodes, links };
}
