import { db } from "../db.js";
import { writeAuditLogEntry } from "./audit-log.js";
import { createId } from "./ids.js";
import { applyMachineInventory, previewMachineInventory } from "./mcp-proposals.js";
import type { MachinePrincipal } from "./machine-access.js";
import { ValidationError } from "./validation.js";

// Explicit projections keep free-form notes, credentials and raw targets out
// of the inventory contract. A cable must have both endpoints in scope.
export const inventoryResources = {
  devices: "SELECT id,hostname,deviceType,managementIp,macAddress,parentDeviceId,rackId,roomId,status,lastSeen FROM devices WHERE labId=@labId",
  rooms: "SELECT id,name FROM rooms WHERE labId=@labId",
  racks: "SELECT id,name,totalU,roomId FROM racks WHERE labId=@labId",
  ports: `SELECT p.id,p.deviceId,p.name,p.kind,p.speed,p.linkState,p.vlanId FROM ports p
    JOIN devices d ON d.id=p.deviceId WHERE d.labId=@labId`,
  connections: `SELECT l.id,l.fromPortId,l.toPortId,l.cableType FROM portLinks l
    JOIN ports p ON p.id=l.fromPortId JOIN devices a ON a.id=p.deviceId
    JOIN ports q ON q.id=l.toPortId JOIN devices b ON b.id=q.deviceId WHERE a.labId=@labId AND b.labId=@labId`,
  subnets: "SELECT id,name,cidr,vlanId FROM subnets WHERE labId=@labId",
  vlans: "SELECT id,name,vlanId FROM vlans WHERE labId=@labId",
  monitors: `SELECT m.id,m.deviceId,m.name,m.type,m.enabled,m.lastCheckAt,m.lastResult FROM deviceMonitors m
    JOIN devices d ON d.id=m.deviceId WHERE d.labId=@labId`,
  drives: "SELECT id,manufacturer,model,capacityGb,interface,formFactor FROM storageDrives WHERE labId=@labId",
};

export function machineInventory(labId: string, resource: string, after: string, limit: number) {
  if (!Object.hasOwn(inventoryResources, resource)) throw new ValidationError("Invalid inventory resource.");
  const query = inventoryResources[resource as keyof typeof inventoryResources];
  const rows = db.prepare(`SELECT * FROM (${query}) WHERE id>@after ORDER BY id LIMIT @size`)
    .all({ labId, after, size: limit + 1 }) as { id: string }[];
  return { labId, resource, items: rows.slice(0,limit), next: rows.length > limit ? rows[limit - 1].id : null };
}

type Draft = { id: string; labId: string; tokenId: string; createdAt: string; expiresAt: string;
  appliedAt: string | null; preview: string };

export function listMachineProposals(labId: string) {
  const rows = db.prepare(`SELECT p.*,t.source FROM machineProposals p JOIN machineTokens t ON p.tokenId=t.id AND p.labId=t.labId
    WHERE p.labId=? AND p.expiresAt>? AND t.revokedAt IS NULL AND t.expiresAt>? ORDER BY p.createdAt DESC LIMIT 32`)
    .all(labId, new Date().toISOString(), new Date().toISOString()) as (Draft & { source: string })[];
  return rows.map(({ preview, ...draft }) => {
    const { proposal, summary } = JSON.parse(preview) as ReturnType<typeof previewMachineInventory>;
    return { ...draft, summary, kind: proposal.kind, batch: proposal.batch };
  });
}

export function proposeMachineInventory(actor: MachinePrincipal, body: unknown) {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  if (db.prepare("SELECT 1 FROM machineProposals WHERE labId=? AND expiresAt>? LIMIT 1 OFFSET 31")
    .get(actor.labId, createdAt)) throw new ValidationError("Too many active proposals.", 429);
  const preview = previewMachineInventory(actor.labId, body);
  const id = createId("proposal");
  const expiresAt = new Date(now + 3_600_000).toISOString();
  const encoded = JSON.stringify(preview);
  if (Buffer.byteLength(encoded) > 256 * 1024) throw new ValidationError("Proposal preview too large.", 413);
  db.prepare(`INSERT INTO machineProposals (id,labId,tokenId,preview,createdAt,expiresAt) VALUES (?,?,?,?,?,?)`)
    .run(id, actor.labId, actor.id, encoded, createdAt, expiresAt);
  return { id, createdAt, expiresAt };
}

export function applyMachineProposal(labId: string, id: string, actor: string) {
  return db.transaction(() => {
    const now = new Date().toISOString();
    const draft = db.prepare(`SELECT p.* FROM machineProposals p JOIN machineTokens t ON p.tokenId=t.id AND t.labId=p.labId
      WHERE p.id=? AND p.labId=? AND p.expiresAt>? AND t.expiresAt>? AND t.revokedAt IS NULL`)
      .get(id, labId, now, now) as Draft | undefined;
    if (!draft) throw new ValidationError("Proposal unavailable or expired.", 404);
    if (draft.appliedAt) return { id, appliedAt: draft.appliedAt, replay: true };
    try {
      applyMachineInventory(labId, JSON.parse(draft.preview));
    } catch (error) {
      if (error instanceof ValidationError) throw new ValidationError("Inventory changed since preview.", 409);
      throw error;
    }
    db.prepare("UPDATE machineProposals SET appliedAt=? WHERE id=? AND labId=?").run(now, id, labId);
    writeAuditLogEntry({ user: actor, action: "machine.proposal.apply", entityType: "MachineProposal",
      entityId: id, labIds: [labId], summary: "Applied a reviewed machine inventory proposal." });
    return { id, appliedAt: now, replay: false };
  }).immediate();
}
