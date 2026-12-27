import type Database from "better-sqlite3";
import ipaddr from "ipaddr.js";
import { isIPv4 } from "node:net";
import { z } from "zod/v4";
import { cidrContainsHostIp } from "./ip-cidr.js";
import {
  addressInput, containsV6, evidence, identityOf, ipv6Address, ipv6Prefix, normalizeEvidence,
  overlapsV6, prefixInput, sourceName,
} from "./ipam-model.js";

export const IPAM_LIMITS = { observations: 20_000, snapshots: 2_000, exceptions: 5_000 } as const;

export function pruneIpam(database: Database.Database, labId: string, cutoff: string) {
  const records = database.prepare("DELETE FROM ipamObservations WHERE labId=? AND lastSeen<?").run(labId, cutoff);
  const marks = database.prepare("DELETE FROM ipamSnapshotMarks WHERE labId=? AND observedAt<?").run(labId, cutoff);
  return records.changes + marks.changes;
}

export const IPAM_COLUMNS = {
  ipv6Prefixes: ["id", "labId", "name", "cidr", "vlanId"],
  ipv6Addresses: ["id", "labId", "prefixId", "deviceId", "ipAddress", "hostname"],
  ipamObservations: ["id", "labId", "source", "identity", "kind", "subjectId", "record", "firstSeen", "lastSeen", "retiredAt"],
  ipamSnapshotMarks: ["labId", "source", "scope", "observedAt", "fingerprint"],
  ipamExceptions: ["labId", "issueKey", "reason", "createdAt"],
} as const;

function retireSubnet(table: "subnets" | "ipv6Prefixes", event: "DELETE" | "UPDATE") {
  return `CREATE TRIGGER ipam_${table}_${event} AFTER ${event} ON ${table}
    ${event === "UPDATE" ? "WHEN NEW.cidr <> OLD.cidr OR NEW.labId <> OLD.labId" : ""}
    BEGIN
      UPDATE ipamObservations SET retiredAt=max(lastSeen,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        WHERE labId=OLD.labId AND subjectId=OLD.id AND retiredAt IS NULL;
      DELETE FROM ipamSnapshotMarks WHERE labId=OLD.labId AND scope='lease:' || OLD.id;
    END;`;
}

export const IPAM_SCHEMA = `
  CREATE TABLE ipv6Prefixes (
    id TEXT PRIMARY KEY,
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    name TEXT NOT NULL, cidr TEXT NOT NULL,
    vlanId TEXT REFERENCES vlans(id) ON DELETE SET NULL,
    UNIQUE(labId,cidr)
  ) STRICT;
  CREATE TABLE ipv6Addresses (
    id TEXT PRIMARY KEY,
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    prefixId TEXT NOT NULL REFERENCES ipv6Prefixes(id) ON DELETE CASCADE,
    deviceId TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    ipAddress TEXT NOT NULL, hostname TEXT,
    UNIQUE(labId,ipAddress)
  ) STRICT;
  CREATE INDEX ipv6_by_device ON ipv6Addresses(deviceId);
  CREATE INDEX ipv6_by_prefix ON ipv6Addresses(prefixId);
  CREATE TRIGGER ipv6_device_move AFTER UPDATE OF labId ON devices WHEN NEW.labId <> OLD.labId BEGIN
    DELETE FROM ipv6Addresses WHERE deviceId=NEW.id;
  END;
  CREATE TRIGGER ipv6_vlan_move AFTER UPDATE OF labId ON vlans WHEN NEW.labId <> OLD.labId BEGIN
    UPDATE ipv6Prefixes SET vlanId=NULL WHERE vlanId=NEW.id;
  END;
  CREATE TABLE ipamObservations (
    id TEXT PRIMARY KEY, labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    source TEXT NOT NULL, identity TEXT NOT NULL, kind TEXT NOT NULL,
    subjectId TEXT, record TEXT NOT NULL CHECK(json_valid(record)),
    firstSeen TEXT NOT NULL, lastSeen TEXT NOT NULL, retiredAt TEXT,
    CHECK(lastSeen>=firstSeen AND (retiredAt IS NULL OR retiredAt>=lastSeen))
  ) STRICT;
  CREATE UNIQUE INDEX ipam_active ON ipamObservations(labId,source,identity) WHERE retiredAt IS NULL;
  CREATE INDEX ipam_by_age ON ipamObservations(labId,lastSeen);
  CREATE INDEX ipam_by_subject ON ipamObservations(labId,subjectId);
  CREATE TABLE ipamSnapshotMarks (
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    source TEXT NOT NULL, scope TEXT NOT NULL, observedAt TEXT NOT NULL, fingerprint TEXT NOT NULL,
    PRIMARY KEY(labId,source,scope)
  ) STRICT;
  CREATE TABLE ipamExceptions (
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    issueKey TEXT NOT NULL, reason TEXT NOT NULL, createdAt TEXT NOT NULL,
    PRIMARY KEY(labId,issueKey)
  ) STRICT;
  ${retireSubnet("subnets","DELETE")}
  ${retireSubnet("subnets","UPDATE")}
  ${retireSubnet("ipv6Prefixes","DELETE")}
  ${retireSubnet("ipv6Prefixes","UPDATE")}
`;

