import { createHash } from "node:crypto";
import { db } from "../../db.js";
import { writeAuditLogEntry } from "../audit-log.js";
import { ValidationError } from "../validation.js";
import type { IntegrationDeviceSyncResult, ProxmoxSyncBindings } from "./device-sync.js";
import type { IntegrationImportableDevice, IntegrationInventory } from "./inventory.js";
import {
  isProxmoxReviewValue,
  parseProxmoxFieldChanges,
  PROXMOX_REVIEW_FIELDS,
  type ProxmoxFieldChange,
  type ProxmoxReviewField,
} from "./proxmox-sync-review-model.js";

interface SyncRecord {
  connectionId: string;
  labId: string;
  deviceId: string;
  revision: string;
  sourceId: string | null;
  sourceKey: string | null;
  observedAt: string;
  missingSince: string | null;
  changes: string;
  dismissedChanges: string;
}
type Coverage = IntegrationInventory["proxmoxCoverage"];
type DeviceFields = Record<ProxmoxReviewField, string | number | null>;

function recordsForLab(connectionId: string, labId: string, revision: string) {
  return db.prepare("SELECT * FROM proxmoxSyncRecords WHERE connectionId = ? AND labId = ? AND revision = ?")
    .all(connectionId, labId, revision) as SyncRecord[];
}

export function trackedProxmoxVmids(connectionId: string, labIds: string[], revision: string) {
  const ids = new Set<number>();
  for (const labId of labIds) {
    for (const { sourceKey, missingSince } of recordsForLab(connectionId, labId, revision)) {
      if (missingSince) continue;
      const guest = /^(?:qemu|lxc):([1-9]\d{2,8}):/.exec(sourceKey ?? "");
      if (guest) ids.add(Number(guest[1]));
    }
  }
  return [...ids];
}

export function prepareProxmoxSyncReview(connectionId: string, labId: string, revision: string, coverage: Coverage) {
  const previous = recordsForLab(connectionId, labId, revision);
  const byRef = new Map<string, string>();
  const reservedDeviceIds = new Set<string>();
  const unverifiedRefs = new Set<string>();
  const refByKey = new Map([...(coverage?.records ?? [])].map(([ref, key]) => [key, ref]));
  for (const row of previous) {
    if (!row.sourceKey) continue;
    reservedDeviceIds.add(row.deviceId);
    const ref = row.sourceId === coverage?.sourceId ? refByKey.get(row.sourceKey) : undefined;
    if (ref) {
      byRef.set(ref, row.deviceId);
    } else if (row.sourceId !== coverage?.sourceId || !coverage?.complete) {
      const previousRef = row.sourceKey.startsWith("host:")
        ? row.sourceKey : row.sourceKey.split(":").slice(0, 2).join(":");
      unverifiedRefs.add(previousRef);
    }
  }
  const bindings: ProxmoxSyncBindings = { byRef, reservedDeviceIds, unverifiedRefs };
  return { connectionId, labId, revision, previous, bindings };
}

function changesForDevice(source: IntegrationImportableDevice, device: DeviceFields) {
  const reported = {
    hostname: source.name,
    cpuCores: source.metadata?.cpuCores,
    memoryGb: source.metadata?.memoryGb,
    storageGb: source.metadata?.storageGb,
  };
  const changes: ProxmoxFieldChange[] = [];
  for (const field of PROXMOX_REVIEW_FIELDS) {
    const before = device[field];
    const after = reported[field];
    if (isProxmoxReviewValue(field, after) && (before === null || isProxmoxReviewValue(field, before)) && before !== after) {
      changes.push({ field, before, after });
    }
  }
  return JSON.stringify(changes);
}

