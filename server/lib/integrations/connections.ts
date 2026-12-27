import { assertSavedSecretCanBeReused, normalizeIntegrationBaseUrl } from "./connection-endpoint.js";
export { normalizeIntegrationBaseUrl } from "./connection-endpoint.js";
import { parseIntegrationOptions, type IntegrationConnectionOptions } from "./options.js";
import { externalSourceIdentity, invalidateExternalConnection } from "./external-health.js";
import { db } from "../../db.js";
import { createId } from "../ids.js";
import { decryptSecret, encryptOptionalSecret } from "../secret-crypto.js";
import { ValidationError } from "../validation.js";
import {
  INTEGRATION_PROVIDER_INFO,
  type IntegrationAuthKind,
  type IntegrationAutoSyncMode,
  type IntegrationConnectionPublic,
  type IntegrationConnectionSecrets,
  type IntegrationConnectionStatus,
  type IntegrationProvider,
} from "./types.js";


function parseSummary(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseStatus(value: unknown): IntegrationConnectionStatus {
  if (value === "ok" || value === "error") return value;
  return "unknown";
}

function parseAutoSyncMode(value: unknown): IntegrationAutoSyncMode {
  if (value === "mirror" || value === "overwrite" || value === "skip") {
    return "skip";
  }
  return "merge";
}

function parseAutoSyncStatus(value: unknown): "ok" | "error" | "drift" | null {
  if (value === "ok" || value === "error" || value === "drift") return value;
  return null;
}

function parseLabIds(value: unknown): string[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((entry) => String(entry)).filter(Boolean);
    }
    return [];
  } catch {
    return [];
  }
}

export function parseIntegrationConnectionPublic(
  row: Record<string, unknown>,
): IntegrationConnectionPublic {
  return {
    options: parseIntegrationOptions(row.options,String(row.provider)),
    healthPollingEnabled: Boolean(row.healthPollingEnabled),
    healthIntervalSeconds: Number(row.healthIntervalSeconds ?? 60),
    healthLastCheckedAt: row.healthLastCheckedAt ? String(row.healthLastCheckedAt) : null,
    healthLastError: row.healthLastError ? String(row.healthLastError) : null,
    id: String(row.id),
    labId: String(row.labId),
    provider: String(row.provider) as IntegrationProvider,
    name: String(row.name),
    baseUrl: String(row.baseUrl),
    authKind: String(row.authKind) as IntegrationAuthKind,
    authId: row.authId ? String(row.authId) : null,
    hasSecret: Boolean(row.authSecretEnc),
    siteRef: row.siteRef ? String(row.siteRef) : null,
    scopeRefs: parseLabIds(row.scopeRefs),
    verifyTls: Boolean(row.verifyTls),
    enabled: Boolean(row.enabled),
    syncVlans: Boolean(row.syncVlans),
    syncSubnets: Boolean(row.syncSubnets),
    syncDhcp: Boolean(row.syncDhcp),
    syncSwitches: Boolean(row.syncSwitches ?? 1),
    syncGateways: Boolean(row.syncGateways ?? 1),
    syncAccessPoints: Boolean(row.syncAccessPoints ?? 1),
    syncHosts: Boolean(row.syncHosts ?? 1),
    syncGuests: Boolean(row.syncGuests ?? 1),
    syncWifi: Boolean(row.syncWifi ?? 1),
    lastStatus: parseStatus(row.lastStatus),
    lastCheckedAt: row.lastCheckedAt ? String(row.lastCheckedAt) : null,
    lastError: row.lastError ? String(row.lastError) : null,
    lastSummary: parseSummary(row.lastSummary),
    autoSyncEnabled: Boolean(row.autoSyncEnabled),
    autoSyncMode: parseAutoSyncMode(row.autoSyncMode),
    autoSyncCron: row.autoSyncCron ? String(row.autoSyncCron) : null,
    autoSyncLabIds: parseLabIds(row.autoSyncLabIds),
    autoSyncFailureCount: Number(row.autoSyncFailureCount ?? 0),
    autoSyncPausedUntil: row.autoSyncPausedUntil
      ? String(row.autoSyncPausedUntil)
      : null,
    lastAutoSyncAt: row.lastAutoSyncAt ? String(row.lastAutoSyncAt) : null,
    lastAutoSyncStatus: parseAutoSyncStatus(row.lastAutoSyncStatus),
    lastAutoSyncMessage: row.lastAutoSyncMessage
      ? String(row.lastAutoSyncMessage)
      : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  };
}

