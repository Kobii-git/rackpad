import { networkInterfaces } from "node:os";
import { open } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { db } from "../db.js";
import { NEIGHBOR_INTERFACE } from "./availability-schema.js";
import { createId } from "./ids.js";
import { cidrBounds, cidrContainsHostIp } from "./ip-cidr.js";
import { ValidationError } from "./validation.js";

type NeighborReader = { localCidrs: (name: string) => string[]; table: () => Promise<string> };
const linuxNeighbors: NeighborReader = {
  localCidrs: name => Object.entries(networkInterfaces()).filter(([key]) => key === name)
    .flatMap(([, entries]) => entries ?? [])
    .filter(row => !row.internal && row.family === "IPv4" && row.cidr)
    .map(row => row.cidr!),
  async table() {
    const file = await open("/proc/net/arp", "r");
    try {
      const max = 2 * 1024 * 1024;
      const buffer = Buffer.alloc(max + 1);
      let size = 0;
      while (size <= max) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size);
        if (!bytesRead) return buffer.toString("utf8", 0, size);
        size += bytesRead;
      }
      throw new ValidationError("ARP table exceeds the size limit.");
    } finally {
      await file.close();
    }
  },
};

let reader = linuxNeighbors;
export function setNeighborReaderForTests(value: NeighborReader | null) { reader = value ?? linuxNeighbors; }

export function checkNeighborTarget(labId: string, cidr: string, name: string) {
  if (!NEIGHBOR_INTERFACE.test(name) || process.env.DISCOVERY_MAC_SCAN_MODE?.trim().toLowerCase() === "off") {
    throw new ValidationError("Passive ARP is disabled or the interface name is invalid.");
  }
  const scope = cidrBounds(cidr);
  const subnets = db.prepare("SELECT id FROM subnets WHERE labId=? AND cidr=?").all(labId, cidr);
  if (subnets.length !== 1 || !reader.localCidrs(name).some(local => {
    const { network, broadcast } = cidrBounds(local);
    return scope.network >= network && scope.broadcast <= broadcast;
  })) throw new ValidationError("Select one configured IPv4 subnet on the local interface.");
}

function canonicalMac(value?: string | null) {
  const mac = value?.replaceAll("-", ":").toLowerCase();
  return mac && /^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/.test(mac) &&
    mac !== "00:00:00:00:00:00" && !(parseInt(mac.slice(0,2), 16) & 1) ? mac : null;
}

export async function readNeighbors(labId: string, cidr: string, name: string) {
  checkNeighborTarget(labId, cidr, name);
  let table: string;
  try {
    table = await reader.table();
  } catch {
    throw new ValidationError("The local Linux ARP table is unavailable or too large.");
  }
  const [header, ...lines] = table.split("\n");
  if (!/^IP address\s+HW type\s+Flags\s+HW address\s+Mask\s+Device\s*$/.test(header) || !table.endsWith("\n")) {
    throw new ValidationError("Incomplete local ARP table.");
  }
  const byIp = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const [ip, hardware, flags, rawMac, , device] = line.trim().split(/\s+/);
    if (!device || !isIPv4(ip)) throw new ValidationError("Invalid local ARP table.");
    if (device !== name || hardware !== "0x1" || !(Number(flags) & 2) || !cidrContainsHostIp(cidr, ip)) continue;
    const mac = canonicalMac(rawMac);
    if (!mac) continue;
    if (byIp.has(ip) && byIp.get(ip) !== mac) ambiguous.add(ip);
    byIp.set(ip, mac);
  }
  for (const ip of ambiguous) byIp.delete(ip);
  return byIp;
}

type Observation = { ipAddress: string; macAddress: string | null; hostname?: string | null };
type Presence = Observation & { identity: string; deviceId: string | null; vlanId: string | null;
  ssidId: string | null; firstSeen: string; lastSeen: string; lastScannedAt: string; misses: number };
type Device = { id: string; hostname: string; managementIp: string | null; macAddress: string | null; ssidId: string | null };

function indexUnique(devices: Device[], key: (device: Device) => string | null) {
  const unique = new Map<string, Device | null>();
  for (const device of devices) {
    const value = key(device);
    if (value) unique.set(value, unique.has(value) ? null : device);
  }
  return unique;
}

