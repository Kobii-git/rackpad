import { parseIntegrationOptions } from "../lib/integrations/options.js";
import { writeAuditLogEntry } from "../lib/audit-log.js";
import { assertSavedSecretCanBeReused } from "../lib/integrations/connection-endpoint.js";
import { externalHealthWorkGeneration, beginExternalHealthWork } from "../lib/integrations/external-health-epoch.js";
import { externalConfigurationRevision } from "../lib/integrations/external-health.js";
import { canWriteLab, fetchUserLabAccess } from "../lib/lab-access.js";
import { getPublicUserById } from "../lib/auth.js";
import type { FastifyRequest } from "fastify";
import { withAuditedDeletion } from '../lib/audited-deletion.js';
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { db } from "../db.js";
import { requireAdmin, requireAuth } from "../lib/auth.js";
import {
  assertLabRead,
  assertLabWrite,
  resolveLabIdsForList,
} from "../lib/lab-access.js";
import { canEncryptSecrets } from "../lib/secret-crypto.js";
import {
  createIntegrationConnection,
  deleteIntegrationConnection,
  getIntegrationConnectionRow,
  listIntegrationConnections,
  loadIntegrationConnectionSecrets,
  normalizeIntegrationBaseUrl,
  parseIntegrationConnectionPublic,
  parseIntegrationConnectionSecrets,
  recordIntegrationConnectionStatus,
  updateIntegrationConnection,
} from "../lib/integrations/connections.js";
import { getIntegrationClient } from "../lib/integrations/index.js";
import type { IntegrationConnectionSecrets } from "../lib/integrations/types.js";
import {
  applyIntegrationNetworkPreview,
  buildIntegrationNetworkPreview,
} from "../lib/integrations/network-sync.js";
import { isValidCronExpression } from "../lib/integrations/cron.js";
import { decideProxmoxSyncReview, listProxmoxSyncReviews, proxmoxReviewRevision } from "../lib/integrations/proxmox-sync-review.js";
import {
  runIntegrationSyncSchedule,
  withIntegrationSyncLock,
} from "../lib/integrations/auto-sync.js";
import {
  createIntegrationSyncSchedule,
  deleteIntegrationSyncSchedule,
  getIntegrationSyncScheduleRow,
  listIntegrationSyncSchedules,
  parseIntegrationSyncSchedule,
  updateIntegrationSyncSchedule,
} from "../lib/integrations/schedules.js";
import {
  applyIntegrationDeviceSync,
  buildIntegrationDeviceSyncPlan,
  filterImportableDevicesForConnection,
  sanitizeImportableDevices,
  sanitizeVirtualSwitches,
  sanitizeWifiInventory,
} from "../lib/integrations/device-sync.js";
import type {
  IntegrationImportableDevice,
  IntegrationVirtualSwitchSpec,
  IntegrationWifiInventory,
} from "../lib/integrations/inventory.js";
import {
  consumeIntegrationPreviewToken,
  integrationPreviewConnectionRevision,
  issueIntegrationPreviewToken,
} from "../lib/integrations/preview-tokens.js";
import {
  INTEGRATION_AUTH_KINDS,
  INTEGRATION_AUTO_SYNC_MODES,
  INTEGRATION_PROVIDER_INFO,
  INTEGRATION_PROVIDERS,
  type IntegrationAuthKind,
  type IntegrationProvider,
} from "../lib/integrations/types.js";
import type { SnmpSyncPreview } from "../lib/snmp-profiles/types.js";
import {
  asObject,
  optionalBoolean,
  optionalEnum,
  optionalString,
  optionalStringArray,
  requiredEnum,
  requiredString,
  ValidationError,
} from "../lib/validation.js";

import { listGwnWireless, storeGwnWireless } from "../lib/integrations/gwn-wireless.js";

const SECRET_KEY_REQUIRED_MESSAGE =
  "RACKPAD_SECRET_KEY must be configured before storing integration credentials.";

function saveConnection<T extends { id: string; labId: string; options?: { autoConfirmProxmoxChanges?: boolean } } | null>(
  actor: string, previouslyAutomatic: boolean, save: () => T,
) {
  return db.transaction(() => {
    const connection = save();
    const automatic = !!connection?.options?.autoConfirmProxmoxChanges;
    if (connection && previouslyAutomatic !== automatic) {
      writeAuditLogEntry({
        user: actor, action: "integration.proxmox.sync.policy", entityType: "IntegrationConnection",
        entityId: connection.id, labIds: [connection.labId],
        summary: automatic ? "Enabled automatic confirmation of verified Proxmox changes in this lab."
          : "Restored manual review of Proxmox changes.",
      });
    }
    return connection;
  })();
}

