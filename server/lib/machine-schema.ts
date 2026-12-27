import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod/v4";
import { storageSnapshot } from "./storage-observation-model.js";

export const capabilities = ["read", "ingest", "propose", "apply"] as const;
export type Capability = typeof capabilities[number];
export const sourceSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const identifier = z.string().min(1).max(80);
const timestamp = z.iso.datetime({ precision: 3 });
const address = {
  ipAddress: z.ipv4(),
  vlanNumber: z.int().min(1).max(4094).optional(),
  ssid: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}]+$/u).optional(),
  macAddress: z.string().regex(/^(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}$/).toLowerCase(),
  hostname: z.string().regex(/^[a-zA-Z0-9_.-]{1,253}$/).optional(),
};
const state = z.enum(["running", "stopped", "paused", "restarting", "missing", "unknown"]);
const envelope = { source: sourceSchema, subjectId: identifier, observedAt: timestamp };
export const observationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...envelope, kind: z.literal("dhcp.lease"),
    value: z.strictObject({ ...address, expiresAt: timestamp.optional() }) }),
  z.strictObject({ ...envelope, kind: z.literal("dhcp.reservation"), value: z.strictObject(address) }),
  z.strictObject({ ...envelope, kind: z.literal("container.state"), value: z.strictObject({ state }) }),
  z.strictObject({ ...envelope, kind: z.literal("vm.state"), value: z.strictObject({ state }) }),
  z.strictObject({ ...envelope, kind: z.literal("monitor.result"), value: z.strictObject({
    result: z.enum(["online", "offline", "degraded", "unknown"]),
    latencyMs: z.number().min(0).max(3_600_000).optional(),
  }) }),
  z.strictObject({ ...envelope, kind: z.literal("storage.snapshot"), value: storageSnapshot }),
  z.strictObject({ ...envelope, kind: z.literal("storage.health"), value: z.strictObject({
    health: z.enum(["healthy", "degraded", "failed", "unknown"]),
    temperatureC: z.number().min(-100).max(250).optional(),
  }) }),
]);
export type MachineObservation = z.infer<typeof observationSchema>;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const MACHINE_COLUMNS = {
  machineTokens: ["id", "labId", "source", "tokenHash", "capabilities", "createdAt", "expiresAt", "rotatedAt", "revokedAt", "lastUsedAt"],
  machineObservations: ["sequence", "id", "labId", "tokenId", "source", "kind", "subjectId", "observedAt",
    "receivedAt", "value", "keyDigest", "payloadDigest", "conflictWith"],
  machineProposals: ["id", "labId", "tokenId", "preview", "createdAt", "expiresAt", "appliedAt"],
  machineWebhooks: ["id", "labId", "name", "urlEnc", "secretEnc", "createdAt", "revision", "cursor"],
  machineDeliveries: ["webhookId", "eventId", "attempts", "state", "nextAttemptAt", "lastAttemptAt", "statusCode"],
} as const;

export const MACHINE_SCHEMA = `
  CREATE TABLE machineTokens (
    id TEXT PRIMARY KEY, labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    source TEXT NOT NULL, tokenHash TEXT UNIQUE CHECK(tokenHash IS NULL OR length(tokenHash)=64),
    capabilities TEXT NOT NULL CHECK(json_valid(capabilities) AND json_type(capabilities)='array'),
    createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, rotatedAt TEXT, revokedAt TEXT, lastUsedAt TEXT,
    CHECK((revokedAt IS NULL)=(tokenHash IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX machine_source ON machineTokens(labId,source) WHERE revokedAt IS NULL;
  CREATE TABLE machineObservations (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    tokenId TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, subjectId TEXT NOT NULL,
    observedAt TEXT NOT NULL, receivedAt TEXT NOT NULL,
    value TEXT NOT NULL CHECK(json_valid(value) AND json_type(value)='object'),
    keyDigest TEXT NOT NULL CHECK(length(keyDigest)=64),
    payloadDigest TEXT NOT NULL CHECK(length(payloadDigest)=64),
    conflictWith TEXT,
    UNIQUE(labId,tokenId,keyDigest,payloadDigest)
  ) STRICT;
  CREATE INDEX machine_history ON machineObservations(labId,sequence DESC);
  CREATE INDEX machine_received ON machineObservations(labId,receivedAt);
  CREATE INDEX machine_identity ON machineObservations(labId,source,kind,subjectId,observedAt);
  CREATE TABLE machineProposals (
    id TEXT PRIMARY KEY, labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    tokenId TEXT NOT NULL REFERENCES machineTokens(id) ON DELETE CASCADE,
    preview TEXT NOT NULL CHECK(json_valid(preview)), createdAt TEXT NOT NULL,
    expiresAt TEXT NOT NULL, appliedAt TEXT
  ) STRICT;
  CREATE INDEX machine_drafts ON machineProposals(labId,expiresAt);
  CREATE TABLE machineWebhooks (
    id TEXT PRIMARY KEY, labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    name TEXT NOT NULL, urlEnc TEXT NOT NULL CHECK(urlEnc LIKE 'enc:v1:%'),
    secretEnc TEXT NOT NULL CHECK(secretEnc LIKE 'enc:v1:%'), createdAt TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0), cursor INTEGER NOT NULL CHECK(cursor>=0),
    UNIQUE(labId,name)
  ) STRICT;
  CREATE TABLE machineDeliveries (
    webhookId TEXT NOT NULL REFERENCES machineWebhooks(id) ON DELETE CASCADE,
    eventId TEXT NOT NULL REFERENCES availabilityEvents(id) ON DELETE CASCADE,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivered','failed')),
    nextAttemptAt TEXT, lastAttemptAt TEXT, statusCode INTEGER, PRIMARY KEY(webhookId,eventId)
  ) STRICT;
  CREATE INDEX machine_due ON machineDeliveries(nextAttemptAt) WHERE state='pending';
  CREATE INDEX machine_delivery_event ON machineDeliveries(eventId);
`;

