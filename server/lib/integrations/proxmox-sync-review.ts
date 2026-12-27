import { createHash } from "node:crypto";
import { db } from "../../db.js";
import { writeAuditLogEntry } from "../audit-log.js";
import { ValidationError } from "../validation.js";
import { integrationPreviewConnectionRevision } from "./preview-tokens.js";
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

// A decision policy change must invalidate an in-flight collection, but must
// not orphan existing bindings, dismissals or missing-device reviews.
export function proxmoxReviewRevision(row: Record<string, unknown>) {
  return integrationPreviewConnectionRevision({ ...row, options: "{}" });
}

export function proxmoxConfirmationBaseline(connectionId: string, labId: string, revision: string) {
  const rows = db.prepare(`
    SELECT d.id, d.hostname, d.cpuCores, d.memoryGb, d.storageGb, r.sourceId, r.sourceKey
    FROM proxmoxSyncRecords r JOIN devices d ON d.id = r.deviceId AND d.labId = r.labId
    WHERE r.connectionId = ? AND r.labId = ? AND r.revision = ? AND r.sourceKey IS NOT NULL
      AND r.missingSince IS NULL AND NOT EXISTS (
        SELECT 1 FROM proxmoxSyncRecords other
        WHERE other.labId = r.labId AND other.connectionId <> r.connectionId AND other.sourceKey IS NOT NULL
          AND (other.deviceId = d.id OR (other.sourceId = r.sourceId AND other.sourceKey = r.sourceKey))
      )
      AND NOT EXISTS (
        SELECT 1 FROM proxmoxObservations vm WHERE vm.deviceId = d.id
          AND (vm.reviewReason IS NOT NULL OR vm.connectionId <> r.connectionId OR vm.sourceId <> r.sourceId
            OR r.sourceKey <> 'qemu:' || vm.vmid || ':' || vm.guestUid || ':' || vm.registrationTime)
      )
      AND NOT EXISTS (
        SELECT 1 FROM proxmoxObservations vm WHERE vm.labId = r.labId AND vm.sourceId = r.sourceId
          AND vm.deviceId <> d.id AND r.sourceKey LIKE 'qemu:' || vm.vmid || ':%'
      )
  `).all(connectionId, labId, revision) as Array<DeviceFields & { id: string; sourceId: string; sourceKey: string }>;
  return new Map(rows.map(row => [row.id, row]));
}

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
  automatic?: { baseline: ReturnType<typeof proxmoxConfirmationBaseline>; actor: string; sources: IntegrationImportableDevice[] },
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
  let applied = 0;
  const names = new Map<string, number>();
  const refs = new Map<string, number>();
  // Recheck ownership after collection in case another connection or an
  // operator established a conflicting binding while this sync was in flight.
  const eligible = automatic && coverage?.complete ? proxmoxConfirmationBaseline(connectionId, labId, revision) : undefined;
  if (automatic && coverage?.complete) {
    for (const source of automatic.sources) {
      const name = source.name.trim().toLowerCase();
      names.set(name, (names.get(name) ?? 0) + 1);
      if (source.proxmoxRef) refs.set(source.proxmoxRef, (refs.get(source.proxmoxRef) ?? 0) + 1);
    }
  }
  const nameConflict = db.prepare("SELECT 1 FROM devices WHERE labId = ? AND id <> ? AND trim(hostname) = ? COLLATE NOCASE LIMIT 1");

  for (const { source, deviceId } of matches) {
    const ref = source.proxmoxRef;
    const device = read.get(deviceId, labId) as DeviceFields | undefined;
    if (!ref || !device) continue;
    const old = previousByDevice.get(deviceId);
    matchedIds.add(deviceId);
    if (!coverage?.complete && old?.missingSince) continue;
    const sourceKey = old?.sourceKey ?? (coverage?.complete ? coverage.records.get(ref) ?? null : null);
    const sourceId = sourceKey ? old?.sourceId ?? coverage?.sourceId ?? null : null;
    const changes = changesForDevice(source, device);
    const dismissedChanges = old && (!coverage?.complete || old.dismissedChanges === changes) ? old.dismissedChanges : "[]";
    if (!old && !sourceKey && changes === "[]") continue;
    write.run({ connectionId, labId, deviceId, revision, sourceId, sourceKey, observedAt, changes, dismissedChanges });
    if (changes === "[]" || changes === dismissedChanges) continue;
    const baseline = automatic?.baseline.get(deviceId);
    if (automatic && baseline && eligible?.has(deviceId) && coverage?.complete && old?.sourceKey && !old.missingSince &&
        baseline.sourceKey === old.sourceKey && baseline.sourceId === old.sourceId && old.observedAt <= observedAt &&
        old.sourceId === coverage.sourceId && coverage.records.get(ref) === old.sourceKey &&
        plan.bindings.byRef.get(ref) === deviceId && refs.get(ref) === 1 &&
        PROXMOX_REVIEW_FIELDS.every(field => baseline[field] === device[field]) &&
        names.get(source.name.trim().toLowerCase()) === 1 && !nameConflict.get(labId, deviceId, source.name)) {
      decideProxmoxSyncReview({
        connectionId, revision, deviceId, decision: "auto-apply", actor: automatic.actor,
        token: reviewToken({ connectionId, labId, deviceId, revision, observedAt, changes }),
      });
      applied++;
    } else pending++;
  }
  const updateUnmatched = db.prepare(`
    UPDATE proxmoxSyncRecords SET missingSince = ?, changes = '[]' WHERE connectionId = ? AND labId = ? AND deviceId = ?
  `);
  for (const row of previous) {
    if (matchedIds.has(row.deviceId)) continue;
    let missing = row.missingSince;
    if (coverage?.complete && row.sourceKey && row.sourceId === coverage.sourceId) {
      if (presentKeys.has(row.sourceKey)) missing = null;
      else if (!missing) {
        missing = observedAt;
        newlyMissing++;
      }
    }
    updateUnmatched.run(missing, connectionId, labId, row.deviceId);
  }
  return { pending, newlyMissing, applied };
}

function reviewToken(row: Pick<SyncRecord, "connectionId" | "labId" | "deviceId" | "revision" | "observedAt" | "changes">) {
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
  decision: "apply" | "dismiss" | "auto-apply";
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
    if (input.decision !== "dismiss") {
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
      summary: input.decision === "auto-apply"
        ? "Automatically applied Proxmox changes. " + changes.map(change =>
          `${change.field} ${change.before ?? "unset"} → ${change.after}`).join(", ")
        : `${input.decision === "apply" ? "Applied" : "Dismissed"} Proxmox changes for ${changes.map(change => change.field).join(", ")}.`,
    });
  })();
}
