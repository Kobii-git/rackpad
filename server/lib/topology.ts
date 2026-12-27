import { isDeepStrictEqual } from "node:util";
import { db } from "../db.js";
import { createId } from "./ids.js";
import { deviceTypeBase } from "./device-types.js";
import { isPhysicalCableEndpoint } from "./cable-routing.js";
import { buildSnmpSessionFromCredential, loadSnmpCredentialSecrets } from "./snmp-credentials.js";
import { snmpInventorySyncEnabled } from "./snmp-sync.js";
import { ValidationError } from "./validation.js";
import { writeAuditLogEntry } from "./audit-log.js";
import {
  matchSwitchEvidence, readSwitchTables, TOPOLOGY_COLUMNS,
  type Evidence, type InventoryDevice, type InventoryPort,
} from "./topology-tables.js";

type Device = InventoryDevice & {
  deviceType: string;
  managementIp: string | null;
  credentialId: string | null;
  credentialRevision: string | null;
};
type Candidate = Evidence & { id: string; fromDeviceId: string; observedAt: string; dismissed: number };
const busy = new Set<string>();

function inventory(labId: string) {
  const devices = db.prepare(`
    SELECT d.id, d.hostname, d.deviceType, d.macAddress, d.managementIp, c.id AS credentialId,
      c.updatedAt AS credentialRevision,
      (d.deviceType IN ('vm', 'container') OR d.placement IS 'virtual') AS virtual,
      EXISTS(SELECT 1 FROM wifiClientAssociations w WHERE w.clientDeviceId = d.id) AS wireless
    FROM devices d LEFT JOIN snmpCredentials c ON c.id = d.snmpCredentialId AND c.labId = d.labId
    WHERE d.labId = ? ORDER BY d.id
  `).all(labId) as Device[];
  const rows = db.prepare(`
    SELECT p.id, p.deviceId, p.name, p.snmpIfIndex, p.macAddress, p.kind, p.portRole,
      x.portId IS NOT NULL AS excluded
    FROM ports p JOIN devices d ON d.id = p.deviceId
    LEFT JOIN topologyExclusions x ON x.portId = p.id
    WHERE d.labId = ? ORDER BY p.id
  `).all(labId) as Array<Omit<InventoryPort, "eligible"> & { kind: string; portRole: string | null; excluded: number }>;
  const occupied = new Set(db.prepare(`
    SELECT p.id FROM ports p JOIN devices d ON d.id = p.deviceId WHERE d.labId = ? AND
      p.id IN (SELECT fromPortId FROM portLinks UNION SELECT toPortId FROM portLinks)
  `).pluck().all(labId));
  const virtual = new Set(devices.filter(d => d.virtual).map(d => d.id));
  const ports = rows.map(p => {
    const physical = !virtual.has(p.deviceId) && isPhysicalCableEndpoint(p.kind, p.portRole) &&
      !["power", "console", "usb", "sff"].includes(p.kind);
    return { ...p, physical, eligible: Number(physical && !p.excluded && !occupied.has(p.id)) };
  });
  return { devices, ports };
}
type Inventory = ReturnType<typeof inventory>;

function identity(item: Evidence) {
  if (!item.peerPortId) return JSON.stringify(["device", item.fromPortId, item.peerDeviceId]);
  return JSON.stringify(["ports", ...[item.fromPortId, item.peerPortId].sort()]);
}

function evidence(labId: string) {
  return db.prepare(`
    SELECT e.*, d.id AS fromDeviceId FROM topologyEvidence e
    JOIN ports p ON p.id = e.fromPortId JOIN devices d ON d.id = p.deviceId
    JOIN devices peer ON peer.id = e.peerDeviceId AND peer.labId = d.labId
    LEFT JOIN ports q ON q.id = e.peerPortId
    WHERE d.labId = ? AND d.id != peer.id AND (e.peerPortId IS NULL OR q.deviceId = peer.id)
    ORDER BY e.observedAt DESC, e.id
  `).all(labId) as Candidate[];
}

