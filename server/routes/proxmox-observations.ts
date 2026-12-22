import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { db } from "../db.js";
import { getAuthToken, lookupSession } from "../lib/auth.js";
import { writeAuditLogEntry } from "../lib/audit-log.js";
import { createId } from "../lib/ids.js";
import { assertLabReadFromRow, assertLabWriteFromRow, fetchUserLabAccess } from "../lib/lab-access.js";
import { getIntegrationConnectionRow, loadIntegrationConnectionSecrets } from "../lib/integrations/connections.js";
import { integrationPreviewConnectionRevision } from "../lib/integrations/preview-tokens.js";
import {
  parseProxmoxGuestIdentity,
  prepareProxmoxObservationInsert,
  PROXMOX_VMID,
  type ProxmoxGuestIdentity,
  type ProxmoxObservation,
  type ProxmoxReviewReason,
} from "../lib/integrations/proxmox-observation-model.js";
import { collectProxmoxGuestObservation } from "../lib/integrations/providers/proxmox.js";
import { asObject, requiredInteger, requiredString, ValidationError } from "../lib/validation.js";

interface ConnectionParams {
  id: string;
}

interface ObservationParams extends ConnectionParams {
  observationId: string;
}

const REVIEW_MESSAGES: Record<ProxmoxReviewReason, string> = {
  "source-changed": "The Proxmox source changed.",
  "guest-changed": "The Proxmox guest identity changed or is ambiguous.",
  "guest-missing": "The guest is missing from the Proxmox inventory.",
  incomplete: "Proxmox did not return a complete observation for this guest.",
  unavailable: "Proxmox inventory is unavailable.",
};

function connectionFor(req: FastifyRequest, reply: FastifyReply, id: string, write: boolean) {
  const row = getIntegrationConnectionRow(id);
  const assertAccess = write ? assertLabWriteFromRow : assertLabReadFromRow;
  if (!row) {
    void reply.status(404).send({ error: "Integration connection not found." });
    return;
  }
  if (!assertAccess(req, reply, row)) return;
  if (row.provider !== "proxmox") {
    throw new ValidationError("This connection does not support Proxmox observations.", 422);
  }
  return row;
}

function getObservation(params: ObservationParams) {
  const row = db.prepare("SELECT * FROM proxmoxObservations WHERE id = ? AND connectionId = ?")
    .get(params.observationId, params.id) as ProxmoxObservation | undefined;
  if (!row) throw new ValidationError("Proxmox observation not found.", 404);
  return row;
}

function assertLocalVm(deviceId: string, labId: string) {
  if (!db.prepare("SELECT id FROM devices WHERE id = ? AND labId = ? AND deviceType = 'vm'").get(deviceId, labId)) {
    throw new ValidationError("Select a virtual machine in this connection's lab.", 422);
  }
}

function audit(req: FastifyRequest, observation: ProxmoxObservation, action: "link" | "unlink") {
  writeAuditLogEntry({
    user: req.authUser!.username,
    action: `integration.proxmox-observation.${action}`,
    entityType: "IntegrationConnection",
    entityId: observation.connectionId,
    summary: `${action === "link" ? "Linked" : "Unlinked"} Proxmox VMID ${observation.vmid} ${action === "link" ? "to" : "from"} device ${observation.deviceId}.`,
    labIds: [observation.labId],
  });
}