export function listIntegrationConnections(labId?: string) {
  const rows = labId
    ? db
        .prepare(
          "SELECT * FROM integrationConnections WHERE labId = ? ORDER BY provider, name, id",
        )
        .all(labId)
    : db
        .prepare(
          "SELECT * FROM integrationConnections ORDER BY labId, provider, name, id",
        )
        .all();
  return (rows as Record<string, unknown>[]).map(
    parseIntegrationConnectionPublic,
  );
}

export function getIntegrationConnectionRow(id: string) {
  return db
    .prepare("SELECT * FROM integrationConnections WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
}

export function loadIntegrationConnectionSecrets(
  id: string,
  labId?: string,
): IntegrationConnectionSecrets {
  const row = getIntegrationConnectionRow(id);
  if (!row) {
    throw new ValidationError("Integration connection not found.", 404);
  }
  if (labId && String(row.labId) !== labId) {
    throw new ValidationError(
      "Integration connection does not belong to this lab.",
      403,
    );
  }
  return parseIntegrationConnectionSecrets(row);
}

export function parseIntegrationConnectionSecrets(
  row: Record<string, unknown>,
  authSecretOverride?: string,
): IntegrationConnectionSecrets {
  return {
    options: parseIntegrationOptions(row.options,String(row.provider)),
    id: String(row.id),
    labId: String(row.labId),
    provider: String(row.provider) as IntegrationProvider,
    name: String(row.name),
    baseUrl: String(row.baseUrl),
    authKind: String(row.authKind) as IntegrationAuthKind,
    authId: row.authId ? String(row.authId) : null,
    authSecret: row.authKind === "anonymous" ? null :
      authSecretOverride ?? (row.authSecretEnc ? decryptSecret(String(row.authSecretEnc)) : null),
    siteRef: row.siteRef ? String(row.siteRef) : null,
    scopeRefs: parseLabIds(row.scopeRefs),
    verifyTls: Boolean(row.verifyTls),
    enabled: Boolean(row.enabled),
    syncVlans: Boolean(row.syncVlans),
    syncSubnets: Boolean(row.syncSubnets),
    syncDhcp: Boolean(row.syncDhcp),
    syncSwitches: Boolean(row.syncSwitches ?? 1),
    syncGateways: Boolean(row.syncGateways ?? 1),
    syncAccessPoints: Boolean(row.syncAccessPoints ?? 1),
    syncHosts: Boolean(row.syncHosts ?? 1),
    syncGuests: Boolean(row.syncGuests ?? 1),
    syncWifi: Boolean(row.syncWifi ?? 1),
    autoSyncEnabled: Boolean(row.autoSyncEnabled),
    autoSyncMode: parseAutoSyncMode(row.autoSyncMode),
    autoSyncCron: row.autoSyncCron ? String(row.autoSyncCron) : null,
    autoSyncLabIds: parseLabIds(row.autoSyncLabIds),
    autoSyncFailureCount: Number(row.autoSyncFailureCount ?? 0),
    autoSyncPausedUntil: row.autoSyncPausedUntil
      ? String(row.autoSyncPausedUntil)
      : null,
  };
}

function assertProviderAuthKind(
  provider: IntegrationProvider,
  authKind: IntegrationAuthKind,
) {
  if (!INTEGRATION_PROVIDER_INFO[provider].authKinds.includes(authKind)) {
    throw new ValidationError(
      `authKind ${authKind} is not supported for ${INTEGRATION_PROVIDER_INFO[provider].label}.`,
    );
  }
}

function createIntegrationConnectionTransaction(input: {
  options?: IntegrationConnectionOptions;
  labId: string;
  provider: IntegrationProvider;
  name: string;
  baseUrl: string;
  authKind: IntegrationAuthKind;
  authId?: string | null;
  authSecret?: string | null;
  siteRef?: string | null;
  scopeRefs?: string[];
  verifyTls?: boolean;
  enabled?: boolean;
  syncVlans?: boolean;
  syncSubnets?: boolean;
  syncDhcp?: boolean;
  syncSwitches?: boolean;
  syncGateways?: boolean;
  syncAccessPoints?: boolean;
  syncHosts?: boolean;
  syncGuests?: boolean;
  syncWifi?: boolean;
}) {
  assertProviderAuthKind(input.provider, input.authKind);
  const baseUrl = normalizeIntegrationBaseUrl(input.baseUrl,input.provider);
  if (input.provider === "gwn" && input.verifyTls === false)
    throw new ValidationError("GWN requires TLS verification.");
  const now = new Date().toISOString();
  const id = createId("intg");
  db.prepare(
    `
    INSERT INTO integrationConnections (
      id, labId, provider, name, baseUrl, authKind, authId, authSecretEnc,
      siteRef, scopeRefs, verifyTls, enabled, syncVlans, syncSubnets, syncDhcp,
      syncSwitches, syncGateways, syncAccessPoints, syncHosts, syncGuests,
      syncWifi, lastStatus, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?)
  `,
  ).run(
    id,
    input.labId,
    input.provider,
    input.name.trim(),
    baseUrl,
    input.authKind,
    input.authKind === "anonymous" ? null : input.authId?.trim() || null,
    input.authKind === "anonymous" ? null : encryptOptionalSecret(input.authSecret),
    input.siteRef?.trim() || null,
    input.scopeRefs && input.scopeRefs.length > 0
      ? JSON.stringify([...new Set(input.scopeRefs.filter(Boolean))])
      : null,
    input.verifyTls === false ? 0 : 1,
    input.enabled === false ? 0 : 1,
    input.syncVlans === false ? 0 : 1,
    input.syncSubnets === false ? 0 : 1,
    input.syncDhcp === false ? 0 : 1,
    input.syncSwitches === false ? 0 : 1,
    input.syncGateways === false ? 0 : 1,
    input.syncAccessPoints === false ? 0 : 1,
    input.syncHosts === false ? 0 : 1,
    input.syncGuests === false ? 0 : 1,
    input.syncWifi === false ? 0 : 1,
    now,
    now,
  );
  db.prepare("UPDATE integrationConnections SET options=? WHERE id=?").run(JSON.stringify(parseIntegrationOptions(input.options,input.provider)),id);
  return parseIntegrationConnectionPublic(getIntegrationConnectionRow(id)!);
}

function updateIntegrationConnectionTransaction(
  id: string,
  input: Partial<{
    name: string;
    baseUrl: string;
    options: IntegrationConnectionOptions;
    authKind: IntegrationAuthKind;
    authId: string | null;
    authSecret: string | null;
    siteRef: string | null;
    scopeRefs: string[];
    verifyTls: boolean;
    enabled: boolean;
    syncVlans: boolean;
    syncSubnets: boolean;
    syncDhcp: boolean;
    syncSwitches: boolean;
    syncGateways: boolean;
    syncAccessPoints: boolean;
    syncHosts: boolean;
    syncGuests: boolean;
    syncWifi: boolean;
    clearSecret: boolean;
    autoSyncEnabled: boolean;
    autoSyncMode: IntegrationAutoSyncMode;
    autoSyncCron: string | null;
    autoSyncLabIds: string[];
  }>,
) {
  const existing = getIntegrationConnectionRow(id);
  if (!existing) return null;

  const provider = String(existing.provider) as IntegrationProvider;
  const nextAuthKind =
    input.authKind ?? (String(existing.authKind) as IntegrationAuthKind);
  assertProviderAuthKind(provider, nextAuthKind);

  const nextName = input.name?.trim() ?? String(existing.name);
  const nextBaseUrl =
    input.baseUrl !== undefined
      ? normalizeIntegrationBaseUrl(input.baseUrl,provider)
      : String(existing.baseUrl);
  const currentOptions = parseIntegrationOptions(existing.options, provider);
  const nextOptions = input.options === undefined
    ? currentOptions
    : parseIntegrationOptions(input.options, provider);
  const currentVerifyTls = Boolean(existing.verifyTls);
  const nextVerifyTls = input.verifyTls ?? currentVerifyTls;
  if (provider === "gwn" && !nextVerifyTls) throw new ValidationError("GWN requires TLS verification.");
  if (
    nextAuthKind !== "anonymous" &&
    !input.clearSecret &&
    input.authSecret === undefined &&
    existing.authSecretEnc
  ) {
    assertSavedSecretCanBeReused(provider, {
      baseUrl: String(existing.baseUrl),
      verifyTls: currentVerifyTls,
      options: currentOptions,
    }, {
      baseUrl: nextBaseUrl,
      verifyTls: nextVerifyTls,
      options: nextOptions,
    });
  }
  const nextAuthId = nextAuthKind === "anonymous" ? null :
    input.authId !== undefined
      ? input.authId?.trim() || null
      : (existing.authId as string | null);
  if (provider === "gwn" && !nextAuthId)
    throw new ValidationError("GWN requires an app ID.");
  if (provider === "gwn" && nextAuthId !== existing.authId && existing.authSecretEnc &&
      !input.authSecret && !input.clearSecret)
    throw new ValidationError("Enter the GWN secret again to change the app ID.");
  const nextSecret = nextAuthKind === "anonymous" || input.clearSecret
    ? null
    : input.authSecret !== undefined
      ? encryptOptionalSecret(input.authSecret)
      : (existing.authSecretEnc as string | null);
  const nextSiteRef =
    input.siteRef !== undefined
      ? input.siteRef?.trim() || null
      : (existing.siteRef as string | null);
  const nextScopeRefs =
    input.scopeRefs !== undefined
      ? input.scopeRefs.length > 0
        ? JSON.stringify([...new Set(input.scopeRefs.filter(Boolean))])
        : null
      : ((existing.scopeRefs as string | null) ?? null);
  const nextEnabled =
    input.enabled !== undefined
      ? input.enabled
        ? 1
        : 0
      : (existing.enabled as number);
  const nextSyncVlans =
    input.syncVlans !== undefined
      ? input.syncVlans
        ? 1
        : 0
      : (existing.syncVlans as number);
  const nextSyncSubnets =
    input.syncSubnets !== undefined
      ? input.syncSubnets
        ? 1
        : 0
      : (existing.syncSubnets as number);
  const nextSyncDhcp =
    input.syncDhcp !== undefined
      ? input.syncDhcp
        ? 1
        : 0
      : (existing.syncDhcp as number);
  const nextSyncSwitches =
    input.syncSwitches !== undefined
      ? input.syncSwitches
        ? 1
        : 0
      : ((existing.syncSwitches as number) ?? 1);
  const nextSyncGateways =
    input.syncGateways !== undefined
      ? input.syncGateways
        ? 1
        : 0
      : ((existing.syncGateways as number) ?? 1);
  const nextSyncAccessPoints =
    input.syncAccessPoints !== undefined
      ? input.syncAccessPoints
        ? 1
        : 0
      : ((existing.syncAccessPoints as number) ?? 1);
  const nextSyncHosts =
    input.syncHosts !== undefined
      ? input.syncHosts
        ? 1
        : 0
      : ((existing.syncHosts as number) ?? 1);
  const nextSyncGuests =
    input.syncGuests !== undefined
      ? input.syncGuests
        ? 1
        : 0
      : ((existing.syncGuests as number) ?? 1);
  const nextSyncWifi =
    input.syncWifi !== undefined
      ? input.syncWifi
        ? 1
        : 0
      : ((existing.syncWifi as number) ?? 1);
  const nextAutoSyncEnabled =
    input.autoSyncEnabled !== undefined
      ? input.autoSyncEnabled
        ? 1
        : 0
      : ((existing.autoSyncEnabled as number) ?? 0);
  const nextAutoSyncMode =
    input.autoSyncMode ?? parseAutoSyncMode(existing.autoSyncMode);
  const nextAutoSyncCron =
    input.autoSyncCron !== undefined
      ? input.autoSyncCron?.trim() || null
      : ((existing.autoSyncCron as string | null) ?? null);
  const nextAutoSyncLabIds =
    input.autoSyncLabIds !== undefined
      ? JSON.stringify([...new Set(input.autoSyncLabIds.filter(Boolean))])
      : ((existing.autoSyncLabIds as string | null) ?? null);
  // Reconfiguring auto-sync clears any failure backoff so fixes take
  // effect immediately.
  const autoSyncTouched =
    input.autoSyncEnabled !== undefined ||
    input.autoSyncMode !== undefined ||
    input.autoSyncCron !== undefined ||
    input.autoSyncLabIds !== undefined;

  db.prepare(
    `
    UPDATE integrationConnections
    SET
      name = ?,
      baseUrl = ?,
      authKind = ?,
      authId = ?,
      authSecretEnc = ?,
      siteRef = ?,
      scopeRefs = ?,
      verifyTls = ?,
      enabled = ?,
      syncVlans = ?,
      syncSubnets = ?,
      syncDhcp = ?,
      syncSwitches = ?,
      syncGateways = ?,
      syncAccessPoints = ?,
      syncHosts = ?,
      syncGuests = ?,
      syncWifi = ?,
      autoSyncEnabled = ?,
      autoSyncMode = ?,
      autoSyncCron = ?,
      autoSyncLabIds = ?,
      autoSyncFailureCount = CASE WHEN ? THEN 0 ELSE autoSyncFailureCount END,
      autoSyncPausedUntil = CASE WHEN ? THEN NULL ELSE autoSyncPausedUntil END,
      updatedAt = ?
    WHERE id = ?
  `,
  ).run(
    nextName,
    nextBaseUrl,
    nextAuthKind,
    nextAuthId,
    nextSecret,
    nextSiteRef,
    nextScopeRefs,
    Number(nextVerifyTls),
    nextEnabled,
    nextSyncVlans,
    nextSyncSubnets,
    nextSyncDhcp,
    nextSyncSwitches,
    nextSyncGateways,
    nextSyncAccessPoints,
    nextSyncHosts,
    nextSyncGuests,
    nextSyncWifi,
    nextAutoSyncEnabled,
    nextAutoSyncMode,
    nextAutoSyncCron,
    nextAutoSyncLabIds,
    autoSyncTouched ? 1 : 0,
    autoSyncTouched ? 1 : 0,
    new Date().toISOString(),
    id,
  );

  db.prepare("UPDATE integrationConnections SET options=? WHERE id=?").run(JSON.stringify(nextOptions),id);
  const current = getIntegrationConnectionRow(id)!;
  invalidateExternalConnection(id, externalSourceIdentity(existing) !== externalSourceIdentity(current));
  return parseIntegrationConnectionPublic(current);
}

export function recordIntegrationAutoSyncResult(
  id: string,
  input: {
    status: "ok" | "error" | "drift";
    message: string;
    failureCount: number;
    pausedUntil: string | null;
  },
) {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE integrationConnections
    SET lastAutoSyncAt = ?, lastAutoSyncStatus = ?, lastAutoSyncMessage = ?,
        autoSyncFailureCount = ?, autoSyncPausedUntil = ?, updatedAt = ?
    WHERE id = ?
  `,
  ).run(
    now,
    input.status,
    input.message,
    input.failureCount,
    input.pausedUntil,
    now,
    id,
  );
}

export function deleteIntegrationConnection(id: string) {
  const existing = getIntegrationConnectionRow(id);
  if (!existing) return false;
  invalidateExternalConnection(id);
  db.prepare("DELETE FROM integrationConnections WHERE id = ?").run(id);
  return true;
}

export function recordIntegrationConnectionStatus(
  id: string,
  input: {
    status: IntegrationConnectionStatus;
    error?: string | null;
    summary?: Record<string, unknown> | null;
  },
) {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE integrationConnections
    SET lastStatus = ?, lastCheckedAt = ?, lastError = ?, lastSummary = ?, updatedAt = ?
    WHERE id = ?
  `,
  ).run(
    input.status,
    now,
    input.error ?? null,
    input.summary ? JSON.stringify(input.summary) : null,
    now,
    id,
  );
  const row = getIntegrationConnectionRow(id);
  return row ? parseIntegrationConnectionPublic(row) : null;
}

export function createIntegrationConnection(input: Parameters<typeof createIntegrationConnectionTransaction>[0]) {
  return db.transaction(()=>createIntegrationConnectionTransaction(input))();
}
export function updateIntegrationConnection(...args: Parameters<typeof updateIntegrationConnectionTransaction>) {
  return db.transaction(()=>updateIntegrationConnectionTransaction(...args))();
}