export function topologyCandidates(labId: string, { devices, ports } = inventory(labId)) {
  const rows = evidence(labId);
  const ignored = new Set(rows.filter(r => r.dismissed).map(identity));
  const eligible = new Set(ports.filter(p => p.eligible).map(p => p.id));
  const wireless = new Set(devices.filter(d => d.wireless).map(d => d.id));
  const candidates = new Map<string, Candidate & { sources: string[] }>();
  for (const row of rows) {
    const key = identity(row);
    if (ignored.has(key) || !eligible.has(row.fromPortId) || (row.peerPortId && !eligible.has(row.peerPortId)) ||
        (row.source === "FDB" && wireless.has(row.peerDeviceId))) continue;
    const current = candidates.get(key);
    if (!current) candidates.set(key, { ...row, sources: [row.source] });
    else if (!current.sources.includes(row.source)) current.sources.push(row.source);
  }
  return [...candidates.values()];
}

function configured(device: Device) {
  return !device.virtual && !!device.managementIp && !!device.credentialId && deviceTypeBase(device.deviceType) === "switch";
}

export function topologyReview(labId: string) {
  const current = inventory(labId);
  return {
    enabled: snmpInventorySyncEnabled(),
    configured: current.devices.filter(configured).map(d => d.id),
    excluded: current.ports.filter(p => p.excluded).map(p => p.id),
    interfaces: current.ports.filter(p => p.physical).map(p => p.id),
    available: current.ports.filter(p => p.eligible).map(p => p.id),
    candidates: topologyCandidates(labId, current),
  };
}

