import assert from "node:assert/strict";
import test from "node:test";
import type { Device, Port } from "../../lib/types";
import {
  logicalGraph, projectCanvas,
  type CanvasData, type Filters, type Inventory,
} from "./logical-model";

function fixture() {
  const inventory: Inventory = {
    lab: { id: "lab" }, devices: [], deviceTypes: [], ports: [], portLinks: [], rooms: [], racks: [],
    vlans: [], subnets: [], ipAssignments: [], wifiSsids: [], wifiRadios: [], wifiClientAssociations: [],
  };
  const data: CanvasData = { positions: [], dockerIds: [], lxcIds: [], documentationLinks: [], health: [] };
  const filters: Filters = { by: "host", collapsed: new Set(), hidden: new Set(), search: "", inferred: false };
  function add(id: string, deviceType: string, properties: Partial<Device> = {}) {
    inventory.devices.push({ id, hostname: id, deviceType, labId: "lab", status: "online", ...properties });
  }
  return { inventory, data, add, filters };
}

test("host groups distinguish VMs, LXC, Docker and unclassified containers, including nested VM hosts", () => {
  const { inventory, data, add, filters } = fixture();
  for (const [name, count] of [["TinyHost", 9], ["MiniHost", 5]] as const) {
    add(name, "server");
    for (let i = 0; i < 5; ++i) {
      add(i === 0 && name === "TinyHost" ? "ManagerHub" : name + "-vm-" + i, "vm", { parentDeviceId: name });
    }
    for (let i = 0; i < count; ++i) {
      const id = name + "-lxc-" + i;
      add(id, "container", { parentDeviceId: name, model: i ? "LXC container" : undefined });
      if (!i) data.lxcIds.push(id);
    }
  }
  add("UnNAS", "storage");
  for (const [name, count] of [["ManagerHub", 11], ["UnNAS", 48]] as const) {
    for (let i = 0; i < count; ++i) {
      const id = name + "-docker-" + i;
      add(id, "container", { parentDeviceId: name });
      data.dockerIds.push(id);
    }
  }
  add("unknown", "container");
  const graph = logicalGraph(inventory, data);
  const children = (host: string) => [...graph.groups.host.get("device:" + host)!.members].map(id => graph.nodes.get(id)?.category);
  assert.deepEqual(children("TinyHost"), [...Array(5).fill("vm"), ...Array(9).fill("lxc")]);
  assert.deepEqual(children("MiniHost"), [...Array(5).fill("vm"), ...Array(5).fill("lxc")]);
  assert.deepEqual(children("ManagerHub"), Array(11).fill("docker"));
  assert.deepEqual(children("UnNAS"), Array(48).fill("docker"));
  assert.equal(graph.nodes.get("device:unknown")?.category, "container");
  const collapsed = projectCanvas(graph, { ...filters, collapsed: new Set(["device:TinyHost"]) });
  assert.ok(collapsed.nodes.some(n => n.node.id === "TinyHost"));
  assert.ok(!collapsed.nodes.some(n => n.node.id.startsWith("ManagerHub")));
  const visible = projectCanvas(graph, { ...filters, hidden: new Set(["docker", "lxc"]) });
  assert.equal(visible.nodes.filter(n => n.node.category === "vm").length, 10);
  assert.equal(visible.nodes.length, 14);
});

test("26 clients group under five active SSIDs with radio, VLAN and client evidence only", () => {
  const { inventory, data, add, filters } = fixture();
  add("ap", "ap");
  inventory.vlans.push({ id: "mgmt", vlanId: 20, labId: "lab", name: "Management" });
  for (let i = 0; i < 6; ++i) {
    inventory.wifiSsids.push({ id: "s" + i, labId: "lab", name: "SSID " + i, hidden: false, vlanId: i ? null : "mgmt" });
  }
  inventory.wifiRadios.push({ id: "r", slotName: "a", band: "5ghz", channel: "36", apDeviceId: "ap", ssidIds: ["s0"] });
  for (let i = 0; i < 26; ++i) {
    add("client" + i, "endpoint", { tags: i ? [] : ["IoT"], status: i ? "online" : "unmanaged" });
    inventory.wifiClientAssociations.push({ apDeviceId: "ap", clientDeviceId: "client" + i, ssidId: "s" + (i % 5) });
  }
  const graph = logicalGraph(inventory, data);
  assert.deepEqual([...graph.groups.ssid.values()].map(g => g.members.size), [6, 5, 5, 5, 5]);
  assert.equal(graph.groups.vlan.get("vlan:mgmt")!.members.size, 7);
  assert.equal(graph.links.filter(l => l.type === "wifi").length, 26);
  assert.equal(graph.links.filter(l => l.type === "ssid").length, 27);
  const focus = { ...filters, by: "ssid", focus: "ssid:s0" } as const;
  assert.equal(projectCanvas(graph, focus).nodes.length, 7);
  assert.equal(projectCanvas(graph, { ...focus, search: "IOT" }).nodes.length, 1);
  assert.equal(projectCanvas(graph, { ...focus, hidden: new Set(["unmanaged"]) }).nodes.length, 6);
  assert.equal(projectCanvas(graph, { ...focus, collapsed: new Set(["ssid:s0"]) }).nodes.length, 1);
});

test("documentation supersedes inferred edges in either direction, even when cables are hidden", () => {
  const { inventory, data, add, filters } = fixture();
  for (const id of ["a", "b", "c", "d", "other"]) {
    add(id, "switch", { labId: id === "other" ? "outside" : "lab" });
    inventory.ports.push({ id, name: "Port " + id, deviceId: id } as Port);
  }
  inventory.portLinks = [
    { id: "link", fromPortId: "a", toPortId: "b" },
    { id: "hidden", fromPortId: "a", toPortId: "c", visible: false },
    { id: "outside", fromPortId: "a", toPortId: "other" },
  ];
  data.inferredLinks = ["a", "b", "c", "d", "other", "missing"].map(fromDeviceId => ({ fromDeviceId, toDeviceId: "a", source: "LLDP" }));
  const graph = logicalGraph(inventory, data);
  assert.deepEqual(projectCanvas(graph, filters).links.map(l => l.type), ["cable"]);
  assert.deepEqual(projectCanvas(graph, { ...filters, inferred: true }).links.map(l => l.evidence), ["Port a ↔ Port b", "LLDP"]);
});

test("pinned positions survive grouping, resync, filters and new nodes, and free slots avoid pin overlap", () => {
  const { inventory, data, add, filters } = fixture();
  inventory.rooms.push({ id: "room", name: "Equipment", labId: "lab" });
  inventory.racks.push({ id: "r", roomId: "room", name: "Core", labId: "lab", totalU: 12 });
  add("a", "server", { rackId: "r" });
  add("b", "vm", { parentDeviceId: "a" });
  data.positions = [{ kind: "device", id: "a", x: -2, y: 22 }];
  const first = projectCanvas(logicalGraph(inventory, data), filters);
  assert.deepEqual(first.nodes[0].point, { x: -2, y: 22 });
  assert.ok(first.nodes[1].point.x > 210);
  inventory.devices[0].hostname = "new name";
  add("z", "server", { rackId: "r" });
  const updated = logicalGraph(inventory, data);
  assert.equal(updated.groups.rack.get("rack:r")?.members.size, 3);
  assert.equal(updated.groups.room.get("room:room")?.members.size, 3);
  assert.deepEqual(projectCanvas(updated, { ...filters, by: "room", search: "new" }).nodes[0].point, first.nodes[0].point);
});
