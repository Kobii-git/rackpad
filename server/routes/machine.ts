import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { db } from "../db.js";
import { writeAuditLogEntry } from "../lib/audit-log.js";
import { getAuthToken, lookupSession, requireAdmin } from "../lib/auth.js";
import { issueMachineToken, machineFailure, requireMachine, revokeMachineToken } from "../lib/machine-access.js";
import { machineInventory, applyMachineProposal, listMachineProposals, proposeMachineInventory } from "../lib/machine-inventory.js";
import { machineOpenApi } from "../lib/machine-openapi.js";
import { ingestObservation, listMachineObservations } from "../lib/machine-observations.js";
import { createWebhook, EVENT_FIELDS, rotateWebhook, validateDestination } from "../lib/machine-webhooks.js";
import { asObject, optionalInteger, optionalString, ValidationError } from "../lib/validation.js";

function paging(req: FastifyRequest) {
  const query = asObject(req.query);
  return { query, limit: optionalInteger(query,"limit",{ min: 1, max: 100 }) ?? 100,
    before: optionalInteger(query,"before",{ min: 1, max: Number.MAX_SAFE_INTEGER }) ?? null };
}

export const machineRoutes: FastifyPluginAsync = async app => {
  app.get("/openapi.json", async req => {
    requireMachine(req);
    return machineOpenApi;
  });
  app.get("/me", async req => requireMachine(req));
  app.get("/labs/:labId/inventory", async req => {
    const actor = requireMachine(req);
    const { query, limit } = paging(req);
    return machineInventory(actor.labId, optionalString(query,"resource") ?? "devices",
      optionalString(query,"after",{ maxLength: 100 }) ?? "", limit);
  });
  app.get("/labs/:labId/events", async req => {
    const actor = requireMachine(req);
    const { limit, before } = paging(req);
    const rows = db.prepare(`SELECT ${EVENT_FIELDS} FROM availabilityEvents
      WHERE labId=? AND (? IS NULL OR sequence<?) ORDER BY sequence DESC LIMIT ?`)
      .all(actor.labId, before, before, limit + 1) as { sequence: number }[];
    return { items: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].sequence : null };
  });
  app.get("/labs/:labId/observations", async req => {
    const actor = requireMachine(req);
    const { query, limit, before } = paging(req);
    const conflicts = optionalString(query,"conflicts") ?? "false";
    if (!["true","false"].includes(conflicts)) throw new ValidationError("Invalid conflict filter.");
    return listMachineObservations(actor.labId, before, limit, conflicts === "true");
  });
  app.post("/labs/:labId/observations", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    const result = ingestObservation(requireMachine(req), req.headers["idempotency-key"], req.body);
    if (result.conflictWith) return reply.status(409).send({ ...machineFailure(409), ...result });
    return reply.status(result.replay ? 200 : 201).send(result);
  });
  app.get("/labs/:labId/proposals", async req => listMachineProposals(requireMachine(req).labId));
  app.post("/labs/:labId/proposals", { bodyLimit: 128 * 1024 }, async (req, reply) =>
    reply.status(201).send(proposeMachineInventory(requireMachine(req), req.body)));
  app.post<{ Params: { id: string } }>("/labs/:labId/proposals/:id/apply", { bodyLimit: 1024 }, async req => {
    const actor = requireMachine(req);
    return applyMachineProposal(actor.labId, req.params.id, "service:" + actor.id);
  });
};

type Scope = { Params: { labId: string } };
type Item = { Params: { labId: string; id: string } };

function adminChange<T>(req: FastifyRequest<Scope>, action: string, execute: () => T) {
  const { labId } = req.params;
  return db.transaction(() => {
    const user = lookupSession(getAuthToken(req) ?? "");
    if (user?.role !== "admin" || user.id !== req.authUser?.id) throw new ValidationError("Administrator required.", 403);
    if (!db.prepare("SELECT id FROM labs WHERE id=?").get(labId)) throw new ValidationError("Lab not found.", 404);
    const result = execute();
    writeAuditLogEntry({ user: user.username, action: "machine." + action, entityType: "MachineAccess",
      entityId: (result as { id?: string })?.id ?? labId, labIds: [labId], summary: "Machine API · " + action });
    return result;
  }).immediate();
}

export const machineAdminRoutes: FastifyPluginAsync = async app => {
  app.addHook("preHandler", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    // Never issue a new bearer credential or signing secret over plaintext.
    if (req.method === "POST" && !req.routeOptions.url?.endsWith("/apply") && req.protocol !== "https")
      return reply.status(426).send(machineFailure(426));
  });
  app.get<Scope>("/:labId", async req => {
    const { labId } = req.params;
    if (!db.prepare("SELECT id FROM labs WHERE id=?").get(labId)) throw new ValidationError("Lab not found.", 404);
    const tokens = db.prepare(`SELECT id,source,capabilities,createdAt,expiresAt,rotatedAt,revokedAt,lastUsedAt
      FROM machineTokens WHERE labId=? ORDER BY revokedAt IS NULL DESC,createdAt DESC LIMIT 100`)
      .all(labId) as { capabilities: string }[];
    return {
      tokens: tokens.map(token => ({ ...token, capabilities: JSON.parse(token.capabilities) })),
      webhooks: db.prepare(`SELECT id,name,createdAt,revision FROM machineWebhooks WHERE labId=? ORDER BY createdAt DESC`).all(labId),
      deliveries: db.prepare(`SELECT d.*,w.name,e.kind FROM machineDeliveries d
        JOIN machineWebhooks w ON d.webhookId=w.id JOIN availabilityEvents e ON e.id=d.eventId AND e.labId=w.labId
        WHERE w.labId=? ORDER BY e.sequence DESC LIMIT 100`).all(labId),
      observations: listMachineObservations(labId, null, 20).items,
      conflicts: listMachineObservations(labId, null, 20, true).items,
      proposals: listMachineProposals(labId),
    };
  });
  app.post<Scope>("/:labId/tokens", { bodyLimit: 4096 }, async req =>
    adminChange(req, "token.create", () => issueMachineToken(req.params.labId, req.body)));
  app.post<Item>("/:labId/tokens/:id/rotate", { bodyLimit: 4096 }, async req =>
    adminChange(req, "token.rotate", () => issueMachineToken(req.params.labId, req.body, req.params.id)));
  app.delete<Item>("/:labId/tokens/:id", async req => adminChange(req, "token.revoke", () => {
    revokeMachineToken(req.params.labId, req.params.id);
    return { id: req.params.id };
  }));
  app.post<Scope>("/:labId/webhooks", { bodyLimit: 4096 }, async req => {
    const destination = await validateDestination(req.body);
    return adminChange(req, "webhook.create", () => createWebhook(req.params.labId, destination));
  });
  app.post<Item>("/:labId/webhooks/:id/rotate", async req =>
    adminChange(req, "webhook.rotate", () => rotateWebhook(req.params.labId, req.params.id)));
  app.delete<Item>("/:labId/webhooks/:id", async req => adminChange(req, "webhook.delete", () => {
    if (!db.prepare("DELETE FROM machineWebhooks WHERE labId=? AND id=?").run(req.params.labId, req.params.id).changes)
      throw new ValidationError("Webhook not found.", 404);
    return { id: req.params.id };
  }));
  app.post<Item>("/:labId/proposals/:id/apply", async req =>
    applyMachineProposal(req.params.labId, req.params.id, req.authUser!.username));
};