const date = z.iso.datetime({ precision: 3 });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const mark = z.object({ labId: z.string(), source: sourceName, observedAt: date, fingerprint: hash, scope: z.string().regex(/^(dns|lease:.{1,120})$/) });
const exception = z.object({ issueKey: hash, createdAt: date, reason: sourceName });
const stored = z.object({
  labId: z.string(), source: sourceName, identity: hash, subjectId: z.string().nullable(),
  kind: z.string(), record: z.string().max(4096), firstSeen: date, lastSeen: date, retiredAt: date.nullable(),
});

// Shared by native validation and the atomic portable restore. Retired records
// retain historical subject IDs when a subnet has since been deleted.
export function validateStoredIpam(database: Database.Database) {
  const fail = () => { throw new Error("Invalid IPAM data."); };
  for (const name of ["ipv6_device_move", "ipv6_vlan_move", "ipam_subnets_DELETE", "ipam_subnets_UPDATE",
    "ipam_ipv6Prefixes_DELETE", "ipam_ipv6Prefixes_UPDATE"]) {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name)) fail();
  }
  if (database.prepare(`SELECT labId FROM ipamObservations GROUP BY labId HAVING count(*)>?
    UNION ALL SELECT labId FROM ipamSnapshotMarks GROUP BY labId HAVING count(*)>?
    UNION ALL SELECT labId FROM ipamExceptions GROUP BY labId HAVING count(*)>? LIMIT 1`)
    .get(IPAM_LIMITS.observations, IPAM_LIMITS.snapshots, IPAM_LIMITS.exceptions)) fail();
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='ipam_active'").get()) fail();
  const prefixes = new Map<string, string[]>();
  const vlan = database.prepare("SELECT 1 FROM vlans WHERE id=? AND labId=?");
  for (const row of database.prepare("SELECT * FROM ipv6Prefixes").iterate()) {
    const prefix = prefixInput.parse(row);
    const prior = prefixes.get(prefix.labId) ?? [];
    if (!prefix.id || prefix.cidr !== ipv6Prefix(prefix.cidr) ||
        (prefix.vlanId && !vlan.get(prefix.vlanId, prefix.labId))) fail();
    prior.push(prefix.cidr);
    prefixes.set(prefix.labId, prior);
  }
  // Adjacent networks in numeric address order suffice to detect overlap.
  for (const list of prefixes.values()) {
    const ordered = list.map(cidr => ({ cidr, bytes: Buffer.from(ipaddr.IPv6.parseCIDR(cidr)[0].toByteArray()) }))
      .sort((a,b) => Buffer.compare(a.bytes,b.bytes));
    if (ordered.some((row,i) => i > 0 && overlapsV6(row.cidr,ordered[i - 1].cidr))) fail();
  }
  const v6 = database.prepare("SELECT cidr FROM ipv6Prefixes WHERE id=? AND labId=?").pluck();
  const v4 = database.prepare("SELECT cidr FROM subnets WHERE id=? AND labId=?").pluck();
  const device = database.prepare("SELECT 1 FROM devices WHERE id=? AND labId=?");
  for (const row of database.prepare("SELECT * FROM ipv6Addresses").iterate()) {
    const address = addressInput.parse(row);
    const cidr = v6.get(address.prefixId, address.labId) as string | undefined;
    if (!address.id || !cidr || !device.get(address.deviceId, address.labId) ||
        ipv6Address(address.ipAddress) !== address.ipAddress || !containsV6(cidr, address.ipAddress)) fail();
  }
  for (const raw of database.prepare("SELECT * FROM ipamObservations").iterate()) {
    const row = stored.parse(raw);
    const record = normalizeEvidence(evidence.parse(JSON.parse(row.record)));
    if (identityOf(record) !== row.identity || row.kind !== record.kind || JSON.stringify(record) !== row.record ||
        row.subjectId !== (record.kind === "dns.record" ? null : record.subjectId)) fail();
    if (!row.retiredAt && record.kind !== "dns.record") {
      const ip = record.value.ipAddress;
      const cidr = (isIPv4(ip) ? v4 : v6).get(row.subjectId, row.labId) as string | undefined;
      if (!cidr || !(isIPv4(ip) ? cidrContainsHostIp(cidr, ip) : containsV6(cidr, ip))) fail();
    }
  }
  for (const row of database.prepare("SELECT * FROM ipamSnapshotMarks").iterate()) {
    const { labId, scope } = mark.parse(row);
    if (scope !== "dns" && !v4.get(scope.slice(6),labId) && !v6.get(scope.slice(6),labId)) fail();
  }
  for (const row of database.prepare("SELECT * FROM ipamExceptions").iterate()) exception.parse(row);
}
