import { isIPv4 } from "node:net";
import type { z } from "zod/v4";
import { db } from "../db.js";
import { availabilityPolicy } from "./availability.js";
import { collectTechnicalAddresses, discoveryTargets, technicalAddressForIp } from "./discovery-eligibility.js";
import { createId } from "./ids.js";
import { cidrContainsHostIp } from "./ip-cidr.js";
import { containsV6, digest, identityOf, importInput, normalizeEvidence, type Evidence } from "./ipam-model.js";
import { IPAM_LIMITS, pruneIpam } from "./ipam-schema.js";
import { recordPresence } from "./neighbor-presence.js";
import { assertSubnetIntegrityHealthy } from "./subnet-integrity.js";
import { ValidationError } from "./validation.js";

export type IpamObservationBatch = z.input<typeof importInput>;
export type IpamObservationRecord = IpamObservationBatch["records"][number];

export function activeLease(record: Evidence, at: string) {
  return record.kind === "dhcp.lease" && ["bound","active"].includes(record.value.state ?? "active") &&
    (!record.value.expiresAt || record.value.expiresAt > at);
}

function scopeOf(record: Evidence) {
  if (record.kind === "dhcp.lease") return "lease:" + record.subjectId;
  return record.kind === "dns.record" ? "dns" : null;
}