export const proxmoxObservationRoutes: FastifyPluginAsync = async (app) => {
  const collecting = new Set<string>();

  async function collect(
    req: FastifyRequest,
    reply: FastifyReply,
    row: Record<string, unknown>,
    vmid: number,
    expected?: ProxmoxGuestIdentity,
  ) {
    const id = String(row.id);
    if (!row.enabled) throw new ValidationError("Enable the Proxmox connection before collecting.", 409);
    if (collecting.has(id)) {
      throw new ValidationError("A Proxmox collection is already in progress.", 409);
    }
    const revision = integrationPreviewConnectionRevision(row);
    const connection = loadIntegrationConnectionSecrets(id);
    if (!connection?.authSecret) {
      throw new ValidationError("The Proxmox connection needs a saved API token.", 409);
    }

    collecting.add(id);
    try {
      const result = await collectProxmoxGuestObservation(connection, vmid, expected);
      const token = getAuthToken(req);
      const session = token && lookupSession(token);
      if (!session) {
        void reply.status(401).send({ error: "Authentication required." });
        return;
      }
      req.authUser = session;
      req.labAccess = fetchUserLabAccess(session.id);
      const current = connectionFor(req, reply, id, true);
      if (!current) return;
      if (integrationPreviewConnectionRevision(current) !== revision) {
        throw new ValidationError("The Proxmox connection changed during collection. Try again.", 409);
      }
      return result;
    } finally {
      collecting.delete(id);
    }
  }

  app.get<{ Params: ConnectionParams }>("/:id/proxmox-observations", (req, reply) => {
    if (!connectionFor(req, reply, req.params.id, false)) return;
    return db.prepare("SELECT * FROM proxmoxObservations WHERE connectionId = ? ORDER BY vmid, id")
      .all(req.params.id);
  });

  app.post<{ Params: ConnectionParams }>("/:id/proxmox-observations/preview", async (req, reply) => {
    const connection = connectionFor(req, reply, req.params.id, true);
    if (!connection) return;
    const vmid = requiredInteger(asObject(req.body), "vmid", PROXMOX_VMID);
    const result = await collect(req, reply, connection, vmid);
    if (!result) return;
    if (!result.ok) throw new ValidationError(REVIEW_MESSAGES[result.reason], 409);
    return result.guest;
  });

  app.post<{ Params: ConnectionParams }>("/:id/proxmox-observations", async (req, reply) => {
    const connection = connectionFor(req, reply, req.params.id, true);
    if (!connection) return;
    const body = asObject(req.body);
    const expected = parseProxmoxGuestIdentity(body);
    const deviceId = requiredString(body, "deviceId", { maxLength: 80 });
    const labId = String(connection.labId);
    assertLocalVm(deviceId, labId);
    const result = await collect(req, reply, connection, expected.vmid, expected);
    if (!result) return;
    if (!result.ok) throw new ValidationError(REVIEW_MESSAGES[result.reason], 409);

    const linked = db.transaction(() => {
      assertLocalVm(deviceId, labId);
      const existing = db.prepare("SELECT * FROM proxmoxObservations WHERE deviceId = ?")
        .get(deviceId) as ProxmoxObservation | undefined;
      if (existing && existing.connectionId === req.params.id &&
          existing.sourceId === expected.sourceId && existing.guestUid === expected.guestUid &&
          existing.registrationTime === expected.registrationTime && existing.vmid === expected.vmid) {
        return { status: 200, observation: existing };
      }
      const observation: ProxmoxObservation = {
        ...result.guest, id: createId("pveobs"), connectionId: req.params.id, labId, deviceId,
        collectedAt: new Date().toISOString(), reviewReason: null,
      };
      prepareProxmoxObservationInsert(db).run(observation);
      audit(req, observation, "link");
      return { status: 201, observation };
    })();
    return reply.status(linked.status).send(linked.observation);
  });

  app.post<{ Params: ObservationParams }>("/:id/proxmox-observations/:observationId/refresh", async (req, reply) => {
    const connection = connectionFor(req, reply, req.params.id, true);
    if (!connection) return;
    const observation = getObservation(req.params);
    const result = await collect(req, reply, connection, observation.vmid, observation);
    if (!result) return;

    // An unlink during collection wins. A new link receives a different ID.
    const current = getObservation(req.params);
    if (!result.ok) {
      db.prepare("UPDATE proxmoxObservations SET reviewReason = ? WHERE id = ?").run(result.reason, current.id);
    } else {
      db.prepare(`
        UPDATE proxmoxObservations SET guestName = ?, node = ?, collectedAt = ?, reviewReason = NULL
        WHERE id = ?
      `).run(result.guest.guestName, result.guest.node, new Date().toISOString(), current.id);
    }
    return getObservation(req.params);
  });

  app.delete<{ Params: ObservationParams }>("/:id/proxmox-observations/:observationId", (req, reply) => {
    if (!connectionFor(req, reply, req.params.id, true)) return;
    const observation = getObservation(req.params);
    db.transaction(() => {
      db.prepare("DELETE FROM proxmoxObservations WHERE id = ?").run(observation.id);
      audit(req, observation, "unlink");
    })();
    return reply.status(204).send();
  });
};
