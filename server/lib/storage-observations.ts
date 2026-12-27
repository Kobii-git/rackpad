import { db } from "../db.js";
import { writeAuditLogEntry } from "./audit-log.js";
import { createId } from "./ids.js";
import { canEncryptSecrets, decryptSecret, encryptSecret } from "./secret-crypto.js";
import { storageEndpoint, storageSnapshot, type StorageSnapshot } from "./storage-observation-model.js";
import { readUnraid } from "./unraid.js";
import { ValidationError } from "./validation.js";

type Source = {
  deviceId: string; labId: string; endpoint: string | null; secretEnc: string | null; enabled: number;
  attemptedAt: string | null; observedAt: string | null; failed: number; snapshot: string | null; revision: string;
};
type Mapping = { diskKey: string; driveId: string | null };
const HOUR = 3_600_000;
const refreshing = new Set<string>();

function sourceRow(labId: string, deviceId: string) {
  return db.prepare("SELECT * FROM storageSources WHERE labId=? AND deviceId=?").get(labId, deviceId) as Source | undefined;
}

function audit(labId: string, deviceId: string, user: string, action: string) {
  writeAuditLogEntry({ labIds: [labId], entityType: "Device", entityId: deviceId, user,
    action: "storage.observations." + action, summary: "Storage observation " + action + "." });
}

export function storageSources(labId: string, now = Date.now()) {
  const rows = db.prepare("SELECT s.* FROM storageSources s JOIN devices d ON d.id=s.deviceId AND d.labId=s.labId WHERE s.labId=?")
    .all(labId) as Source[];
  const mappings = db.prepare(`SELECT m.* FROM storageDiskMappings m LEFT JOIN storageDrives d ON d.id=m.driveId
    WHERE m.deviceId=? AND (m.driveId IS NULL OR d.labId=?)`);
  const drives = db.prepare(`SELECT d.serial,d.id FROM storageDrives d
    LEFT JOIN driveSlots b ON b.driveId=d.id LEFT JOIN storagePoolDrives p ON p.driveId=d.id
    LEFT JOIN storagePools pool ON pool.id=p.poolId
    WHERE d.labId=? AND d.serial IS NOT NULL AND (b.deviceId IS NULL OR b.deviceId=?)
      AND (pool.deviceId IS NULL OR pool.deviceId=?) AND NOT EXISTS
      (SELECT 1 FROM storageDiskMappings m WHERE m.driveId=d.id)`);
  return rows.map(row => {
    const snapshot = row.snapshot ? storageSnapshot.parse(JSON.parse(row.snapshot)) : null;
    const saved = mappings.all(row.deviceId, labId) as Mapping[];
    const eligible = drives.all(labId, row.deviceId, row.deviceId) as { serial: string; id: string }[];
    const matched = snapshot?.disks.map(disk => {
      const manual = saved.find(mapping => mapping.diskKey === disk.key);
      const candidates = disk.serial && snapshot.disks.filter(d => d.serial === disk.serial).length === 1
        ? eligible.filter(d => d.serial === disk.serial) : [];
      const driveId = manual ? manual.driveId : candidates.length === 1 ? candidates[0].id : null;
      return { ...disk, driveId, manual: Boolean(manual) };
    });
    return {
      deviceId: row.deviceId, endpoint: row.endpoint, enabled: !!row.enabled, hasKey: !!row.secretEnc,
      attemptedAt: row.attemptedAt, observedAt: row.observedAt, failed: !!row.failed,
      stale: !row.observedAt || !!row.failed || Date.parse(row.observedAt) + 2 * HOUR <= now,
      snapshot: snapshot ? { ...snapshot, disks: matched } : null,
    };
  });
}

export function saveStorageSource(labId: string, deviceId: string, user: string,
  settings: { endpoint: string; apiKey?: string; enabled: boolean; clearKey?: boolean }) {
  const endpoint = storageEndpoint(settings.endpoint);
  const current = sourceRow(labId, deviceId);
  if (settings.apiKey && !canEncryptSecrets()) throw new ValidationError("Configure Rackpad secret encryption first.");
  // Never reuse a credential for a different server, including after a restore.
  const secret = settings.clearKey ? null : settings.apiKey ? encryptSecret(settings.apiKey)
    : endpoint === current?.endpoint ? current.secretEnc : null;
  if (!secret && settings.enabled) throw new ValidationError("Supply the API key for this Unraid server.");
  db.transaction(() => {
    db.prepare(`INSERT INTO storageSources (deviceId, labId, endpoint, secretEnc, enabled, revision)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(deviceId) DO UPDATE SET endpoint=excluded.endpoint, secretEnc=excluded.secretEnc,
      enabled=excluded.enabled, revision=excluded.revision`).run(deviceId, labId, endpoint, secret, +settings.enabled, createId("revision"));
    if (current && current.endpoint !== endpoint) {
      db.prepare("DELETE FROM storageDiskMappings WHERE deviceId=?").run(deviceId);
      db.prepare("UPDATE storageSources SET snapshot=NULL,observedAt=NULL,attemptedAt=NULL,failed=0 WHERE deviceId=?").run(deviceId);
    }
    audit(labId, deviceId, user, "configure");
  })();
}