// The source belongs to the integration or token, never the individual host.
// A partial read is additive and must never imply a host disappeared.
export function ingestIpamObservations(batch: IpamObservationBatch) {
  const parsed = importInput.safeParse(batch);
  if (!parsed.success) throw new ValidationError("Invalid observation batch.", 422);
  const { labId, source, observedAt, records, authoritativeSubnetIds = [], completeDns } = parsed.data;
  if (!records.length && !authoritativeSubnetIds.length && !completeDns) {
    throw new ValidationError("Select a complete snapshot or provide observations.", 422);
  }
  const now = Date.now();
  const cutoff = new Date(now - availabilityPolicy(labId).retentionDays * 86_400_000).toISOString();
  if (observedAt < cutoff || Date.parse(observedAt) > now + 300_000) {
    throw new ValidationError("Observation time is outside the retention window.", 422);
  }

  return db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM labs WHERE id=?").get(labId)) throw new ValidationError("Lab not found.", 404);
    const prefixes = new Map<string, string>();
    function prefixFor(id: string) {
      const cached = prefixes.get(id);
      if (cached) return cached;
      const v4 = db.prepare("SELECT cidr FROM subnets WHERE labId=? AND id=?").pluck().get(labId,id) as string | undefined;
      if (v4) assertSubnetIntegrityHealthy(id);
      const cidr = v4 ?? db.prepare("SELECT cidr FROM ipv6Prefixes WHERE labId=? AND id=?").pluck().get(labId,id) as string | undefined;
      if (!cidr) throw new ValidationError("Subnet not found in this lab.", 422);
      prefixes.set(id, cidr);
      return cidr;
    }
    const complete = new Set<string>();
    for (const id of authoritativeSubnetIds) {
      prefixFor(id);
      complete.add("lease:" + id);
    }
    if (completeDns) complete.add("dns");
    const incoming = new Map<string, Evidence>();
    const byScope = new Map<string, Evidence[]>();
    for (const item of records) {
      const record = normalizeEvidence(item);
      if (record.kind !== "dns.record") {
        const cidr = prefixFor(record.subjectId);
        const ip = record.value.ipAddress;
        if (!(cidr.includes(":") ? containsV6(cidr, ip) : isIPv4(ip) && cidrContainsHostIp(cidr, ip))) {
          throw new ValidationError("Address outside the selected subnet.", 422);
        }
      }
      const key = identityOf(record);
      if (incoming.has(key)) throw new ValidationError("Duplicate observation in batch.", 422);
      incoming.set(key, record);
      const scope = scopeOf(record);
      if (scope) {
        if (!byScope.has(scope)) byScope.set(scope, []);
        byScope.get(scope)!.push(record);
      }
    }

    pruneIpam(db, labId, cutoff);
    const conflict = () => { throw new ValidationError("Conflicting or out-of-order observation.", 409); };
    const snapshots = new Map<string, string>();
    const mark = db.prepare("SELECT observedAt,fingerprint FROM ipamSnapshotMarks WHERE labId=? AND source=? AND scope=?");
    for (const scope of new Set([...complete, ...byScope.keys()])) {
      const previous = mark.get(labId, source, scope) as { observedAt: string; fingerprint: string } | undefined;
      const isSnapshot = complete.has(scope);
      if (previous && (observedAt < previous.observedAt || (!isSnapshot && previous.observedAt === observedAt))) conflict();
      if (isSnapshot) {
        const fingerprint = digest((byScope.get(scope) ?? []).map(item => digest(item)).sort());
        if (previous?.observedAt === observedAt) {
          if (previous.fingerprint !== fingerprint) conflict();
        } else snapshots.set(scope, fingerprint);
      }
    }

    let inserted = 0, unchanged = 0, retired = 0;
    const current = db.prepare(`SELECT id,record,lastSeen FROM ipamObservations
      WHERE labId=? AND source=? AND identity=? AND retiredAt IS NULL`);
    const retire = db.prepare("UPDATE ipamObservations SET retiredAt=? WHERE id=?");
    const touch = db.prepare("UPDATE ipamObservations SET lastSeen=? WHERE id=?");
    const add = db.prepare(`INSERT INTO ipamObservations
      (id,labId,source,identity,kind,subjectId,record,firstSeen,lastSeen) VALUES (?,?,?,?,?,?,?,?,?)`);
    for (const [identity, record] of incoming) {
      const scope = scopeOf(record);
      if (scope && complete.has(scope) && !snapshots.has(scope)) {
        unchanged++;
        continue;
      }
      const previous = current.get(labId, source, identity) as { id: string; record: string; lastSeen: string } | undefined;
      const serialized = JSON.stringify(record);
      if (previous) {
        if (previous.lastSeen > observedAt) conflict();
        if (previous.record === serialized) {
          if (previous.lastSeen < observedAt) touch.run(observedAt, previous.id);
          unchanged++;
          continue;
        }
        if (previous.lastSeen === observedAt) conflict();
        retired += retire.run(observedAt, previous.id).changes;
      }
      add.run(createId("obs"), labId, source, identity, record.kind, record.kind === "dns.record" ? null : record.subjectId,
        serialized, observedAt, observedAt);
      inserted++;
    }

    if (snapshots.size) {
      const live = db.prepare(`SELECT id,identity,subjectId,kind,lastSeen FROM ipamObservations
        WHERE labId=? AND source=? AND retiredAt IS NULL`).all(labId,source) as
          { id: string; identity: string; subjectId: string | null; kind: string; lastSeen: string }[];
      for (const prior of live) {
        if (incoming.has(prior.identity) || prior.kind === "dhcp.reservation") continue;
        if (!snapshots.has(prior.subjectId ? "lease:" + prior.subjectId : "dns")) continue;
        if (prior.lastSeen >= observedAt) conflict();
        retired += retire.run(observedAt, prior.id).changes;
      }
      const save = db.prepare(`INSERT INTO ipamSnapshotMarks (labId,source,scope,observedAt,fingerprint) VALUES (?,?,?,?,?)
        ON CONFLICT(labId,source,scope) DO UPDATE SET observedAt=excluded.observedAt,fingerprint=excluded.fingerprint`);
      let technical: ReturnType<typeof collectTechnicalAddresses> | undefined;
      for (const [scope, fingerprint] of snapshots) {
        save.run(labId, source, scope, observedAt, fingerprint);
        if (scope === "dns") continue;
        const cidr = prefixFor(scope.slice(6));
        if (cidr.includes(":")) continue;
        const hosts = (byScope.get(scope) ?? []).flatMap(item =>
          item.kind === "dhcp.lease" && activeLease(item, observedAt) ? [item.value] : []);
        const key = "dhcp:" + source;
        const prior = db.prepare("SELECT ipAddress FROM discoveryPresence WHERE labId=? AND source=? AND cidr=?")
          .pluck().all(labId,key,cidr) as string[];
        const candidates = discoveryTargets(labId,cidr,[...prior,...hosts.map(row => row.ipAddress)]);
        const context = technical ??= collectTechnicalAddresses(labId);
        const allowed = new Set(candidates.allowed.filter(ip => !technicalAddressForIp(ip,context)));
        recordPresence(labId, cidr, key, observedAt, hosts, allowed);
      }
    }

    // Preserve current evidence even under pressure. Expire oldest revisions
    // first and roll back the entire batch when a lab exceeds capacity.
    const count = db.prepare("SELECT COUNT(*) FROM ipamObservations WHERE labId=?").pluck().get(labId) as number;
    const overflow = count - IPAM_LIMITS.observations;
    if (overflow > 0 && db.prepare(`DELETE FROM ipamObservations WHERE id IN (SELECT id FROM ipamObservations
      WHERE labId=? AND retiredAt IS NOT NULL ORDER BY lastSeen,id LIMIT ?)`).run(labId,overflow).changes < overflow) {
      throw new ValidationError("Observation limit reached.", 409);
    }
    if (snapshots.size && db.prepare("SELECT 1 FROM ipamSnapshotMarks WHERE labId=? LIMIT 1 OFFSET ?")
      .get(labId,IPAM_LIMITS.snapshots)) {
      throw new ValidationError("Snapshot source limit reached.", 409);
    }
    return { inserted, unchanged, retired };
  })();
}
