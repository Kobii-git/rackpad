import { isDeepStrictEqual } from "node:util";
import { db } from "../../db.js";
import { GwnInventoryLimitError } from "./gwn-model.js";
import { storeGwnWireless } from "./gwn-wireless.js";
import { getIntegrationClient } from "./index.js";
import { writeAuditLogEntry } from "../audit-log.js";
import { getIntegrationConnectionRow, parseIntegrationConnectionSecrets } from "./connections.js";
import {
  getIntegrationSyncScheduleRow,
  listIntegrationSyncSchedules,
  loadIntegrationSyncSchedule,
  parseIntegrationSyncSchedule,
  recordIntegrationSyncScheduleResult,
  type IntegrationSyncSchedule,
} from "./schedules.js";
import {
  applyIntegrationNetworkPreview,
  buildIntegrationNetworkPreview,
} from "./network-sync.js";
import {
  applyIntegrationDeviceSync,
  filterImportableDevicesForConnection,
  sanitizeImportableDevices,
  sanitizeVirtualSwitches,
  sanitizeWifiInventory,
} from "./device-sync.js";
import { INTEGRATION_PROVIDER_INFO, type IntegrationConnectionSecrets } from "./types.js";
import type { IntegrationInventory } from "./inventory.js";
import { integrationPreviewConnectionRevision } from "./preview-tokens.js";
import {
  prepareProxmoxSyncReview, proxmoxConfirmationBaseline, proxmoxReviewRevision,
  recordProxmoxSyncReview, trackedProxmoxVmids,
} from "./proxmox-sync-review.js";
import { cronMatches, parseCronExpression } from "./cron.js";
import { ValidationError } from "../validation.js";

const AUTO_SYNC_ACTOR = "integration-auto-sync";
// Exponential backoff after consecutive failures keeps a broken controller
// from being hammered every schedule tick: 5m, 10m, 20m, ... capped at 6h.
const BACKOFF_BASE_MS = 5 * 60 * 1000;
const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;

export interface IntegrationAutoSyncRunResult {
  scheduleId: string;
  connectionId: string;
  status: "ok" | "error" | "drift";
  message: string;
}

export class IntegrationSyncBusyError extends ValidationError {
  constructor() {
    super(
      "A sync is already running for this integration connection.",
      409,
      "INTEGRATION_SYNC_BUSY",
    );
  }
}

const activeIntegrationSyncConnections = new Set<string>();

export async function withIntegrationSyncLock<T>(
  connectionId: string,
  operation: () => Promise<T> | T,
) {
  if (activeIntegrationSyncConnections.has(connectionId)) {
    throw new IntegrationSyncBusyError();
  }
  activeIntegrationSyncConnections.add(connectionId);
  try {
    return await operation();
  } finally {
    activeIntegrationSyncConnections.delete(connectionId);
  }
}

function labExists(labId: string) {
  return Boolean(db.prepare("SELECT id FROM labs WHERE id = ?").get(labId));
}

function previewChangeCount(summary: {
  vlanCreates: number;
  vlanUpdates: number;
  subnetCreates: number;
  subnetUpdates: number;
}) {
  return (
    summary.vlanCreates +
    summary.vlanUpdates +
    summary.subnetCreates +
    summary.subnetUpdates
  );
}