export function recordProxmoxSyncReview(
  plan: ReturnType<typeof prepareProxmoxSyncReview>,
  matches: NonNullable<IntegrationDeviceSyncResult["proxmoxMatches"]>,
  coverage: Coverage,
  observedAt: string,
) {
  const { connectionId, labId, revision, previous } = plan;
  const previousByDevice = new Map(previous.map(row => [row.deviceId, row]));
  const presentKeys = new Set(coverage?.records.values());
  const matchedIds = new Set<string>();
  const write = db.prepare(`
    INSERT INTO proxmoxSyncRecords (
      connectionId, labId, deviceId, revision, sourceId, sourceKey, observedAt, changes, dismissedChanges
    ) VALUES (@connectionId, @labId, @deviceId, @revision, @sourceId, @sourceKey, @observedAt, @changes, @dismissedChanges)
    ON CONFLICT(connectionId, labId, deviceId) DO UPDATE SET
      revision = excluded.revision, sourceId = excluded.sourceId, sourceKey = excluded.sourceKey,
      observedAt = excluded.observedAt, changes = excluded.changes, missingSince = NULL, dismissedChanges = excluded.dismissedChanges
  `);
  const read = db.prepare("SELECT hostname, cpuCores, memoryGb, storageGb FROM devices WHERE id = ? AND labId = ?");
  let pending = 0;
  let newlyMissing = 0;

  for (const { source, deviceId } of matches) {
    const ref = source.proxmoxRef;
    const device = read.get(deviceId, labId) as DeviceFields | undefined;
    if (!ref || !device) continue;
    const old = previousByDevice.get(deviceId);
    const sourceKey = old?.sourceKey ?? (coverage?.complete ? coverage.records.get(ref) ?? null : null);
    const sourceId = sourceKey ? old?.sourceId ?? coverage?.sourceId ?? null : null;
    const changes = changesForDevice(source, device);
    const dismissedChanges = old?.dismissedChanges === changes ? changes : "[]";
    matchedIds.add(deviceId);
    if (!old && !sourceKey && changes === "[]") continue;
    write.run({ connectionId, labId, deviceId, revision, sourceId, sourceKey, observedAt, changes, dismissedChanges });
    if (changes !== "[]" && changes !== dismissedChanges) pending++;
  }
  const updateUnmatched = db.prepare(`
    UPDATE proxmoxSyncRecords SET missingSince = ?, changes = '[]' WHERE connectionId = ? AND labId = ? AND deviceId = ?
  `);
  for (const row of previous) {
    if (matchedIds.has(row.deviceId)) continue;
    let missing = row.missingSince;
    if (row.sourceKey && row.sourceId === coverage?.sourceId) {
      if (presentKeys.has(row.sourceKey)) missing = null;
      else if (coverage.complete && !missing) {
        missing = observedAt;
        newlyMissing++;
      }
    }
    updateUnmatched.run(missing, connectionId, labId, row.deviceId);
  }
  return { pending, newlyMissing };
}

function reviewToken(row: SyncRecord) {
  return createHash("sha256").update(JSON.stringify([
    row.connectionId, row.labId, row.deviceId, row.revision, row.observedAt, row.changes,
  ])).digest("hex");
}

export function listProxmoxSyncReviews(connectionId: string, revision: string) {
  const rows = db.prepare(`
    SELECT r.*, d.hostname, labs.name AS labName FROM proxmoxSyncRecords r
    JOIN devices d ON d.id = r.deviceId AND d.labId = r.labId
    JOIN labs ON labs.id = r.labId
    WHERE r.connectionId = ? AND r.revision = ?
      AND (r.missingSince IS NOT NULL OR (r.changes <> '[]' AND r.changes <> r.dismissedChanges))
    ORDER BY labs.name, d.hostname, d.id
  `).all(connectionId, revision) as Array<SyncRecord & { hostname: string; labName: string }>;
  return rows.map(row => ({
    deviceId: row.deviceId, hostname: row.hostname, labName: row.labName,
    observedAt: row.observedAt, missingSince: row.missingSince,
    changes: parseProxmoxFieldChanges(row.changes), token: reviewToken(row),
  }));
}

export function decideProxmoxSyncReview(input: {
  connectionId: string;
  revision: string;
  deviceId: string;
  token: string;
  decision: "apply" | "dismiss";
  actor: string;
}) {
  return db.transaction(() => {
    const row = db.prepare(`
      SELECT * FROM proxmoxSyncRecords
      WHERE connectionId = ? AND revision = ? AND deviceId = ?
    `).get(input.connectionId, input.revision, input.deviceId) as SyncRecord | undefined;
    if (!row || row.missingSince || row.changes === "[]" || row.changes === row.dismissedChanges ||
        reviewToken(row) !== input.token) {
      throw new ValidationError("The Proxmox review has changed. Refresh it and try again.", 409);
    }
    const changes = parseProxmoxFieldChanges(row.changes);
    if (input.decision === "apply") {
      const current = db.prepare("SELECT hostname, cpuCores, memoryGb, storageGb FROM devices WHERE id = ? AND labId = ?")
        .get(row.deviceId, row.labId) as DeviceFields | undefined;
      if (!current || changes.some(change => current[change.field] !== change.before)) {
        throw new ValidationError("This device was edited after the Proxmox sync. Run the sync again to review current values.", 409);
      }
      // Field names come only from the validated, fixed list in the review model.
      db.prepare(`UPDATE devices SET ${changes.map(change => `${change.field} = ?`).join(", ")} WHERE id = ? AND labId = ?`)
        .run(...changes.map(change => change.after), row.deviceId, row.labId);
    }
    db.prepare(`
      UPDATE proxmoxSyncRecords SET changes = '[]', dismissedChanges = ?
      WHERE connectionId = ? AND labId = ? AND deviceId = ?
    `).run(input.decision === "dismiss" ? row.changes : "[]", row.connectionId, row.labId, row.deviceId);
    writeAuditLogEntry({
      user: input.actor,
      action: `integration.proxmox.sync.${input.decision}`,
      entityType: "Device",
      entityId: row.deviceId,
      labIds: [row.labId],
      summary: `${input.decision === "apply" ? "Applied" : "Dismissed"} Proxmox changes for ${changes.map(change => change.field).join(", ")}.`,
    });
  })();
}