export function storeStorageSnapshot(labId: string, deviceId: string, snapshot: StorageSnapshot, observedAt: string) {
  const parsed = storageSnapshot.parse(snapshot);
  const current = sourceRow(labId, deviceId);
  if (current?.observedAt && current.observedAt >= observedAt) return false;
  if (!db.prepare("SELECT 1 FROM devices WHERE id=? AND labId=?").get(deviceId, labId)) {
    throw new ValidationError("Storage device not found.", 404);
  }
  db.prepare(`INSERT INTO storageSources (deviceId,labId,observedAt,attemptedAt,snapshot,revision) VALUES (?,?,?,?,?,?)
    ON CONFLICT(deviceId) DO UPDATE SET observedAt=excluded.observedAt,attemptedAt=excluded.attemptedAt,
    snapshot=excluded.snapshot, revision=excluded.revision, failed=0`)
    .run(deviceId, labId, observedAt, observedAt, JSON.stringify(parsed), createId("revision"));
  const keys = new Set(parsed.disks.map(disk => disk.key));
  for (const row of db.prepare("SELECT diskKey FROM storageDiskMappings WHERE deviceId=?").all(deviceId) as Mapping[]) {
    if (!keys.has(row.diskKey)) db.prepare("DELETE FROM storageDiskMappings WHERE deviceId=? AND diskKey=?").run(deviceId, row.diskKey);
  }
  return true;
}

export function bindStorageDisk(labId: string, deviceId: string, user: string, diskKey: string, driveId: string | null, automatic: boolean) {
  const source = sourceRow(labId, deviceId);
  if (!source?.snapshot || !storageSnapshot.parse(JSON.parse(source.snapshot)).disks.some(d => d.key === diskKey)) {
    throw new ValidationError("Storage disk not found.", 404);
  }
  if (!automatic && driveId !== null) {
    if (!db.prepare("SELECT 1 FROM storageDrives WHERE id=? AND labId=?").get(driveId, labId)) {
      throw new ValidationError("Storage drive not found.", 404);
    }
    if (db.prepare("SELECT 1 FROM storageDiskMappings WHERE driveId=? AND (deviceId<>? OR diskKey<>?)").get(driveId, deviceId, diskKey)) {
      throw new ValidationError("Drive already mapped.", 409);
    }
  }
  db.transaction(() => {
    db.prepare("DELETE FROM storageDiskMappings WHERE deviceId=? AND diskKey=?").run(deviceId, diskKey);
    if (!automatic) db.prepare("INSERT INTO storageDiskMappings (deviceId,diskKey,driveId) VALUES (?,?,?)").run(deviceId, diskKey, driveId);
    audit(labId, deviceId, user, "mapping");
  })();
}

export async function refreshStorage(labId: string, deviceId: string, user: string) {
  const row = sourceRow(labId, deviceId);
  if (!row?.endpoint || !row.secretEnc) throw new ValidationError("An Unraid connection is required.");
  if (refreshing.has(deviceId)) throw new ValidationError("Storage refresh in progress.", 409);
  refreshing.add(deviceId);
  const time = new Date().toISOString();
  try {
    const snapshot = await readUnraid(row.endpoint, decryptSecret(row.secretEnc));
    if (!db.open || sourceRow(labId, deviceId)?.revision !== row.revision) {
      throw new ValidationError("Storage source changed during refresh.", 409);
    }
    db.transaction(() => {
      storeStorageSnapshot(labId, deviceId, snapshot, time);
      audit(labId, deviceId, user, "refresh");
    })();
  } catch (error) {
    if (db.open && sourceRow(labId, deviceId)?.revision === row.revision) {
      db.prepare("UPDATE storageSources SET failed=1, attemptedAt=? WHERE deviceId=?").run(time, deviceId);
      audit(labId, deviceId, user, "failed");
    }
    if (error instanceof ValidationError) throw error;
    throw new ValidationError("Unable to refresh Unraid storage.", 502);
  } finally {
    refreshing.delete(deviceId);
  }
}

export async function pollStorage(now = Date.now()) {
  const due = db.prepare(`SELECT labId,deviceId FROM storageSources WHERE enabled=1
    AND (attemptedAt IS NULL OR attemptedAt<=?) ORDER BY attemptedAt LIMIT 10`)
    .all(new Date(now - HOUR).toISOString()) as Source[];
  for (const { labId, deviceId } of due) {
    if (!db.open) return;
    if (!sourceRow(labId, deviceId)?.enabled) continue;
    try { await refreshStorage(labId, deviceId, "system"); }
    catch { /* Per-source status is recorded without response details. */ }
  }
}

export function startStorageLoop() {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await pollStorage(); }
    catch { console.error("[rackpad] storage refresh failed"); }
    finally { busy = false; }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