function applyScheduledInventory(
  schedule: IntegrationSyncSchedule,
  connection: IntegrationConnectionSecrets,
  inventory: IntegrationInventory,
  targetLabs: string[],
  actor: string,
  proxmoxRun?: { observedAt: string; revision: string; baseline?: ReturnType<typeof proxmoxConfirmationBaseline> },
) {
  const labMessages: string[] = [];
  for (const labId of targetLabs) {
    if (!labExists(labId)) {
      labMessages.push(`${labId}: lab no longer exists, skipped`);
      continue;
    }
    // Merge previews only surface missing records. Skip uses the engine's
    // update-aware diff but never authorizes deletes. Destructive mirror
    // behavior stays disabled until source ownership is durable.
    const preview = buildIntegrationNetworkPreview({
      connection: { ...connection, labId },
      collection: inventory.collection,
      policy: schedule.mode === "merge" ? "merge" : "mirror",
    });
    const changes = previewChangeCount(preview.summary);

    const parts: string[] = [];
    if (changes > 0) {
      const applied = applyIntegrationNetworkPreview({
        preview,
        allowDeletes: false,
        actor,
      });
      parts.push(
        `+${applied.createdVlanIds.length} VLAN(s), +${applied.createdSubnetIds.length} subnet(s), ${applied.updatedVlanIds.length + applied.updatedSubnetIds.length} update(s)`,
      );
    }

    const sanitizationWarnings: string[] = [];
    const importableDevices = filterImportableDevicesForConnection(
      connection,
      sanitizeImportableDevices(
        inventory.importableDevices ?? [],
        sanitizationWarnings,
        false,
        Boolean(proxmoxRun),
      ),
    );
    const wifiInventory = connection.syncWifi
      ? sanitizeWifiInventory(
          inventory.wifi ?? null,
          sanitizationWarnings,
        )
      : null;
    const virtualSwitches = sanitizeVirtualSwitches(
      inventory.virtualSwitches ?? [],
    );
    const review = proxmoxRun && prepareProxmoxSyncReview(connection.id, labId, proxmoxRun.revision, inventory.proxmoxCoverage);
    let matches: NonNullable<ReturnType<typeof applyIntegrationDeviceSync>["proxmoxMatches"]> = [];
    if (
      importableDevices.length > 0 ||
      wifiInventory ||
      virtualSwitches.length > 0
    ) {
      const deviceResult = applyIntegrationDeviceSync({
        labId,
        importableDevices,
        wifi: wifiInventory,
        virtualSwitches,
        vendor: INTEGRATION_PROVIDER_INFO[connection.provider].vendor,
        refreshProxmoxLastSeenAt: proxmoxRun?.observedAt,
        proxmoxBindings: review?.bindings,
        actor,
      });
      if (
        deviceResult.createdDeviceIds.length > 0 ||
        deviceResult.createdSsidIds.length > 0
      ) {
        parts.push(
          `+${deviceResult.createdDeviceIds.length} device(s), +${deviceResult.createdSsidIds.length} SSID(s)`,
        );
      }
      const refreshed = deviceResult.refreshedLastSeen;
      matches = deviceResult.proxmoxMatches ?? [];
      if (refreshed) {
        parts.push(`Last seen refreshed for ${refreshed.hosts} host(s), ${refreshed.guests} guest(s)`);
        if (deviceResult.createdPortCount || deviceResult.createdVirtualSwitchIds.length || deviceResult.createdIpAssignmentIds.length) {
          parts.push(`+${deviceResult.createdPortCount} port(s), +${deviceResult.createdVirtualSwitchIds.length} bridge(s), +${deviceResult.createdIpAssignmentIds.length} IP assignment(s)`);
        }
      }
      if (deviceResult.skipped.length > 0) {
        parts.push(`${deviceResult.skipped.length} record(s) skipped`);
      }
    }
    if (sanitizationWarnings.length > 0) {
      parts.push(`${sanitizationWarnings.length} invalid value(s) skipped`);
    }
    if (review) {
      const evidence = inventory.proxmoxCoverage;
      const coverage = evidence && { ...evidence, complete: evidence.complete && sanitizationWarnings.length === 0 };
      // Additional target labs always retain manual review. Only a verified
      // collection can authorize updates to an existing identity.
      const automatic = labId === connection.labId && proxmoxRun.baseline && coverage?.complete
        ? { actor, baseline: proxmoxRun.baseline, sources: importableDevices } : undefined;
      const { pending, newlyMissing, applied } = recordProxmoxSyncReview(review, matches, coverage, proxmoxRun.observedAt, automatic);
      if (applied) parts.push(`${applied} device update(s) automatically applied`);
      if (evidence?.complete && !coverage?.complete) parts.push("Missing-device checks skipped after inventory validation");
      if (pending || newlyMissing) parts.push(`${pending} device change(s) to review, ${newlyMissing} newly missing device(s)`);
    }

    labMessages.push(
      `${labId}: ${parts.length > 0 ? parts.join(", ") : "in sync"}`,
    );
  }
  if (proxmoxRun && inventory.warnings.length > 0) {
    labMessages.push(`${inventory.warnings.length} Proxmox collection warning(s)`);
  }
  if (proxmoxRun && !inventory.proxmoxCoverage?.complete) {
    labMessages.push("Missing-device checks skipped because Proxmox inventory completeness could not be verified.");
  }
  return labMessages.join(" | ") || "No target labs configured.";
}