interface IntegrationDeviceSnapshot {
  importableDevices: IntegrationImportableDevice[];
  wifi: IntegrationWifiInventory | null;
  virtualSwitches: IntegrationVirtualSwitchSpec[];
  selectableProviderRecordIds: string[];
}

function guardedHealthRequest(req: FastifyRequest, row: Record<string, unknown>) {
  if (row.provider !== "gwn" && !INTEGRATION_PROVIDER_INFO[row.provider as IntegrationProvider].capabilities.health) return undefined;
  const work = beginExternalHealthWork(String(row.id));
  const fingerprint = row.provider === "gwn" ? integrationPreviewConnectionRevision : externalConfigurationRevision;
  const revision = fingerprint(row);
  const isCurrent = () => {
    const latest = getIntegrationConnectionRow(String(row.id));
    const actor = getPublicUserById(req.authUser!.id);
    return work.current() && Boolean(latest && latest.enabled && fingerprint(latest) === revision && actor && !actor.disabled && canWriteLab(actor, String(latest.labId), fetchUserLabAccess(actor.id)));
  };
  const assertCurrent = () => { if (!isCurrent()) throw new ValidationError("The connection or access changed. Retry the request.", 409, "EXTERNAL_REQUEST_OBSOLETE"); };
  return { isCurrent, assertCurrent, finish: work.finish };
}

function validateConnectionAuth(
  provider: IntegrationProvider,
  authKind: IntegrationAuthKind,
  authId: string | null | undefined,
  partial = false,
) {
  // API keys are a single secret; every other auth kind pairs the secret
  // with an identifier (username, token id, client id, or key id).
  const needsAuthId = authKind !== "api-key" && authKind !== "anonymous";
  if (!partial && needsAuthId && !authId?.trim()) {
    throw new ValidationError(
      `authId is required for ${INTEGRATION_PROVIDER_INFO[provider].label} connections.`,
    );
  }
}

