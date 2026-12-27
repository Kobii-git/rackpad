import { writeAuditLogEntry } from "./audit-log.js";
import { db } from "../db.js";
import { ingestIpamObservations } from "./ipam-observations.js";
import { storeStorageSnapshot } from "./storage-observations.js";
import { availabilityPolicy } from "./availability.js";
import { deviceTypeBase } from "./device-types.js";
import { createId } from "./ids.js";
import { cidrContainsHostIp } from "./ip-cidr.js";
import { digest, observationSchema, type MachineObservation } from "./machine-schema.js";
import type { MachinePrincipal } from "./machine-access.js";
import { ValidationError } from "./validation.js";

export function assertMachineSubject(labId: string, observation: MachineObservation) {
  const { subjectId } = observation;
  switch (observation.kind) {
    case "dhcp.reservation":
    case "dhcp.lease": {
      const subnet = db.prepare("SELECT cidr FROM subnets WHERE labId=? AND id=?").get(labId, subjectId) as
        { cidr: string } | undefined;
      const { ipAddress, macAddress } = observation.value;
      if (subnet && cidrContainsHostIp(subnet.cidr, ipAddress) &&
          macAddress !== "00:00:00:00:00:00" && !(Number.parseInt(macAddress.slice(0, 2), 16) & 1)) return;
      break;
    }
    case "storage.snapshot":
      if (db.prepare(`SELECT 1 FROM devices d LEFT JOIN storageSources s ON d.id=s.deviceId
        WHERE d.labId=? AND d.id=? AND s.endpoint IS NULL`).get(labId, subjectId)) return;
      break;
    case "storage.health":
      if (db.prepare("SELECT 1 FROM storageDrives WHERE labId=? AND id=?").get(labId, subjectId)) return;
      break;
    case "monitor.result":
      if (db.prepare(`SELECT 1 FROM deviceMonitors m JOIN devices d ON m.deviceId=d.id
        WHERE d.labId=? AND m.id=?`).get(labId, subjectId)) return;
      break;
    case "container.state":
    case "vm.state": {
      const device = db.prepare("SELECT deviceType FROM devices WHERE labId=? AND id=?").get(labId, subjectId) as
        { deviceType: string } | undefined;
      if (device && deviceTypeBase(device.deviceType) === observation.kind.split(".")[0]) return;
      break;
    }
  }
  throw new ValidationError("Invalid observation subject.", 422);
}

function applyAcceptedObservation(labId: string, observation: MachineObservation, id: string, tokenId: string) {
  if (observation.kind === "dhcp.lease" || observation.kind === "dhcp.reservation") {
    const { kind, subjectId, value, source, observedAt } = observation;
    // A single event cannot imply the absence of any other lease.
    ingestIpamObservations({ labId, source: "machine:" + source, observedAt,
      records: [{ kind, subjectId, value }] });
  }
  if (observation.kind === "storage.snapshot") {
    storeStorageSnapshot(labId, observation.subjectId, observation.value, observation.observedAt);
  }
  writeAuditLogEntry({ user: "service:" + tokenId, action: "machine.observation.accepted",
    entityType: "MachineObservation", entityId: id, labIds: [labId], summary: "Accepted " + observation.kind });
}

export const idempotencyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
type Prior = { id: string; payloadDigest: string; conflictWith: string | null };

export function ingestObservation(actor: MachinePrincipal, key: unknown, input: unknown) {
  const parsed = observationSchema.safeParse(input);
  if (!parsed.success || typeof key !== "string" || !idempotencyPattern.test(key))
    throw new ValidationError("Invalid observation or idempotency key.");
  const { labId, id: tokenId, source } = actor;
  const observation = parsed.data;
  if (observation.source !== source) throw new ValidationError("Source mismatch.", 403);
  const { kind, subjectId, observedAt, value } = observation;
  const keyDigest = digest(key);
  const payloadDigest = digest(JSON.stringify(observation));
  return db.transaction(() => {
    const prior = db.prepare(`SELECT id,payloadDigest,conflictWith FROM machineObservations
      WHERE labId=? AND tokenId=? AND keyDigest=? ORDER BY (payloadDigest=?) DESC,sequence LIMIT 1`)
      .get(labId, tokenId, keyDigest, payloadDigest) as Prior | undefined;
    if (prior?.payloadDigest === payloadDigest)
      return { id: prior.id, replay: true, conflictWith: prior.conflictWith };
    const now = Date.now();
    if (Date.parse(observedAt) > now + 300000 ||
        Date.parse(observedAt) < now - availabilityPolicy(labId).retentionDays * 86400000)
      throw new ValidationError("Observation time outside allowed window.");
    assertMachineSubject(labId, observation);
    // Lease snapshots can legitimately report many addresses in one subnet
    // at the same time. Match by address as well as collector and subject.
    const ip = "ipAddress" in value ? value.ipAddress : null;
    const sameTime = db.prepare(`SELECT id,payloadDigest,conflictWith FROM machineObservations
      WHERE labId=? AND source=? AND kind=? AND subjectId=? AND observedAt=? AND
      json_extract(value,'$.ipAddress') IS ? AND conflictWith IS NULL LIMIT 1`)
      .get(labId, source, kind, subjectId, observedAt, ip) as Prior | undefined;
    // Only an exact retry under the original key is a replay. Retain any
    // second key as a conflict so it cannot be reused for unrelated data.
    const id = createId("obs");
    const conflictWith = prior?.id ?? sameTime?.id ?? null;
    db.prepare(`INSERT INTO machineObservations
      (id,labId,tokenId,source,kind,subjectId,observedAt,receivedAt,value,keyDigest,payloadDigest,conflictWith)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, labId, tokenId, source, kind, subjectId, observedAt,
      new Date(now).toISOString(), JSON.stringify(value), keyDigest, payloadDigest, conflictWith);
    if (!conflictWith) applyAcceptedObservation(labId, observation, id, tokenId);
    return { id, replay: false, conflictWith };
  }).immediate();
}

export function listMachineObservations(labId: string, before: number | null = null, limit = 100, conflicts = false) {
  const rows = db.prepare(`SELECT item.sequence,item.id,item.labId,item.tokenId,item.source,item.kind,item.subjectId,
    item.observedAt,item.receivedAt,item.value,item.conflictWith,original.value AS priorValue
    FROM machineObservations item LEFT JOIN machineObservations original
      ON original.id=item.conflictWith AND original.labId=item.labId
    WHERE item.labId=? AND (? IS NULL OR item.sequence<?) AND (?=0 OR item.conflictWith IS NOT NULL)
    ORDER BY item.sequence DESC LIMIT ?`).all(labId, before, before, Number(conflicts), limit + 1) as
    { sequence: number; value: string; priorValue: string | null }[];
  return { items: rows.slice(0,limit).map(row => ({ ...row, value: JSON.parse(row.value),
      priorValue: row.priorValue === null ? null : JSON.parse(row.priorValue) })),
    next: rows.length > limit ? rows[limit - 1].sequence : null };
}