async function runIntegrationSyncScheduleUnlocked(
  scheduleId: string,
  requestedBy?: string,
): Promise<IntegrationAutoSyncRunResult> {
  const schedule = loadIntegrationSyncSchedule(scheduleId);
  const row = getIntegrationConnectionRow(schedule.connectionId);
  if (!row) throw new ValidationError("Integration connection not found.", 404);

  const proxmox = row.provider === "proxmox";
  const gwn = row.provider === "gwn";
  const revision = proxmox || gwn ? integrationPreviewConnectionRevision(row) : null;
  const labId = String(row.labId);
  const targetLabs = schedule.labIds.length > 0 ? [...new Set(schedule.labIds)] : [labId];
  const actor = revision && requestedBy ? requestedBy : AUTO_SYNC_ACTOR;
  const trigger = requestedBy ? "on demand" : "scheduled";
  const scope = [...new Set([labId, ...targetLabs])];
  const observedAt = new Date().toISOString();

  function configurationIsCurrent() {
    if (!revision) return true;
    const current = getIntegrationConnectionRow(schedule.connectionId);
    const currentSchedule = getIntegrationSyncScheduleRow(scheduleId);
    return Boolean(
      current && integrationPreviewConnectionRevision(current) === revision &&
      currentSchedule && isDeepStrictEqual(parseIntegrationSyncSchedule(currentSchedule), schedule),
    );
  }

  function finish(
    status: IntegrationAutoSyncRunResult["status"],
    message: string,
    state?: { failureCount: number; pausedUntil: string | null },
  ): IntegrationAutoSyncRunResult {
    if (state) recordIntegrationSyncScheduleResult(scheduleId, { status, message, ...state });
    if (revision) {
      writeAuditLogEntry({
        user: actor,
        action: gwn ? "integration.gwn.sync.run" : "integration.proxmox.sync.run",
        entityType: "IntegrationSyncSchedule",
        entityId: scheduleId,
        labIds: scope,
        summary: `${gwn ? "GWN" : "Proxmox"} auto-sync ${schedule.name} (${trigger}, ${status}). ${message}`,
      });
    }
    return { scheduleId, connectionId: schedule.connectionId, status, message };
  }

  const configurationChanged = () =>
    finish("drift", "The connection or schedule changed during collection. Run the current schedule again.");
  if (revision && (!row.enabled || (!requestedBy && !schedule.enabled))) {
    return finish("drift", "The connection or schedule was disabled before collection.");
  }
  let applying = false;
  try {
    const connection = parseIntegrationConnectionSecrets(row);
    if (INTEGRATION_PROVIDER_INFO[connection.provider].capabilities.health) throw new ValidationError("External health providers require explicit inventory adoption; automatic sync is unavailable.");
    const client = getIntegrationClient(connection.provider);
    if (!client) throw new Error("No client is available for this provider.");
    if (!connection.authSecret) throw new Error("The connection has no stored secret.");

    const reviewRevision = proxmox && revision ? proxmoxReviewRevision(row) : null;
    const baseline = reviewRevision && connection.options?.autoConfirmProxmoxChanges && targetLabs.includes(labId)
      ? proxmoxConfirmationBaseline(connection.id, labId, reviewRevision) : undefined;
    const inventory = reviewRevision && client.fetchProxmoxAutoSyncInventory
      ? await client.fetchProxmoxAutoSyncInventory(connection, trackedProxmoxVmids(connection.id, targetLabs, reviewRevision))
      : await client.fetchInventory(connection);
    const apply = () => {
      if (!configurationIsCurrent()) return configurationChanged();
      applying = true;
      const message = applyScheduledInventory(schedule, connection, inventory, targetLabs, actor,
        reviewRevision ? { observedAt, revision: reviewRevision, baseline } : undefined);
      if (gwn && connection.syncWifi && inventory.gwnWireless && targetLabs.includes(labId)) {
        storeGwnWireless(connection.id, observedAt, inventory.gwnWireless);
      }
      return finish("ok", message, { failureCount: 0, pausedUntil: null });
    };
    // Publish inventory, freshness and the history row together. A
    // failure within any target lab rolls back the whole apply.
    return revision ? db.transaction(apply)() : apply();
  } catch (error) {
    const recordFailure = () => {
      if (!configurationIsCurrent()) return configurationChanged();
      const failureCount = schedule.failureCount + 1;
      const backoffMs = Math.min(BACKOFF_BASE_MS * 2 ** (failureCount - 1), BACKOFF_CAP_MS);
      const pausedUntil = new Date(Date.now() + backoffMs).toISOString();
      // Keep provider response text out of durable run history.
      const reason = gwn
        ? (error instanceof GwnInventoryLimitError ? error.message : "GWN sync failed. Check the connection and its permissions.")
        : proxmox
        ? (applying
          ? "Proxmox inventory could not be applied. The run was rolled back."
          : "Proxmox inventory could not be collected. Check the connection and its permissions.")
        : error instanceof Error ? error.message : "Auto-sync failed.";
      const message = `${reason} Retrying after ${Math.round(backoffMs / 60000)} minute(s) (failure ${failureCount}).`;
      return finish("error", message, { failureCount, pausedUntil });
    };
    return revision ? db.transaction(recordFailure)() : recordFailure();
  }
}

