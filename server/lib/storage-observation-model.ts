import { z } from "zod";
import type Database from "better-sqlite3";
import { ValidationError } from "./validation.js";

const text = z.string().trim().min(1).max(180);
const health = z.enum(["healthy", "degraded", "failed", "unknown"]);
const number = z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER);
const disk = z.strictObject({
  key: text, bay: text, device: text.nullable(), model: text.nullable(), serial: text.nullable(),
  role: text, capacityBytes: number.nullable(), smart: text, temperatureC: z.number().min(-100).max(300).nullable(),
  health, state: text,
});
const pool = z.strictObject({ name: text, health, disks: z.array(text).max(256), datasets: z.array(text).max(256) });

export const storageSnapshot = z.strictObject({
  host: text, version: text, state: text, health,
  parity: z.strictObject({ state: text, checkedAt: z.iso.datetime({ offset: true }).nullable(), errors: z.int().nonnegative().nullable() }).nullable(),
  disks: z.array(disk).max(256), pools: z.array(pool).max(128),
}).refine(row => {
  const ids = new Set(row.disks.map(item => item.key));
  return ids.size === row.disks.length && row.pools.every(item => item.disks.every(id => ids.has(id))) &&
    JSON.stringify(row).length <= 512 * 1024;
});

export type StorageSnapshot = z.infer<typeof storageSnapshot>;
export function storageEndpoint(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
        ["/", "/graphql", "/graphql/"].includes(url.pathname) && raw.length <= 512) return url.origin + "/graphql";
  } catch { /* reject invalid input without echoing it */ }
  throw new ValidationError("Use an HTTPS Unraid origin or GraphQL URL without embedded credentials.");
}

export function validateStorageSources(db: Database.Database) {
  if (db.prepare("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name IN ('storage_source_move','storage_mapping_move')")
    .pluck().get() !== 2) throw new ValidationError("Missing storage ownership controls.");
  if (db.prepare(`
    SELECT 1 FROM storageSources s LEFT JOIN devices d ON d.id=s.deviceId
    WHERE d.labId IS NOT s.labId OR (s.enabled=1 AND (s.secretEnc IS NULL OR s.endpoint IS NULL))
      OR (s.snapshot IS NULL) <> (s.observedAt IS NULL) OR length(s.snapshot)>524288
      OR (s.attemptedAt IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ',s.attemptedAt) IS NOT s.attemptedAt)
      OR (s.observedAt IS NOT NULL AND strftime('%Y-%m-%dT%H:%M:%fZ',s.observedAt) IS NOT s.observedAt)
    UNION ALL SELECT 1 FROM storageDiskMappings m
    LEFT JOIN storageSources s ON s.deviceId=m.deviceId LEFT JOIN storageDrives d ON d.id=m.driveId
    WHERE s.labId IS NULL OR (m.driveId IS NOT NULL AND d.labId IS NOT s.labId)
    LIMIT 1
  `).get()) throw new ValidationError("Invalid storage observation ownership.");
  const mappings = db.prepare("SELECT diskKey FROM storageDiskMappings WHERE deviceId=?");
  for (const row of db.prepare("SELECT deviceId,endpoint,snapshot FROM storageSources").iterate() as Iterable<{
    deviceId: string; endpoint: string | null; snapshot: string | null;
  }>) {
    if (row.endpoint !== null && storageEndpoint(row.endpoint) !== row.endpoint) throw new ValidationError("Invalid storage endpoint.");
    const disks = row.snapshot === null ? [] : storageSnapshot.parse(JSON.parse(row.snapshot)).disks;
    const keys = new Set(disks.map(disk => disk.key));
    for (const mapping of mappings.iterate(row.deviceId) as Iterable<{ diskKey: string }>) {
      if (!keys.has(mapping.diskKey)) throw new ValidationError("Missing storage disk.");
    }
  }
}
