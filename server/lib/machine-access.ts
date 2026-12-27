import { randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { db } from "../db.js";
import { writeAuditLogEntry } from "./audit-log.js";
import { getAuthToken } from "./auth.js";
import { createId } from "./ids.js";
import { capabilities, digest, sourceSchema, type Capability } from "./machine-schema.js";
import { ValidationError } from "./validation.js";
import { z } from "zod/v4";

export type MachinePrincipal = { id: string; labId: string; source: string; capabilities: Capability[] };
const tokenInput = z.strictObject({
  source: sourceSchema,
  capabilities: z.array(z.enum(capabilities)).min(1).max(4).refine(items => new Set(items).size === items.length),
  expiresInDays: z.number().int().min(1).max(365).default(90),
});

export function machineFailure(status: number) {
  const errors: Record<number, [string, string]> = {
    400: ["invalid_request", "Invalid request or observation."],
    401: ["unauthorized", "A valid service token is required."],
    403: ["forbidden", "The service token does not grant this access."],
    404: ["not_found", "The requested record is unavailable."],
    409: ["conflict", "Conflicting observation or changed inventory."],
    413: ["payload_too_large", "Request payload is too large."],
    415: ["unsupported_media_type", "Send JSON with Content-Type application/json."],
    422: ["invalid_subject", "The subject is invalid for this lab or observation kind."],
    426: ["https_required", "HTTPS is required."],
    429: ["rate_limited", "Request limit reached."],
    503: ["unavailable", "Machine API is unavailable."],
  };
  const [code, error] = errors[status] ?? ["internal_error", "Internal server error."];
  return { code, error };
}

export function issueMachineToken(labId: string, body: unknown, rotateId?: string) {
  const now = new Date().toISOString();
  const token = "rps1_" + randomBytes(32).toString("base64url");
  const hash = digest(token);
  const id = rotateId ?? createId("svc");
  if (rotateId) {
    const rotation = tokenInput.pick({ expiresInDays: true }).safeParse(body ?? {});
    if (!rotation.success) throw new ValidationError("Use an expiry of 1 to 365 days.");
    const expiresAt = new Date(Date.now() + rotation.data.expiresInDays * 86400000).toISOString();
    if (!db.prepare(`UPDATE machineTokens SET tokenHash=?,expiresAt=?,rotatedAt=?
      WHERE id=? AND labId=? AND revokedAt IS NULL`).run(hash, expiresAt, now, id, labId).changes)
      throw new ValidationError("Active service token not found.", 404);
  } else {
    const parsed = tokenInput.safeParse(body);
    if (!parsed.success) throw new ValidationError("Invalid source, capabilities or expiry.");
    const { source, capabilities: grants, expiresInDays } = parsed.data;
    if (db.prepare("SELECT 1 FROM machineTokens WHERE labId=? AND revokedAt IS NULL LIMIT 1 OFFSET 63").get(labId))
      throw new ValidationError("Revoke unused service tokens before adding another.", 409);
    const expiresAt = new Date(Date.now() + expiresInDays * 86400000).toISOString();
    db.prepare(`INSERT INTO machineTokens (id,labId,source,tokenHash,capabilities,createdAt,expiresAt)
      VALUES (?,?,?,?,?,?,?)`).run(id, labId, source, hash, JSON.stringify(grants), now, expiresAt);
  }
  return { id, token };
}

export function revokeMachineToken(labId: string, id: string) {
  if (!db.prepare(`UPDATE machineTokens SET tokenHash=NULL,revokedAt=?
    WHERE id=? AND labId=? AND revokedAt IS NULL`).run(new Date().toISOString(), id, labId).changes)
    throw new ValidationError("Active service token not found.", 404);
  db.prepare("DELETE FROM machineProposals WHERE tokenId=? AND labId=? AND appliedAt IS NULL").run(id, labId);
}

export function authenticateMachine(req: FastifyRequest, capability?: Capability) {
  if (req.protocol !== "https") return 426;
  const bearer = getAuthToken(req);
  if (!bearer || !/^rps1_[A-Za-z0-9_-]{43}$/.test(bearer)) return 401;
  const now = new Date().toISOString();
  const row = db.prepare(`SELECT id,labId,source,capabilities FROM machineTokens
    WHERE tokenHash=? AND revokedAt IS NULL AND expiresAt>?`).get(digest(bearer), now) as
    (Omit<MachinePrincipal, "capabilities"> & { capabilities: string }) | undefined;
  if (!row) return 401;
  const actor: MachinePrincipal = { ...row, capabilities: JSON.parse(row.capabilities) };
  req.machineAuth = actor;
  const { labId } = req.params as { labId?: string };
  if ((labId !== undefined && actor.labId !== labId) || (capability && !actor.capabilities.includes(capability))) return 403;
  return null;
}

// Recheck after body parsing so an in-flight upload cannot outlive revocation.
export function requireMachine(req: FastifyRequest) {
  const metadata = req.routeOptions.config.authorization;
  if (metadata?.kind !== "machine-token") throw new ValidationError("Missing service authorization.", 403);
  const denied = authenticateMachine(req, metadata.capability);
  if (denied || !req.machineAuth) throw new ValidationError("Service token unavailable.", denied ?? 401);
  db.prepare("UPDATE machineTokens SET lastUsedAt=? WHERE id=?").run(new Date().toISOString(), req.machineAuth.id);
  return req.machineAuth;
}

export function auditMachineRequest(req: FastifyRequest, status: number) {
  const token = req.machineAuth;
  const actor = token ? "service:" + token.id : "anonymous";
  writeAuditLogEntry({ user: actor, action: status === 409 ? "machine.conflict" : "machine.request",
    entityType: "MachineToken", entityId: token?.id ?? "unknown", labIds: token ? [token.labId] : null,
    summary: `${req.method} ${req.routeOptions.url} · HTTP ${status}` });
}