export const integrationsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/providers", async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    return INTEGRATION_PROVIDERS.map((id) => INTEGRATION_PROVIDER_INFO[id]);
  });

  app.get("/gwn/wireless", async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const labId = requiredString(asObject(req.query), "labId", { maxLength: 80 });
    if (!assertLabRead(req, reply, labId)) return;
    return { snapshots: listGwnWireless(labId) };
  });

  app.get("/connections", async (req, reply) => {
    if (!requireAuth(req, reply)) return;

    const query = req.query as { labId?: string };
    const filter = resolveLabIdsForList(
      req.authUser,
      req.labAccess ?? [],
      query.labId,
    );
    if (!filter.ok) {
      return reply.status(filter.status).send({ error: filter.error });
    }

    if (query.labId) {
      if (!assertLabRead(req, reply, query.labId)) return;
      return listIntegrationConnections(query.labId);
    }

    if (filter.labIds === null) {
      return listIntegrationConnections();
    }

    const allowed = new Set(filter.labIds);
    return listIntegrationConnections().filter((entry) =>
      allowed.has(entry.labId),
    );
  });

  app.post("/connections", async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const body = asObject(req.body);
    const labId = requiredString(body, "labId", { maxLength: 80 });
    if (!assertLabWrite(req, reply, labId)) return;

    const provider = requiredEnum(body, "provider", INTEGRATION_PROVIDERS);
    const authKind =
      optionalEnum(body, "authKind", INTEGRATION_AUTH_KINDS) ??
      INTEGRATION_PROVIDER_INFO[provider].defaultAuthKind;
    const authId = optionalString(body, "authId", { maxLength: 200 }) ?? null;
    if (authKind !== "anonymous" && !canEncryptSecrets()) return reply.status(503).send({ error: SECRET_KEY_REQUIRED_MESSAGE });
    const authSecret = authKind === "anonymous" ? null : requiredString(body, "authSecret", { maxLength: 500 });
    validateConnectionAuth(provider, authKind, authId);

    const options = parseIntegrationOptions(body.options, provider);
    if (options.autoConfirmProxmoxChanges && !requireAdmin(req, reply)) return;
    const created = saveConnection(req.authUser.username, false, () => createIntegrationConnection({
      labId,
      provider,
      options,
      name: requiredString(body, "name", { maxLength: 120 }),
      baseUrl: requiredString(body, "baseUrl", { maxLength: 500 }),
      authKind,
      authId,
      authSecret,
      siteRef: optionalString(body, "siteRef", { maxLength: 120 }) ?? null,
      scopeRefs:
        optionalStringArray(body, "scopeRefs", { maxItems: 100 }) ?? undefined,
      verifyTls: optionalBoolean(body, "verifyTls") ?? true,
      enabled: optionalBoolean(body, "enabled") ?? true,
      syncVlans: optionalBoolean(body, "syncVlans") ?? true,
      syncSubnets: optionalBoolean(body, "syncSubnets") ?? true,
      syncDhcp: optionalBoolean(body, "syncDhcp") ?? true,
      syncSwitches: optionalBoolean(body, "syncSwitches") ?? true,
      syncGateways: optionalBoolean(body, "syncGateways") ?? true,
      syncAccessPoints: optionalBoolean(body, "syncAccessPoints") ?? true,
      syncHosts: optionalBoolean(body, "syncHosts") ?? true,
      syncGuests: optionalBoolean(body, "syncGuests") ?? true,
      syncWifi: optionalBoolean(body, "syncWifi") ?? true,
    }));

    return reply.status(201).send(created);
  });

  // One call behind the "Test & discover" button: proves the credentials
  // and returns the selectable scopes (sites, nodes, environments). Works
  // with inline credentials before a connection exists, or with a stored
  // connection id (optionally overriding the secret being retyped).
  app.post("/discover-scopes", async (req, reply) => {
    if (!requireAuth(req, reply)) return;

    const body = asObject(req.body);
    const connectionId = optionalString(body, "connectionId", {
      maxLength: 80,
    });

    let secrets: IntegrationConnectionSecrets;
    if (connectionId) {
      const existing = getIntegrationConnectionRow(connectionId);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;
      const current = parseIntegrationConnectionPublic(existing);
      const verifyTls = optionalBoolean(body, "verifyTls");
      const next = {
        baseUrl: body.baseUrl === undefined
          ? current.baseUrl
          : normalizeIntegrationBaseUrl(requiredString(body, "baseUrl", { maxLength: 500 }), current.provider),
        verifyTls: verifyTls === undefined ? current.verifyTls : verifyTls ?? true,
        options: body.options === undefined
          ? current.options
          : parseIntegrationOptions(body.options, current.provider),
      };
      const inlineSecret = optionalString(body, "authSecret", {
        maxLength: 500,
      });
      if (current.hasSecret && !inlineSecret) {
        assertSavedSecretCanBeReused(current.provider, current, next);
      }
      secrets = { ...parseIntegrationConnectionSecrets(existing, inlineSecret ?? undefined), ...next };
      const inlineAuthId = optionalString(body, "authId", { maxLength: 200 });
      if (current.provider === "gwn" && current.hasSecret && !inlineSecret &&
          inlineAuthId !== undefined && inlineAuthId !== current.authId)
        throw new ValidationError("Enter the GWN secret again to change the app ID.");
      if (inlineAuthId !== undefined) {
        secrets = { ...secrets, authId: inlineAuthId };
      }
    } else {
      const labId = requiredString(body, "labId", { maxLength: 80 });
      if (!assertLabWrite(req, reply, labId)) return;
      const provider = requiredEnum(body, "provider", INTEGRATION_PROVIDERS);
      const authKind =
        optionalEnum(body, "authKind", INTEGRATION_AUTH_KINDS) ??
        INTEGRATION_PROVIDER_INFO[provider].defaultAuthKind;
      secrets = {
        options:parseIntegrationOptions(body.options,provider),
        id: "discover",
        labId,
        provider,
        name: "discover",
        baseUrl: normalizeIntegrationBaseUrl(
          requiredString(body, "baseUrl", { maxLength: 500 }),provider,
        ),
        authKind,
        authId: optionalString(body, "authId", { maxLength: 200 }) ?? null,
        authSecret: authKind === "anonymous" ? null : requiredString(body, "authSecret", { maxLength: 500 }),
        siteRef: null,
        scopeRefs: [],
        verifyTls: optionalBoolean(body, "verifyTls") ?? true,
        enabled: true,
        syncVlans: true,
        syncSubnets: true,
        syncDhcp: true,
        syncSwitches: true,
        syncGateways: true,
        syncAccessPoints: true,
        syncHosts: true,
        syncGuests: true,
        syncWifi: true,
        autoSyncEnabled: false,
        autoSyncMode: "merge",
        autoSyncCron: null,
        autoSyncLabIds: [],
        autoSyncFailureCount: 0,
        autoSyncPausedUntil: null,
      };
    }

    const client = getIntegrationClient(secrets.provider);
    if (!client) {
      return reply.status(501).send({
        error: `The ${INTEGRATION_PROVIDER_INFO[secrets.provider].label} client is not available in this build.`,
      });
    }
    if (secrets.authKind !== "anonymous" && !secrets.authSecret) {
      return reply.status(400).send({
        error:
          "This connection has no stored secret. Enter the credential again first.",
      });
    }

    const generation = externalHealthWorkGeneration();
    const work = connectionId ? guardedHealthRequest(req, getIntegrationConnectionRow(connectionId)!) : undefined;
    const current = () => {
      const actor = getPublicUserById(req.authUser!.id);
      return generation === externalHealthWorkGeneration() && (!work || work.isCurrent()) && Boolean(actor && !actor.disabled && canWriteLab(actor,secrets.labId,fetchUserLabAccess(actor.id)));
    };
    const assertCurrent = () => { if (!current()) throw new ValidationError("The connection or access changed. Retry the request.",409,"EXTERNAL_REQUEST_OBSOLETE"); };
    try {
      // An upstream network may have disappeared since the last save.
      // Discovery can list replacements. Inventory and schedules must
      // continue to require every network in the saved selection.
      const probe = secrets.provider === "gwn" ? { ...secrets, siteRef: null, scopeRefs: [] } : secrets;
      const result = await client.test(probe, {isCurrent:current});
      assertCurrent();
      const scopes = client.listScopes ? await client.listScopes(secrets) : [];
      assertCurrent();
      return {
        result,
        scopeKind: INTEGRATION_PROVIDER_INFO[secrets.provider].scopeKind,
        scopes,
      };
    } catch (error) {
      assertCurrent();
      const message =
        error instanceof Error ? error.message : "Connection test failed.";
      return reply.status(502).send({ error: message });
    } finally { work?.finish(); }
  });

  app.patch<{ Params: { id: string } }>(
    "/connections/:id",
    async (req, reply) => {
      if (!requireAuth(req, reply)) return;

      const existing = getIntegrationConnectionRow(req.params.id);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;

      const body = asObject(req.body);
      const authSecret = optionalString(body, "authSecret", { maxLength: 500 });
      if (authSecret != null && !canEncryptSecrets()) {
        return reply.status(503).send({ error: SECRET_KEY_REQUIRED_MESSAGE });
      }

      const provider = String(existing.provider) as IntegrationProvider;
      const authKind = optionalEnum(body, "authKind", INTEGRATION_AUTH_KINDS);
      validateConnectionAuth(
        provider,
        authKind ?? (String(existing.authKind) as IntegrationAuthKind),
        optionalString(body, "authId", { maxLength: 200 }) ??
          (existing.authId as string | null),
        true,
      );

      const options = body.options === undefined ? undefined : parseIntegrationOptions(body.options, provider);
      const automatic = !!parseIntegrationOptions(existing.options, provider).autoConfirmProxmoxChanges;
      // Changing endpoints or scope can alter which devices an enabled policy
      // updates. Only administrators may edit these connections.
      if ((automatic || options?.autoConfirmProxmoxChanges) && !requireAdmin(req, reply)) return;
      const updated = saveConnection(req.authUser.username, automatic, () => updateIntegrationConnection(req.params.id, {
        // Legacy forms submit an empty options object on an unrelated edit.
        options: provider === "proxmox" && options?.autoConfirmProxmoxChanges === undefined ? undefined : options,
        name: optionalString(body, "name", { maxLength: 120 }) ?? undefined,
        baseUrl:
          optionalString(body, "baseUrl", { maxLength: 500 }) ?? undefined,
        authKind: authKind ?? undefined,
        authId:
          "authId" in body
            ? optionalString(body, "authId", { maxLength: 200 })
            : undefined,
        authSecret: authSecret !== undefined ? authSecret : undefined,
        siteRef:
          "siteRef" in body
            ? optionalString(body, "siteRef", { maxLength: 120 })
            : undefined,
        scopeRefs:
          optionalStringArray(body, "scopeRefs", { maxItems: 100 }) ??
          undefined,
        verifyTls: optionalBoolean(body, "verifyTls") ?? undefined,
        enabled: optionalBoolean(body, "enabled") ?? undefined,
        syncVlans: optionalBoolean(body, "syncVlans") ?? undefined,
        syncSubnets: optionalBoolean(body, "syncSubnets") ?? undefined,
        syncDhcp: optionalBoolean(body, "syncDhcp") ?? undefined,
        syncSwitches: optionalBoolean(body, "syncSwitches") ?? undefined,
        syncGateways: optionalBoolean(body, "syncGateways") ?? undefined,
        syncAccessPoints:
          optionalBoolean(body, "syncAccessPoints") ?? undefined,
        syncHosts: optionalBoolean(body, "syncHosts") ?? undefined,
        syncGuests: optionalBoolean(body, "syncGuests") ?? undefined,
        syncWifi: optionalBoolean(body, "syncWifi") ?? undefined,
        clearSecret: optionalBoolean(body, "clearSecret") ?? false,
      }));

      return updated;
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/connections/:id",
    (req, reply) => withAuditedDeletion(req, reply, { entityType: "IntegrationConnection", entityId: req.params.id, action: "integration.connection.delete" }, () => {
      if (!requireAuth(req, reply)) return;

      const existing = getIntegrationConnectionRow(req.params.id);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;

      deleteIntegrationConnection(req.params.id);
      return true as const;
    }),
  );

  app.post<{ Params: { id: string } }>(
    "/connections/:id/test",
    async (req, reply) => {
      if (!requireAuth(req, reply)) return;

      const existing = getIntegrationConnectionRow(req.params.id);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;

      const provider = String(existing.provider) as IntegrationProvider;
      const client = getIntegrationClient(provider);
      if (!client) {
        return reply.status(501).send({
          error: `The ${INTEGRATION_PROVIDER_INFO[provider].label} client is not available in this build.`,
        });
      }

      const connection = loadIntegrationConnectionSecrets(req.params.id);
      if (connection.authKind !== "anonymous" && !connection.authSecret) {
        return reply.status(400).send({
          error:
            "This connection has no stored secret. Enter the credential again before testing.",
        });
      }

      const work = guardedHealthRequest(req, existing);
      try {
        const result = await client.test(connection, work);
        work?.assertCurrent();
        const updated = recordIntegrationConnectionStatus(req.params.id, {
          status: "ok",
          error: null,
          summary: {
            product: result.product,
            version: result.version,
            ...result.summary,
          },
        });
        return { connection: updated, result };
      } catch (error) {
        work?.assertCurrent();
        const message =
          error instanceof Error ? error.message : "Connection test failed.";
        const updated = recordIntegrationConnectionStatus(req.params.id, {
          status: "error",
          error: message,
        });
        return reply.status(502).send({ error: message, connection: updated });
      } finally { work?.finish(); }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/connections/:id/inventory",
    async (req, reply) => {
      if (!requireAuth(req, reply)) return;

      const existing = getIntegrationConnectionRow(req.params.id);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;
      if (!existing.enabled) {
        return reply.status(409).send({
          error:
            "This connection is disabled. Enable it before pulling inventory.",
        });
      }

      const provider = String(existing.provider) as IntegrationProvider;
      const client = getIntegrationClient(provider);
      if (!client) {
        return reply.status(501).send({
          error: `The ${INTEGRATION_PROVIDER_INFO[provider].label} client is not available in this build.`,
        });
      }

      const body = req.body == null ? {} : asObject(req.body);
      if (body.mode === "mirror" || body.policy === "mirror") {
        return reply.status(400).send({
          error:
            "Mirror mode is disabled until controller-owned records have durable provenance.",
        });
      }
      const mode =
        optionalEnum(body, "mode", INTEGRATION_AUTO_SYNC_MODES) ?? "merge";
      const policy = mode === "merge" ? "merge" : "mirror";

      const connection = loadIntegrationConnectionSecrets(req.params.id);
      if (connection.authKind !== "anonymous" && !connection.authSecret) {
        return reply.status(400).send({
          error:
            "This connection has no stored secret. Enter the credential again before pulling inventory.",
        });
      }

      const work = guardedHealthRequest(req, existing);
      try {
        const observedAt = new Date().toISOString();
        const inventory = await client.fetchInventory(connection, work);
        work?.assertCurrent();
        const preview = buildIntegrationNetworkPreview({
          connection,
          collection: inventory.collection,
          policy,
        });
        const previousSummary =
          parseIntegrationConnectionPublic(existing).lastSummary ?? {};
        const updated = recordIntegrationConnectionStatus(req.params.id, {
          status: "ok",
          error: null,
          summary: {
            ...previousSummary,
            devices: inventory.devices.length,
            vlans: inventory.collection.vlans.length,
            subnets: inventory.collection.subnets.length,
            dhcpScopes: inventory.collection.dhcpScopes.length,
          },
        });
        const sanitizationWarnings: string[] = [];
        const importableDevices = filterImportableDevicesForConnection(
          connection,
          sanitizeImportableDevices(
            inventory.importableDevices ?? [],
            sanitizationWarnings,
            INTEGRATION_PROVIDER_INFO[connection.provider].capabilities.health,
          ),
        );
        const wifi = connection.syncWifi
          ? sanitizeWifiInventory(
              inventory.wifi ?? null,
              sanitizationWarnings,
            )
          : null;
        const virtualSwitches = sanitizeVirtualSwitches(
          inventory.virtualSwitches ?? [],
        );
        const deviceSync = buildIntegrationDeviceSyncPlan({
          connectionId: INTEGRATION_PROVIDER_INFO[connection.provider].capabilities.health ? connection.id : undefined,
          labId: connection.labId,
          importableDevices,
          wifi,
          virtualSwitches,
        });
        const tokenScope = {
          actorId: req.authUser!.id,
          connectionId: req.params.id,
          labId: String(existing.labId),
          connectionRevision: integrationPreviewConnectionRevision(existing),
        };
        const networkToken = issueIntegrationPreviewToken(
          "network-preview",
          tokenScope,
          preview,
        );
        const deviceToken = issueIntegrationPreviewToken<IntegrationDeviceSnapshot>(
          "device-snapshot",
          tokenScope,
          {
            importableDevices,
            wifi,
            virtualSwitches,
            selectableProviderRecordIds: [
              ...deviceSync.devices,
              ...deviceSync.virtualSwitches,
              ...deviceSync.ssids,
            ]
              .filter((entry) => entry.action === "create")
              .map((entry) => entry.providerRecordId),
          },
        );
        if (provider === "gwn" && connection.syncWifi && inventory.gwnWireless) {
          storeGwnWireless(connection.id, observedAt, inventory.gwnWireless);
        }
        return {
          connection: updated,
          preview,
          mode,
          networkPreviewToken: networkToken.token,
          networkPreviewExpiresAt: networkToken.expiresAt,
          deviceSnapshotToken: deviceToken.token,
          deviceSnapshotExpiresAt: deviceToken.expiresAt,
          devices: inventory.devices,
          deviceSync,
          importableDevices,
          virtualSwitches,
          wifi,
          warnings: [...inventory.warnings, ...sanitizationWarnings],
        };
      } catch (error) {
        work?.assertCurrent();
        const message =
          error instanceof Error ? error.message : "Inventory pull failed.";
        const updated = recordIntegrationConnectionStatus(req.params.id, {
          status: "error",
          error: message,
        });
        return reply.status(502).send({ error: message, connection: updated });
      } finally { work?.finish(); }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/connections/:id/apply",
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;

      const existing = getIntegrationConnectionRow(req.params.id);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;
      if (!existing.enabled) {
        return reply.status(409).send({
          error: "This connection is disabled. Enable it before applying a preview.",
        });
      }

      const body = asObject(req.body);
      const token = requiredString(body, "previewToken", { maxLength: 200 });
      return withIntegrationSyncLock(req.params.id, () => {
        const preview = consumeIntegrationPreviewToken<SnmpSyncPreview>(
          token,
          "network-preview",
          {
            actorId: req.authUser!.id,
            connectionId: req.params.id,
            labId: String(existing.labId),
            connectionRevision: integrationPreviewConnectionRevision(existing),
          },
        );
        return applyIntegrationNetworkPreview({
          preview,
          allowDeletes: false,
          actor: req.authUser!.username,
        });
      });
    },
  );

  function scheduleConnection(
    scheduleRow: Record<string, unknown> | undefined,
  ) {
    if (!scheduleRow) return null;
    return getIntegrationConnectionRow(String(scheduleRow.connectionId));
  }

  function validateScheduleInput(
    reply: FastifyReply,
    cron: string | null | undefined,
    labIds: string[] | null | undefined,
  ) {
    if (cron != null && !isValidCronExpression(cron)) {
      reply.status(400).send({
        error:
          "cron is not a valid five-field cron expression (minute hour day-of-month month day-of-week).",
      });
      return false;
    }
    if (labIds) {
      for (const labId of labIds) {
        const lab = db.prepare("SELECT id FROM labs WHERE id = ?").get(labId);
        if (!lab) {
          reply
            .status(422)
            .send({ error: `Target lab ${labId} does not exist.` });
          return false;
        }
      }
    }
    return true;
  }

  app.get("/schedules", async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    const query = req.query as { connectionId?: string };
    if (query.connectionId) {
      const connection = getIntegrationConnectionRow(query.connectionId);
      if (!connection) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabRead(req, reply, String(connection.labId))) return;
      return listIntegrationSyncSchedules(query.connectionId);
    }
    // Filter to connections the caller can read.
    const readable = new Set(
      listIntegrationConnections()
        .filter((connection) =>
          req.authUser?.role === "admin"
            ? true
            : (req.labAccess ?? []).some(
                (entry) => entry.labId === connection.labId,
              ),
        )
        .map((connection) => connection.id),
    );
    return listIntegrationSyncSchedules().filter((schedule) =>
      readable.has(schedule.connectionId),
    );
  });

  // Multiple schedules per connection can use different cadences, safe modes,
  // and target labs.
  app.post("/schedules", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = asObject(req.body);
    const connectionId = requiredString(body, "connectionId", {
      maxLength: 80,
    });
    const connection = getIntegrationConnectionRow(connectionId);
    if (!connection) {
      return reply
        .status(404)
        .send({ error: "Integration connection not found." });
    }
    if (!assertLabWrite(req, reply, String(connection.labId))) return;

    if (INTEGRATION_PROVIDER_INFO[String(connection.provider) as IntegrationProvider].capabilities.health) throw new ValidationError("External health providers require explicit inventory adoption; automatic sync is unavailable.");
    const cron = requiredString(body, "cron", { maxLength: 120 });
    const labIds = optionalStringArray(body, "labIds", { maxItems: 50 }) ?? [];
    if (!validateScheduleInput(reply, cron, labIds)) return;

    const created = createIntegrationSyncSchedule({
      connectionId,
      name: requiredString(body, "name", { maxLength: 120 }),
      enabled: optionalBoolean(body, "enabled") ?? true,
      mode: optionalEnum(body, "mode", INTEGRATION_AUTO_SYNC_MODES) ?? "merge",
      cron,
      labIds,
    });
    return reply.status(201).send(created);
  });

  app.patch<{ Params: { id: string } }>(
    "/schedules/:id",
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const existing = getIntegrationSyncScheduleRow(req.params.id);
      const connection = scheduleConnection(existing);
      if (!existing || !connection) {
        return reply.status(404).send({ error: "Sync schedule not found." });
      }
      if (!assertLabWrite(req, reply, String(connection.labId))) return;

      const body = asObject(req.body);
      const cron = optionalString(body, "cron", { maxLength: 120 });
      const labIds = optionalStringArray(body, "labIds", { maxItems: 50 });
      if (!validateScheduleInput(reply, cron, labIds ?? undefined)) return;

      return updateIntegrationSyncSchedule(req.params.id, {
        name: optionalString(body, "name", { maxLength: 120 }) ?? undefined,
        enabled: optionalBoolean(body, "enabled") ?? undefined,
        mode:
          optionalEnum(body, "mode", INTEGRATION_AUTO_SYNC_MODES) ?? undefined,
        cron: cron ?? undefined,
        labIds: labIds ?? undefined,
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/schedules/:id",
    (req, reply) => withAuditedDeletion(req, reply, { entityType: "IntegrationSyncSchedule", entityId: req.params.id, action: "integration.schedule.delete" }, () => {
      if (!requireAdmin(req, reply)) return;
      const existing = getIntegrationSyncScheduleRow(req.params.id);
      const connection = scheduleConnection(existing);
      if (!existing || !connection) {
        return reply.status(404).send({ error: "Sync schedule not found." });
      }
      if (!assertLabWrite(req, reply, String(connection.labId))) return;
      deleteIntegrationSyncSchedule(req.params.id);
      return true as const;
    }),
  );

  app.post<{ Params: { id: string } }>(
    "/schedules/:id/run",
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const existing = getIntegrationSyncScheduleRow(req.params.id);
      const connection = scheduleConnection(existing);
      if (!existing || !connection) {
        return reply.status(404).send({ error: "Sync schedule not found." });
      }
      if (!assertLabWrite(req, reply, String(connection.labId))) return;
      if (!connection.enabled) {
        return reply.status(409).send({
          error:
            "This connection is disabled. Enable it before running auto-sync.",
        });
      }
      const result = await runIntegrationSyncSchedule(req.params.id, req.authUser!.username);
      const schedule = getIntegrationSyncScheduleRow(req.params.id);
      return {
        result,
        schedule: schedule ? parseIntegrationSyncSchedule(schedule) : null,
      };
    },
  );

  app.get<{ Params: { id: string } }>("/connections/:id/proxmox-sync-reviews", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const connection = getIntegrationConnectionRow(req.params.id);
    if (connection?.provider !== "proxmox") throw new ValidationError("Proxmox connection not found.", 404);
    return listProxmoxSyncReviews(req.params.id, proxmoxReviewRevision(connection));
  });

  app.post<{ Params: { id: string; deviceId: string } }>("/connections/:id/proxmox-sync-reviews/:deviceId", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = asObject(req.body);
    const decision = optionalEnum(body, "decision", ["apply", "dismiss"] as const);
    if (!decision) throw new ValidationError("A Proxmox review decision is required.");
    const token = requiredString(body, "token", { maxLength: 64 });
    return withIntegrationSyncLock(req.params.id, () => {
      const connection = getIntegrationConnectionRow(req.params.id);
      if (connection?.provider !== "proxmox") throw new ValidationError("Proxmox connection not found.", 404);
      if (!connection.enabled) throw new ValidationError("Enable the Proxmox connection before reviewing changes.", 409);
      decideProxmoxSyncReview({
        connectionId: req.params.id, revision: proxmoxReviewRevision(connection),
        deviceId: req.params.deviceId, decision, token, actor: req.authUser!.username,
      });
      return reply.status(204).send();
    });
  });

  // Imports the previewed controller devices (with their ports) and WiFi
  // inventory as real records. Merge-only: existing devices and SSIDs are
  // matched and never modified.
  app.post<{ Params: { id: string } }>(
    "/connections/:id/apply-devices",
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;

      const existing = getIntegrationConnectionRow(req.params.id);
      if (!existing) {
        return reply
          .status(404)
          .send({ error: "Integration connection not found." });
      }
      if (!assertLabWrite(req, reply, String(existing.labId))) return;
      if (!existing.enabled) {
        return reply.status(409).send({
          error: "This connection is disabled. Enable it before importing inventory.",
        });
      }

      const body = asObject(req.body);
      const token = requiredString(body, "snapshotToken", { maxLength: 200 });
      const selectedIds = optionalStringArray(
        body,
        "selectedProviderRecordIds",
        { maxItems: 1000 },
      );
      if (selectedIds === undefined) {
        throw new ValidationError("Selected Provider Record IDs is required.");
      }
      return withIntegrationSyncLock(req.params.id, () => {
        const snapshot =
          consumeIntegrationPreviewToken<IntegrationDeviceSnapshot>(
            token,
            "device-snapshot",
            {
              actorId: req.authUser!.id,
              connectionId: req.params.id,
              labId: String(existing.labId),
              connectionRevision:
                integrationPreviewConnectionRevision(existing),
            },
          );
        const selected = new Set(selectedIds ?? []);
        const available = new Set(snapshot.selectableProviderRecordIds);
        for (const selectedId of selected) {
          if (!available.has(selectedId)) {
            throw new ValidationError(
              "A selected provider record is not available for creation in this inventory snapshot.",
            );
          }
        }
        const importableDevices = snapshot.importableDevices.filter(
          (device) =>
            Boolean(
              device.providerRecordId && selected.has(device.providerRecordId),
            ),
        );
        const virtualSwitches = snapshot.virtualSwitches.filter(
          (virtualSwitch) =>
            Boolean(
              virtualSwitch.providerRecordId &&
                selected.has(virtualSwitch.providerRecordId),
            ),
        );
        const selectedSsids =
          snapshot.wifi?.ssids.filter((ssid) =>
            Boolean(ssid.providerRecordId && selected.has(ssid.providerRecordId)),
          ) ?? [];
        const wifi =
          snapshot.wifi &&
          (selectedSsids.length > 0 ||
            importableDevices.some((device) => device.deviceType === "ap"))
            ? { ...snapshot.wifi, ssids: selectedSsids }
            : null;
        if (
          importableDevices.length === 0 &&
          !wifi &&
          virtualSwitches.length === 0
        ) {
          throw new ValidationError("There is nothing to import.");
        }

        const provider = String(existing.provider) as IntegrationProvider;
        return applyIntegrationDeviceSync({
          bindingConnectionId: INTEGRATION_PROVIDER_INFO[provider].capabilities.health ? req.params.id : undefined,
          labId: String(existing.labId),
          importableDevices: snapshot.importableDevices,
          wifi,
          virtualSwitches: snapshot.virtualSwitches,
          selectedProviderRecordIds: selected,
          vendor: INTEGRATION_PROVIDER_INFO[provider].vendor,
          actor: req.authUser!.username,
        });
      });
    },
  );
};