// Call once per complete source snapshot inside the inbox transaction. Never
// infer absence from a partial or failed collection, or an excluded address.
export function recordPresence(labId: string, cidr: string, source: string, scannedAt: string,
  observations: Observation[], allowed: Set<string> | null) {
  const scope = { labId, cidr, source };
  const previous = db.prepare(`SELECT * FROM discoveryPresence
    WHERE labId=@labId AND cidr=@cidr AND source=@source`).all(scope) as Presence[];
  if (previous.some(row => row.lastScannedAt > scannedAt)) return;
  const devices = db.prepare(`SELECT d.id,d.hostname,d.managementIp,d.macAddress,w.ssidId FROM devices d
    LEFT JOIN wifiClientAssociations w ON w.clientDeviceId=d.id WHERE d.labId=?`).all(labId) as Device[];
  const byMac = indexUnique(devices, d => canonicalMac(d.macAddress));
  const byIp = indexUnique(devices, d => d.managementIp);
  const networks = db.prepare("SELECT vlanId FROM subnets WHERE labId=? AND cidr=?").all(labId, cidr) as { vlanId: string | null }[];
  const vlanId = networks.length === 1 ? networks[0].vlanId : null;
  const pending = new Map(previous.map(row => [row.identity, row]));
  const hosts = observations.filter(host => cidrContainsHostIp(cidr, host.ipAddress) && (!allowed || allowed.has(host.ipAddress)));
  const counts = new Map<string, number>();
  for (const host of hosts) {
    const mac = canonicalMac(host.macAddress);
    if (mac) counts.set(mac, (counts.get(mac) ?? 0) + 1);
  }
  const save = db.prepare(`INSERT INTO discoveryPresence
    (labId,cidr,source,identity,deviceId,ipAddress,macAddress,vlanId,ssidId,firstSeen,lastSeen,lastScannedAt,misses)
    VALUES (@labId,@cidr,@source,@identity,@deviceId,@ipAddress,@macAddress,@vlanId,@ssidId,@firstSeen,@lastSeen,@lastScannedAt,@misses)
    ON CONFLICT(labId,cidr,source,identity) DO UPDATE SET deviceId=excluded.deviceId,ipAddress=excluded.ipAddress,
      macAddress=excluded.macAddress,vlanId=excluded.vlanId,ssidId=excluded.ssidId,lastSeen=excluded.lastSeen,
      lastScannedAt=excluded.lastScannedAt,misses=excluded.misses`);
  const event = db.prepare(`INSERT INTO availabilityEvents
    (id,labId,deviceId,kind,source,label,beforeValue,afterValue,ipAddress,macAddress,vlanId,ssidId,occurredAt,firstSeen,lastSeen)
    VALUES (@id,@labId,@deviceId,@kind,@source,@label,@beforeValue,@afterValue,@ipAddress,@macAddress,@vlanId,@ssidId,
      @lastScannedAt,@firstSeen,@lastSeen)`);
  function emit(row: Presence, kind: string, beforeValue: string | null = null, afterValue: string | null = null) {
    event.run({ ...scope, ...row, id: createId("ev"), kind, beforeValue, afterValue,
      label: row.hostname || row.macAddress || row.ipAddress });
  }
  const occupied = new Set(hosts.map(host => host.ipAddress));
  const move = db.prepare(`UPDATE discoveredDevices SET ipAddress=@next WHERE labId=@labId
    AND source=@source AND ipAddress=@prior AND lower(macAddress)=@mac AND technicalRole IS NULL
    AND NOT EXISTS (SELECT 1 FROM discoveredDevices WHERE labId=@labId AND ipAddress=@next)`);
  const seen = new Set<string>();
  for (const host of hosts) {
    const mac = canonicalMac(host.macAddress);
    const unique = mac && counts.get(mac) === 1;
    const identity = unique ? "mac:" + mac : "ip:" + host.ipAddress;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const prior = pending.get(identity);
    pending.delete(identity);
    const ipMatch = byIp.get(host.ipAddress);
    const device = (unique && byMac.get(mac)) ||
      (mac && ipMatch?.macAddress && canonicalMac(ipMatch.macAddress) !== mac ? null : ipMatch);
    const row: Presence = { identity, deviceId: device?.id ?? null, hostname: device?.hostname ?? host.hostname,
      ipAddress: host.ipAddress, macAddress: mac, vlanId, ssidId: device?.ssidId ?? null,
      firstSeen: prior?.firstSeen ?? scannedAt, lastSeen: scannedAt, lastScannedAt: scannedAt, misses: 0 };
    save.run({ ...scope, ...row });
    if (!prior) emit(row, "presence.discovered");
    else {
      if (prior.misses === 2) emit(row, "presence.returned");
      if (prior.ipAddress !== row.ipAddress) {
        if (source.startsWith("arp:") && unique && allowed?.has(prior.ipAddress) && !occupied.has(prior.ipAddress)) {
          move.run({ labId, source, prior: prior.ipAddress, next: row.ipAddress, mac });
        }
        emit(row, "ip.changed", prior.ipAddress, row.ipAddress);
      }
      if (prior.vlanId !== row.vlanId) emit(row, "vlan.changed", prior.vlanId, row.vlanId);
    }
  }
  for (const prior of pending.values()) {
    if ((allowed && !allowed.has(prior.ipAddress)) || prior.misses === 2 || prior.lastScannedAt === scannedAt) continue;
    const row = { ...prior, lastScannedAt: scannedAt, misses: prior.misses + 1 };
    save.run({ ...scope, ...row });
    if (row.misses === 2) emit(row, "presence.disappeared");
  }
}