function replaceEvidence(labId: string, deviceId: string, matches: Evidence[], user: string) {
  const ignored = new Set(evidence(labId).filter(row => row.dismissed).map(identity));
  db.prepare(`
    DELETE FROM topologyEvidence WHERE dismissed = 0
    AND fromPortId IN (SELECT id FROM ports WHERE deviceId = ?)
  `).run(deviceId);
  const insert = db.prepare(`
    INSERT INTO topologyEvidence (id, fromPortId, peerDeviceId, peerPortId, source, observedAt)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const observedAt = new Date().toISOString();
  let count = 0;
  for (const item of matches) {
    if (ignored.has(identity(item))) continue;
    insert.run(createId("te"), item.fromPortId, item.peerDeviceId, item.peerPortId, item.source, observedAt);
    count++;
  }
  writeAuditLogEntry({ user, action: "topology.sync", entityType: "Device", entityId: deviceId,
    summary: "Read switch topology. Evidence records: " + count, labIds: [labId] });
  return count;
}

type Status = "ok" | "partial" | "unconfigured" | "failed" | "busy" | "changed";
export async function syncTopology(labId: string, deviceIds: string[], user: string, collect = readSwitchTables) {
  if (!snmpInventorySyncEnabled()) throw new ValidationError("SNMP inventory sync is disabled.", 503);
  const before = inventory(labId);
  const targets = deviceIds.map(id => before.devices.find(d => d.id === id));
  if (targets.some(d => !d)) throw new ValidationError("Device not found in this lab.", 404);

  const results: { deviceId: string; status: Status; count: number }[] = [];
  for (const device of targets) {
    if (!device) continue;
    const deviceId = device.id;
    if (!configured(device) || !device.credentialId || !device.managementIp) {
      results.push({ deviceId, status: "unconfigured", count: 0 });
      continue;
    }
    if (busy.has(deviceId)) {
      results.push({ deviceId, status: "busy", count: 0 });
      continue;
    }
    busy.add(deviceId);
    try {
      if (!isDeepStrictEqual(before, inventory(labId))) {
        results.push({ deviceId, status: "changed", count: 0 });
        continue;
      }
      const credential = loadSnmpCredentialSecrets(device.credentialId, labId);
      if (credential.version !== "3" && !credential.community?.trim()) throw new Error("Missing credential");
      const session = buildSnmpSessionFromCredential(credential, { host: device.managementIp, timeoutMs: 2000 });
      const tables = await collect(session);
      if (!Object.keys(tables).length) throw new Error("No switch tables");
      const partial = Object.keys(tables).length !== Object.keys(TOPOLOGY_COLUMNS).length;
      const matches = matchSwitchEvidence(deviceId, tables, before.devices, before.ports);
      results.push(db.transaction((): (typeof results)[number] => {
        if (!snmpInventorySyncEnabled() || !isDeepStrictEqual(before, inventory(labId))) {
          return { deviceId, status: "changed", count: 0 };
        }
        const count = replaceEvidence(labId, deviceId, matches, user);
        return { deviceId, status: partial ? "partial" : "ok", count };
      }).immediate());
    } catch {
      // Transport errors may contain provider or credential details.
      results.push({ deviceId, status: "failed", count: 0 });
    } finally {
      busy.delete(deviceId);
    }
  }
  return results;
}

export function excludeInterface(labId: string, portId: string, excluded: boolean, user: string) {
  db.transaction(() => {
    const port = inventory(labId).ports.find(p => p.id === portId);
    if (!port || (!port.physical && !port.excluded)) throw new ValidationError("Interface not found.", 404);
    if (!!port.excluded === excluded) return;
    if (excluded) {
      db.prepare("INSERT INTO topologyExclusions (portId) VALUES (?)").run(portId);
      db.prepare("DELETE FROM topologyEvidence WHERE dismissed = 0 AND (fromPortId = ? OR peerPortId = ?)").run(portId, portId);
    } else db.prepare("DELETE FROM topologyExclusions WHERE portId = ?").run(portId);
    writeAuditLogEntry({ user, action: excluded ? "topology.exclude" : "topology.include",
      entityType: "Port", entityId: portId, summary: excluded ? "Excluded interface from topology." : "Included interface in topology.",
      labIds: [labId] });
  }).immediate();
}

function requireCandidate(labId: string, id: string, current: Inventory) {
  const candidate = topologyCandidates(labId, current).find(item => item.id === id);
  if (!candidate) throw new ValidationError("Link evidence is no longer available.", 409, "TOPOLOGY_CHANGED");
  return candidate;
}

function dismiss(candidate: Candidate) {
  db.prepare("UPDATE topologyEvidence SET dismissed = 1 WHERE id = ?").run(candidate.id);
}

export function dismissEvidence(labId: string, id: string, user: string) {
  db.transaction(() => {
    const candidate = requireCandidate(labId, id, inventory(labId));
    dismiss(candidate);
    writeAuditLogEntry({ user, action: "topology.dismiss", entityType: "Port", entityId: candidate.fromPortId,
      summary: "Dismissed inferred link from " + candidate.sources.join(", "), labIds: [labId] });
  }).immediate();
}

// Called exclusively inside the canonical port-link creation transaction.
// The user may correct either port, but the reporting switch cannot change.
export function confirmEvidence(labId: string, id: string, fromPortId: string, toPortId: string) {
  const current = inventory(labId);
  const candidate = requireCandidate(labId, id, current);
  const from = current.ports.find(p => p.id === fromPortId && p.eligible);
  const to = current.ports.find(p => p.id === toPortId && p.eligible);
  if (!from || !to || from.deviceId !== candidate.fromDeviceId || from.deviceId === to.deviceId) {
    throw new ValidationError("Select available physical interfaces in the same lab.", 409);
  }
  const corrected = candidate.fromPortId !== from.id || to.deviceId !== candidate.peerDeviceId ||
    (!!candidate.peerPortId && candidate.peerPortId !== to.id);
  if (corrected) dismiss(candidate);
  return (corrected ? "Corrected" : "Confirmed") + " from " + candidate.sources.join(", ") +
    " evidence observed " + candidate.observedAt + ".";
}