// Observations are historical. Device and token deletion must not change their
// original lab, identity, or provenance, nor require recreating a credential.
export function validMachineObservations(database: Database.Database) {
  try {
    const rows = database.prepare("SELECT * FROM machineObservations").iterate() as Iterable<Record<string, unknown>>;
    for (const row of rows) {
      const result = observationSchema.safeParse({ source: row.source, subjectId: row.subjectId,
        observedAt: row.observedAt, kind: row.kind, value: JSON.parse(String(row.value)) });
      if (!result.success || !timestamp.safeParse(row.receivedAt).success ||
        !identifier.safeParse(row.id).success || !identifier.safeParse(row.tokenId).success ||
        !Number.isSafeInteger(row.sequence) || Number(row.sequence) <= 0 ||
        !/^[0-9a-f]{64}$/.test(String(row.keyDigest)) ||
        digest(JSON.stringify(result.data)) !== row.payloadDigest ||
        JSON.stringify(result.data.value) !== row.value ||
        (row.conflictWith !== null && !identifier.safeParse(row.conflictWith).success)) return false;
    }
    return !database.prepare(`SELECT 1 FROM machineObservations c JOIN machineObservations original
      ON c.conflictWith=original.id WHERE c.labId<>original.labId LIMIT 1`).get();
  } catch {
    return false;
  }
}

export function validMachineState(database: Database.Database) {
  if (!validMachineObservations(database)) return false;
  const tokenSchema = z.object({
    source: sourceSchema, capabilities: z.array(z.enum(capabilities)).min(1).max(4),
    createdAt: timestamp, expiresAt: timestamp, revokedAt: timestamp.nullable(),
    lastUsedAt: timestamp.nullable(), rotatedAt: timestamp.nullable(),
  });
  try {
    const tokens = database.prepare("SELECT * FROM machineTokens").iterate() as Iterable<Record<string, unknown>>;
    for (const row of tokens) {
      if (!tokenSchema.safeParse({ ...row, capabilities: JSON.parse(String(row.capabilities)) }).success ||
          (row.tokenHash !== null && !/^[a-f0-9]{64}$/.test(String(row.tokenHash)))) return false;
    }
    return !database.prepare(`
      SELECT 1 FROM machineProposals p LEFT JOIN machineTokens t ON p.tokenId=t.id
        WHERE p.labId IS NOT t.labId OR json_extract(p.preview,'$.proposal.batch.labId') IS NOT p.labId
      UNION ALL SELECT 1 FROM machineDeliveries d LEFT JOIN machineWebhooks w ON w.id=d.webhookId
        LEFT JOIN availabilityEvents e ON e.id=d.eventId WHERE w.labId IS NOT e.labId OR e.suppressed<>0
      UNION ALL SELECT 1 FROM machineWebhooks WHERE urlEnc NOT LIKE 'enc:v1:%' OR secretEnc NOT LIKE 'enc:v1:%'
      LIMIT 1
    `).get();
  } catch {
    return false;
  }
}

export function clearMachineCredentials(snapshot: Database.Database) {
  if (!snapshot.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='machineTokens'").get()) return;
  snapshot.exec(`
    DELETE FROM machineDeliveries;
    DELETE FROM machineWebhooks;
    DELETE FROM machineProposals;
    DELETE FROM machineTokens;
  `);
}