export async function runIntegrationSyncSchedule(
  scheduleId: string,
  requestedBy?: string,
): Promise<IntegrationAutoSyncRunResult> {
  const schedule = loadIntegrationSyncSchedule(scheduleId);
  return withIntegrationSyncLock(schedule.connectionId, () =>
    runIntegrationSyncScheduleUnlocked(scheduleId, requestedBy),
  );
}

// Scans the minutes since the previous tick (bounded) so a slow event loop
// or drifted timer cannot silently skip a scheduled run.
export function findDueIntegrationSyncSchedules(
  now: Date,
  previousTick: Date | null,
) {
  const due: string[] = [];
  const windowStart = previousTick
    ? Math.max(previousTick.getTime(), now.getTime() - 5 * 60 * 1000)
    : now.getTime() - 60 * 1000;

  const enabledConnections = new Set(
    (
      db
        .prepare("SELECT id FROM integrationConnections WHERE enabled = 1")
        .all() as Array<{ id: string }>
    ).map((row) => row.id),
  );

  for (const schedule of listIntegrationSyncSchedules()) {
    if (!schedule.enabled) continue;
    if (!enabledConnections.has(schedule.connectionId)) continue;
    if (
      schedule.pausedUntil &&
      new Date(schedule.pausedUntil).getTime() > now.getTime()
    ) {
      continue;
    }

    let parsed;
    try {
      parsed = parseCronExpression(schedule.cron);
    } catch {
      continue;
    }

    const lastRun = schedule.lastRunAt
      ? new Date(schedule.lastRunAt).getTime()
      : 0;
    for (
      let minute = Math.floor(windowStart / 60000) * 60000 + 60000;
      minute <= Math.floor(now.getTime() / 60000) * 60000;
      minute += 60000
    ) {
      if (cronMatches(parsed, new Date(minute)) && lastRun < minute) {
        due.push(schedule.id);
        break;
      }
    }
  }
  return due;
}

export async function runDueIntegrationAutoSyncs(
  now: Date,
  previousTick: Date | null,
): Promise<IntegrationAutoSyncRunResult[]> {
  const results: IntegrationAutoSyncRunResult[] = [];
  // Sequential on purpose: one slow or broken controller must not fan out
  // into parallel load, and SQLite writes stay uncontended.
  for (const scheduleId of findDueIntegrationSyncSchedules(now, previousTick)) {
    try {
      results.push(await runIntegrationSyncSchedule(scheduleId));
    } catch (error) {
      if (!(error instanceof IntegrationSyncBusyError)) throw error;
      const schedule = loadIntegrationSyncSchedule(scheduleId);
      results.push({
        scheduleId,
        connectionId: schedule.connectionId,
        status: "drift",
        message: "A sync is already running for this connection; this occurrence was skipped.",
      });
    }
  }
  return results;
}

let autoSyncHandle: NodeJS.Timeout | null = null;
let autoSyncRunning = false;
let previousTick: Date | null = null;

export function startIntegrationAutoSyncLoop(tickMs = 60_000) {
  if (tickMs <= 0) return () => {};
  if (autoSyncHandle) clearInterval(autoSyncHandle);

  autoSyncHandle = setInterval(() => {
    if (autoSyncRunning) return;
    autoSyncRunning = true;
    const now = new Date();
    void runDueIntegrationAutoSyncs(now, previousTick)
      .catch((error) => {
        console.error(
          "[rackpad] Integration auto-sync failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        previousTick = now;
        autoSyncRunning = false;
      });
  }, tickMs);
  autoSyncHandle.unref?.();

  return () => {
    if (autoSyncHandle) clearInterval(autoSyncHandle);
    autoSyncHandle = null;
    previousTick = null;
  };
}
