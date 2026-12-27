import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { db } from "../db.js";
import { canWriteLab, fetchUserLabAccess } from "./lab-access.js";
import { getPublicUserById } from "./auth.js";
import { writeAuditLogEntry } from "./audit-log.js";
import { requiredDeviceType } from "./device-types.js";
import { propagateHostSharedManagementIp } from "./device-management-ip.js";
import { initializeDevicePhysicalLayout, reconcileDevicePhysicalLayout } from "./device-physical-layout.js";
import { isStackType, syncStackHeight, assertPortStackMember } from "./device-stacks.js";
import { isPhysicalCableEndpoint, physicalConnectorPairIsUsual } from "./cable-routing.js";
import { createId } from "./ids.js";
import { resolveRackStudioPlacement, type RackStudioDeviceRow, type RackStudioPlacementState } from "./rack-studio-placement.js";
import { ensureIpv4, ValidationError } from "./validation.js";
import { z } from "zod/v4";

const key = z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/);
const reference = z.object({ key: key.optional(), id: z.string().min(1).max(80).optional() }).refine(
  (value) => Number(value.key !== undefined) + Number(value.id !== undefined) === 1,
  "Provide exactly one proposed key or existing ID.",
);
const placement = z.object({
  mountKind: z.enum(["direct", "rack-top", "side", "shelf", "loose"]),
  rack: reference.optional(),
  parentDevice: reference.optional(),
  roomId: z.string().max(80).optional(),
  startU: z.number().int().min(1).max(100).optional(),
  heightU: z.number().int().min(1).max(20).optional(),
  face: z.enum(["front", "rear"]).optional(),
  column: z.number().int().min(0).max(11).optional(),
  columnSpan: z.number().int().min(1).max(12).optional(),
  side: z.enum(["left", "right"]).optional(),
  shelfX: z.number().min(0).max(1000).optional(),
  shelfY: z.number().min(0).max(1000).optional(),
  shelfWidth: z.number().min(1).max(1000).optional(),
  shelfHeight: z.number().min(1).max(1000).optional(),
  orientation: z.union([z.literal(0), z.literal(90)]).optional(),
}).strict();

const macPattern = /^(?:[0-9a-f]{12}|[0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{2}(?:-[0-9a-f]{2}){5}|[0-9a-f]{4}(?:\.[0-9a-f]{4}){2})$/i;

const deviceFieldsSchema = z.object({
  macAddress: z.string().trim().regex(macPattern).nullish(),
  managementIp: z.string().trim().min(1).max(15).nullish(),
  serial: z.string().trim().max(120).nullish(),
  cpuCores: z.number().int().min(1).max(4096).nullish(),
  memoryGb: z.number().min(0.1).max(1024 * 1024).nullish(),
  storageGb: z.number().min(0).max(1024 * 1024 * 10).nullish(),
  specs: z.string().trim().max(4000).nullish(),
});
type McpDeviceFields = z.infer<typeof deviceFieldsSchema>;
const deviceFields = Object.keys(deviceFieldsSchema.shape) as Array<keyof McpDeviceFields>;

const MAX_DEVICE_UPDATES = 100;
export const mcpDeviceUpdatesSchema = z.object({
  labId: z.string().min(1).max(80),
  devices: z.array(z.object({
    deviceId: z.string().min(1).max(80),
    changes: deviceFieldsSchema.strict().refine(
      (fields) => Object.values(fields).some((value) => value !== undefined),
      "Provide at least one device field to update.",
    ),
  }).strict()).min(1).max(MAX_DEVICE_UPDATES),
}).strict();
type McpDeviceUpdates = z.infer<typeof mcpDeviceUpdatesSchema>;

export const mcpProposalSchema = z.object({
  labId: z.string().min(1).max(80),
  racks: z.array(z.object({
    key,
    name: z.string().trim().min(1).max(120),
    totalU: z.number().int().min(1).max(100).default(42),
    roomId: z.string().max(80).optional(),
  }).strict()).max(10).default([]),
  devices: z.array(z.object({
    key,
    hostname: z.string().trim().min(1).max(120),
    deviceType: z.string().min(1).max(80),
    manufacturer: z.string().max(120).optional(),
    model: z.string().max(120).optional(),
    roomId: z.string().max(80).optional(),
    placement: placement.optional(),
    ...deviceFieldsSchema.shape,
  }).strict()).max(100).default([]),
  ports: z.array(z.object({
    key,
    device: reference,
    name: z.string().trim().min(1).max(120),
    kind: z.enum(["rj45", "sfp", "sfp_plus", "qsfp", "fiber", "power", "console", "usb", "virtual", "wifi", "sff", "other"]),
    speed: z.string().max(20).optional(),
    face: z.enum(["front", "rear"]).default("front"),
  }).strict()).max(500).default([]),
  connections: z.array(z.object({
    from: reference,
    to: reference,
    cableType: z.string().max(80).optional(),
    cableLength: z.string().max(40).optional(),
    label: z.string().max(120).optional(),
  }).strict()).max(250).default([]),
}).strict().refine((batch) => batch.racks.length + batch.devices.length + batch.ports.length + batch.connections.length > 0,
  "A proposal must create at least one record.");

export type McpProposalBatch = z.infer<typeof mcpProposalSchema>;
type CreatedIds = { racks: string[]; devices: string[]; ports: string[]; connections: string[] };

type DeviceUpdate = {
  id: string;
  hostname: string;
  changes: Array<{
    field: keyof McpDeviceFields;
    before: string | number | null;
    after: string | number | null;
  }>;
};

type McpProposalSummary = {
  labId: string;
  racks: Array<{ id: string; name: string }>;
  devices: Array<{ id: string; hostname: string; placement: string } & McpDeviceFields>;
  ports: Array<{ id: string; deviceId: string; name: string }>;
  connections: Array<{ id: string; fromPortId: string; toPortId: string }>;
  warnings: string[];
  existingIpamAddresses?: string[];
  deviceUpdates?: DeviceUpdate[];
};

type PreparedProposal =
  | { kind: "create"; batch: McpProposalBatch; ids: CreatedIds }
  | { kind: "device-update"; batch: McpDeviceUpdates };

interface McpDraft {
  id: string;
  ownerId: string;
  proposal: PreparedProposal;
  fingerprint: string;
  summary: McpProposalSummary;
  createdAt: string;
  expiresAt: string;
}

const DRAFT_TTL_MS = 60 * 60 * 1000;
const MAX_DRAFTS = 128;
const drafts = new Map<string, McpDraft>();

function pruneDrafts() {
  const now = Date.now();
  for (const [id, draft] of drafts) if (Date.parse(draft.expiresAt) <= now) drafts.delete(id);
}

function assertUniqueKeys(items: Array<{ key: string }>, label: string) {
  if (new Set(items.map(({ key }) => key)).size !== items.length) {
    throw new ValidationError(`Duplicate ${label} keys are not allowed.`);
  }
}

function assertLabRoom(roomId: string | undefined, labId: string) {
  if (!roomId) return null;
  const room = db.prepare("SELECT labId FROM rooms WHERE id = ?").get(roomId) as { labId: string } | undefined;
  if (!room || room.labId !== labId) throw new ValidationError("Room must belong to the proposal lab.");
  return roomId;
}

function resolveRef(ref: z.infer<typeof reference>, created: Map<string, string>, table: "racks" | "devices" | "ports", labId: string) {
  const id = ref.key ? created.get(ref.key) : ref.id;
  if (!id) throw new ValidationError(`Unknown proposed ${table} key.`);
  const row = table === "ports"
    ? db.prepare("SELECT devices.labId FROM ports JOIN devices ON devices.id = ports.deviceId WHERE ports.id = ?").get(id) as { labId: string } | undefined
    : db.prepare(`SELECT labId FROM ${table} WHERE id = ?`).get(id) as { labId: string } | undefined;
  if (!row || row.labId !== labId) throw new ValidationError(`Referenced ${table} record must belong to the proposal lab.`);
  return id;
}

function proposalFingerprint(proposal: PreparedProposal) {
  const { labId } = proposal.batch;
  const hash = createHash("sha256");
  if (proposal.kind === "device-update") {
    // Bind the draft to the reviewed devices and fields. Monitor results,
    // unrelated inventory and omitted hardware fields can change independently.
    const read = db.prepare(`
      SELECT id, hostname, deviceType, parentDeviceId, networkMode, ignoreDuplicateMac, ${deviceFields.join(", ")}
      FROM devices WHERE labId = ? AND id = ?
    `);
    for (const { deviceId, changes } of proposal.batch.devices) {
      const row = read.get(labId, deviceId) as Record<string, unknown> | undefined;
      if (!row) throw new ValidationError("The device must belong to the proposal lab.");
      for (const field of deviceFields) if (changes[field] === undefined) delete row[field];
      if (changes.macAddress === undefined) delete row.ignoreDuplicateMac;
      hash.update(JSON.stringify(row));
    }
    return hash.digest("hex");
  }
  for (const [table, sql] of [
    ["labs", "SELECT * FROM labs WHERE id = ? ORDER BY id"],
    ["rooms", "SELECT * FROM rooms WHERE labId = ? ORDER BY id"],
    ["racks", "SELECT * FROM racks WHERE labId = ? ORDER BY id"],
    ["devices", "SELECT * FROM devices WHERE labId = ? ORDER BY id"],
    ["ports", "SELECT ports.* FROM ports JOIN devices ON devices.id = ports.deviceId WHERE devices.labId = ? ORDER BY ports.id"],
    ["connections", "SELECT portLinks.* FROM portLinks JOIN ports ON ports.id = portLinks.fromPortId JOIN devices ON devices.id = ports.deviceId WHERE devices.labId = ? ORDER BY portLinks.id"],
  ] as const) {
    hash.update(table);
    hash.update(JSON.stringify(db.prepare(sql).all(labId), (key, value) => {
      if (table === "devices" && (key === "lastSeen" || key === "status")) return undefined;
      if (table === "ports" && key === "linkState") return undefined;
      return value;
    }));
  }
  return hash.digest("hex");
}

function applyPlacement(deviceId: string, input: NonNullable<McpProposalBatch["devices"][number]["placement"]>, labId: string,
  racks: Map<string, string>, devices: Map<string, string>) {
  const rackId = input.rack ? resolveRef(input.rack, racks, "racks", labId) : null;
  const parentDeviceId = input.parentDevice ? resolveRef(input.parentDevice, devices, "devices", labId) : null;
  const row = db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId) as RackStudioDeviceRow;
  const requested: RackStudioPlacementState = {
    mountKind: input.mountKind,
    roomId: assertLabRoom(input.roomId ?? row.roomId ?? undefined, labId), rackId, parentDeviceId,
    startU: input.startU ?? null, heightU: input.heightU ?? 1,
    face: input.face ?? "front", column: input.column ?? 0, columnSpan: input.columnSpan ?? 12,
    side: input.side ?? null, shelfX: input.shelfX ?? null, shelfY: input.shelfY ?? null,
    shelfWidth: input.shelfWidth ?? null, shelfHeight: input.shelfHeight ?? null,
    orientation: input.orientation ?? null,
  };
  const after = resolveRackStudioPlacement(row, requested);
  const rackSlot = after.columnSpan === 12 ? "full" : after.column === 6 && after.columnSpan === 6 ? "right" : "left";
  db.prepare(`UPDATE devices SET placement = ?, roomId = ?, rackId = ?, parentDeviceId = ?,
    startU = ?, heightU = ?, face = ?, rackSlot = ?, rackMountKind = ?, rackColumn = ?, rackColumnSpan = ?,
    shelfX = ?, shelfY = ?, shelfWidth = ?, shelfHeight = ?, shelfOrientation = ?, rackSide = ? WHERE id = ?`)
    .run(after.mountKind === "shelf" ? "shelf" : after.mountKind === "loose" ? "room" : "rack",
      after.roomId, after.rackId, after.parentDeviceId, after.startU, after.heightU, after.face,
      rackSlot, after.mountKind, after.column, after.columnSpan, after.shelfX, after.shelfY,
      after.shelfWidth, after.shelfHeight, after.orientation ?? 0, after.side, deviceId);
}

function canonicalMac(value: string) {
  const compact = value.replace(/[:.\-\s]/g, "").toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(compact)) return null;
  return compact.match(/.{2}/g)?.join(":") ?? null;
}

function parseDeviceFields(input: unknown): McpDeviceFields {
  const parsed = deviceFieldsSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid device addressing or hardware fields.");
  const fields = parsed.data;
  if (fields.managementIp) ensureIpv4(fields.managementIp, "managementIp");
  if (fields.macAddress) fields.macAddress = canonicalMac(fields.macAddress);
  if (fields.serial === "") fields.serial = null;
  if (fields.specs === "") fields.specs = null;
  return fields;
}

function createSummary(labId: string): McpProposalSummary {
  return { labId, racks: [], devices: [], ports: [], connections: [], warnings: [] };
}

function warnAboutDuplicateMacs(summary: McpProposalSummary, proposedMacs: Set<string>) {
  if (proposedMacs.size === 0) return;
  const counts = new Map<string, number>();
  const rows = db.prepare(
    "SELECT macAddress FROM devices WHERE labId = ? AND macAddress IS NOT NULL",
  ).iterate(summary.labId) as Iterable<{ macAddress: string }>;
  for (const row of rows) {
    const mac = canonicalMac(row.macAddress);
    if (mac && proposedMacs.has(mac)) counts.set(mac, (counts.get(mac) ?? 0) + 1);
  }
  for (const [mac, count] of counts) {
    if (count > 1) summary.warnings.push(`Duplicate MAC address ${mac} on ${count} devices in this lab.`);
  }
}

function runDeviceUpdates(batch: McpDeviceUpdates, actor: string | null): McpProposalSummary {
  const ids = batch.devices.map(({ deviceId }) => deviceId);
  if (new Set(ids).size !== ids.length) throw new ValidationError("A device can only appear once in a proposal.");

  const summary = createSummary(batch.labId);
  const updates = new Map<string, DeviceUpdate>();
  const hostAddresses = new Map<string, string | null>();
  const proposedMacs = new Set<string>();
  const read = db.prepare(
    `SELECT hostname, networkMode, ${deviceFields.join(", ")} FROM devices WHERE id = ? AND labId = ?`,
  );
  for (const { deviceId, changes } of batch.devices) {
    const before = read.get(deviceId, batch.labId) as
      (Required<McpDeviceFields> & { hostname: string; networkMode: string }) | undefined;
    if (!before) throw new ValidationError("The device must belong to the proposal lab.");
    const proposed = parseDeviceFields(changes);
    const fields = deviceFields.flatMap((field) => {
      const after = proposed[field];
      return after === undefined || after === before[field] ? [] : [{ field, before: before[field], after }];
    });
    if (fields.length === 0) continue;
    if (fields.some(({ field }) => field === "managementIp")) {
      if (before.networkMode === "host-shared") {
        throw new ValidationError("A host-shared device inherits its management IP from its parent.");
      }
      hostAddresses.set(deviceId, proposed.managementIp ?? null);
    }
    const setters = fields.map(({ field }) => `${field} = ?`);
    if (fields.some(({ field }) => field === "macAddress")) {
      setters.push("ignoreDuplicateMac = 0");
      if (proposed.macAddress) proposedMacs.add(proposed.macAddress);
    }
    db.prepare(`UPDATE devices SET ${setters.join(", ")} WHERE id = ? AND labId = ?`)
      .run(...fields.map(({ after }) => after), deviceId, batch.labId);
    updates.set(deviceId, { id: deviceId, hostname: before.hostname, changes: fields });
  }

  if (updates.size === 0) throw new ValidationError("The proposal does not change any device fields.");
  const readAffectedChildren = db.prepare(`
    SELECT id, hostname, managementIp FROM devices
    WHERE labId = ? AND parentDeviceId = ? AND networkMode = 'host-shared' AND id != ?
      AND managementIp IS NOT ?
    ORDER BY id LIMIT ?
  `);
  for (const [hostId, after] of hostAddresses) {
    const children = readAffectedChildren.all(batch.labId, hostId, hostId, after, MAX_DEVICE_UPDATES + 1) as
      Array<{ id: string; hostname: string; managementIp: string | null }>;
    for (const child of children) {
      const update = updates.get(child.id) ?? { id: child.id, hostname: child.hostname, changes: [] };
      update.changes.push({ field: "managementIp", before: child.managementIp, after });
      updates.set(child.id, update);
      if (updates.size > MAX_DEVICE_UPDATES) throw new ValidationError("A proposal can update at most 100 devices, including host-shared devices.");
    }
    if (children.length) propagateHostSharedManagementIp(hostId, batch.labId, after);
  }

  if (actor) {
    for (const { id } of updates.values()) {
      writeAuditLogEntry({ user: actor, action: "mcp.proposal.device.update", entityType: "device",
        entityId: id, labIds: [batch.labId], summary: "Updated device fields from a reviewed MCP proposal." });
    }
  }
  summary.deviceUpdates = [...updates.values()];
  warnAboutDuplicateMacs(summary, proposedMacs);
  return summary;
}

function runBatch(batch: McpProposalBatch, ids: CreatedIds, actor: string | null): McpProposalSummary {
  const lab = db.prepare("SELECT id FROM labs WHERE id = ?").get(batch.labId);
  if (!lab) throw new ValidationError("Proposal lab no longer exists.", 409);
  assertUniqueKeys(batch.racks, "rack");
  assertUniqueKeys(batch.devices, "device");
  assertUniqueKeys(batch.ports, "port");
  const rackIds = new Map<string, string>();
  const deviceIds = new Map<string, string>();
  const portIds = new Map<string, string>();
  const summary = createSummary(batch.labId);
  const proposedMacs = new Set<string>();
  for (const [index, rack] of batch.racks.entries()) {
    const roomId = assertLabRoom(rack.roomId, batch.labId);
    db.prepare("INSERT INTO racks (id, labId, name, totalU, roomId) VALUES (?, ?, ?, ?, ?)")
      .run(ids.racks[index], batch.labId, rack.name, rack.totalU, roomId);
    rackIds.set(rack.key, ids.racks[index]);
    summary.racks.push({ id: ids.racks[index], name: rack.name });
  }
  for (const [index, device] of batch.devices.entries()) {
    const deviceType = requiredDeviceType({ deviceType: device.deviceType });
    const existing = db.prepare("SELECT id FROM devices WHERE labId = ? AND hostname = ? LIMIT 1").get(batch.labId, device.hostname);
    if (existing) throw new ValidationError(`Device ${device.hostname} already exists in this lab.`, 409);
    const roomId = assertLabRoom(device.roomId, batch.labId);
    const fields = parseDeviceFields(device);
    db.prepare(`INSERT INTO devices (id, labId, hostname, deviceType, manufacturer, model, placement, roomId,
      status, rackMountKind, macAddress, managementIp, serial, cpuCores, memoryGb, storageGb, specs)
      VALUES (?, ?, ?, ?, ?, ?, 'room', ?, 'unknown', 'loose', ?, ?, ?, ?, ?, ?, ?)`)
      .run(ids.devices[index], batch.labId, device.hostname, deviceType, device.manufacturer ?? null, device.model ?? null, roomId,
        fields.macAddress ?? null, fields.managementIp ?? null, fields.serial ?? null, fields.cpuCores ?? null,
        fields.memoryGb ?? null, fields.storageGb ?? null, fields.specs ?? null);
    if (isStackType(deviceType)) syncStackHeight(ids.devices[index]);
    if (fields.macAddress) proposedMacs.add(fields.macAddress);
    deviceIds.set(device.key, ids.devices[index]);
    summary.devices.push({ id: ids.devices[index], hostname: device.hostname, placement: device.placement?.mountKind ?? "room", ...fields });
  }
  warnAboutDuplicateMacs(summary, proposedMacs);
  // All proposed devices exist before resolving parent or rack references.
  for (const [index, device] of batch.devices.entries()) {
    if (device.placement) applyPlacement(ids.devices[index], device.placement, batch.labId, rackIds, deviceIds);
    initializeDevicePhysicalLayout(ids.devices[index]);
  }
  for (const [index, port] of batch.ports.entries()) {
    const deviceId = resolveRef(port.device, deviceIds, "devices", batch.labId);
    const duplicate = db.prepare("SELECT id FROM ports WHERE deviceId = ? AND name = ? LIMIT 1").get(deviceId, port.name);
    if (duplicate) throw new ValidationError(`Port ${port.name} already exists on its device.`, 409);
    const next = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS position FROM ports WHERE deviceId = ?").get(deviceId) as { position: number };
    assertPortStackMember(deviceId, null);
    db.prepare("INSERT INTO ports (id, deviceId, name, position, kind, speed, face, linkState) VALUES (?, ?, ?, ?, ?, ?, ?, 'down')")
      .run(ids.ports[index], deviceId, port.name, next.position, port.kind, port.speed ?? null, port.face);
    portIds.set(port.key, ids.ports[index]);
    summary.ports.push({ id: ids.ports[index], deviceId, name: port.name });
    reconcileDevicePhysicalLayout(deviceId);
  }
  for (const [index, connection] of batch.connections.entries()) {
    const fromPortId = resolveRef(connection.from, portIds, "ports", batch.labId);
    const toPortId = resolveRef(connection.to, portIds, "ports", batch.labId);
    if (fromPortId === toPortId) throw new ValidationError("A port cannot link to itself.");
    const fromPort = db.prepare("SELECT kind, portRole FROM ports WHERE id = ?").get(fromPortId) as { kind: string; portRole: string | null };
    const toPort = db.prepare("SELECT kind, portRole FROM ports WHERE id = ?").get(toPortId) as { kind: string; portRole: string | null };
    if (!isPhysicalCableEndpoint(fromPort.kind, fromPort.portRole) ||
        !isPhysicalCableEndpoint(toPort.kind, toPort.portRole)) {
      throw new ValidationError("Cable connections require two non-aggregate physical ports.");
    }
    if (!physicalConnectorPairIsUsual(fromPort.kind, toPort.kind)) {
      summary.warnings.push(`Unusual connector pair: ${fromPort.kind} to ${toPort.kind}.`);
    }
    const linked = db.prepare("SELECT id FROM portLinks WHERE fromPortId IN (?, ?) OR toPortId IN (?, ?) LIMIT 1")
      .get(fromPortId, toPortId, fromPortId, toPortId);
    if (linked) throw new ValidationError("A proposed connection uses an already linked port.", 409);
    db.prepare(`INSERT INTO portLinks (id, fromPortId, toPortId, cableType, cableLength, label)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(ids.connections[index], fromPortId, toPortId, connection.cableType ?? null,
        connection.cableLength ?? null, connection.label ?? null);
    db.prepare("UPDATE ports SET linkState = 'up' WHERE id IN (?, ?)").run(fromPortId, toPortId);
    summary.connections.push({ id: ids.connections[index], fromPortId, toPortId });
  }
  if (actor) {
    for (const [kind, entries] of [["rack", summary.racks], ["device", summary.devices], ["port", summary.ports], ["connection", summary.connections]] as const) {
      for (const entry of entries) writeAuditLogEntry({ user: actor, action: `mcp.proposal.${kind}.create`,
        entityType: kind, entityId: entry.id, summary: `Created ${kind} from reviewed MCP proposal.` });
    }
  }
  return summary;
}

function runProposal(proposal: PreparedProposal, actor: string | null) {
  const summary = proposal.kind === "create"
    ? runBatch(proposal.batch, proposal.ids, actor)
    : runDeviceUpdates(proposal.batch, actor);
  const addresses = new Set<string>();
  for (const device of summary.devices) if (device.managementIp) addresses.add(device.managementIp);
  for (const device of summary.deviceUpdates ?? []) {
    for (const change of device.changes) {
      if (change.field !== "managementIp") continue;
      for (const ip of [change.before, change.after]) if (typeof ip === "string") addresses.add(ip);
    }
  }
  if (addresses.size) {
    summary.warnings.push("Management IP changes leave IPAM allocations unchanged. Review these addresses in IPAM.");
    summary.existingIpamAddresses = db.prepare(`
      SELECT DISTINCT a.ipAddress FROM ipAssignments a JOIN subnets s ON s.id = a.subnetId
      WHERE s.labId = ? AND a.ipAddress IN (SELECT value FROM json_each(?)) ORDER BY a.ipAddress
    `).pluck().all(summary.labId, JSON.stringify([...addresses])) as string[];
  }
  return summary;
}

class PreviewRollback extends Error {
  constructor(readonly summary: McpProposalSummary, readonly fingerprint: string) {
    super("Preview rolled back.");
  }
}

function saveProposal(ownerId: string, proposal: PreparedProposal) {
  const { labId } = proposal.batch;
  const owner = getPublicUserById(ownerId);
  if (!owner || owner.disabled || !canWriteLab(owner, labId, fetchUserLabAccess(owner.id))) {
    throw new ValidationError("Write access to the proposal lab is required.", 403);
  }
  pruneDrafts();
  if (drafts.size >= MAX_DRAFTS) throw new ValidationError("Too many pending MCP proposals.", 429);
  const { summary, fingerprint } = previewInventory(proposal);
  const now = Date.now();
  const draft: McpDraft = { id: createId("draft"), ownerId, proposal,
    summary, fingerprint,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + DRAFT_TTL_MS).toISOString() };
  drafts.set(draft.id, draft);
  return publicDraft(draft);
}

function previewInventory(proposal: PreparedProposal) {
  try {
    db.transaction(() => {
      const fingerprint = proposalFingerprint(proposal);
      throw new PreviewRollback(runProposal(proposal, null), fingerprint);
    }).immediate();
  } catch (error) {
    if (!(error instanceof PreviewRollback)) throw error;
    return { summary: error.summary, fingerprint: error.fingerprint };
  }
  throw new Error("Inventory proposal preview failed.");
}

function prepareInventoryCreate(batch: McpProposalBatch): PreparedProposal {
  const ids: CreatedIds = {
    racks: batch.racks.map(() => createId("rack")), devices: batch.devices.map(() => createId("d")),
    ports: batch.ports.map(() => createId("p")), connections: batch.connections.map(() => createId("l")),
  };
  return { kind: "create", batch, ids };
}

export const machineProposalInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), batch: mcpProposalSchema }),
  z.strictObject({ kind: z.literal("device-update"), batch: mcpDeviceUpdatesSchema }),
]);

// Machine access is resolved separately. Reuse the same inventory validation,
// dry-run rollback and drift checks without constructing a browser or MCP user.
export function previewMachineInventory(labId: string, input: unknown) {
  const parsed = machineProposalInput.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid inventory proposal.");
  if (parsed.data.batch.labId !== labId) throw new ValidationError("Proposal lab mismatch.", 403);
  const proposal = parsed.data.kind === "create" ? prepareInventoryCreate(parsed.data.batch) : parsed.data;
  return { proposal, ...previewInventory(proposal) };
}

// Called within the transaction that consumes the proposal and audits apply.
export function applyMachineInventory(labId: string, preview: ReturnType<typeof previewMachineInventory>) {
  if (preview.proposal.batch.labId !== labId || proposalFingerprint(preview.proposal) !== preview.fingerprint)
    throw new ValidationError("Inventory changed since preview.", 409);
  const summary = runProposal(preview.proposal, null);
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(summary)), preview.summary))
    throw new ValidationError("Inventory changed since preview.", 409);
}

export function createMcpProposal(ownerId: string, input: unknown) {
  const parsed = mcpProposalSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid or oversized MCP proposal.");
  const batch = parsed.data;
  return saveProposal(ownerId, prepareInventoryCreate(batch));
}

export function createMcpDeviceUpdates(ownerId: string, input: unknown) {
  const parsed = mcpDeviceUpdatesSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid or oversized MCP device updates.");
  return saveProposal(ownerId, { kind: "device-update", batch: parsed.data });
}

function publicDraft(draft: McpDraft) {
  return { id: draft.id, labId: draft.proposal.batch.labId, summary: draft.summary,
    createdAt: draft.createdAt, expiresAt: draft.expiresAt,
    reviewLink: `/mcp-proposals/${draft.id}` };
}

export function listMcpProposals(ownerId: string) {
  pruneDrafts();
  const owner = getPublicUserById(ownerId);
  if (!owner || owner.disabled) return [];
  const access = fetchUserLabAccess(owner.id);
  return [...drafts.values()]
    .filter((draft) => draft.ownerId === ownerId && canWriteLab(owner, draft.proposal.batch.labId, access))
    .map(publicDraft);
}

export function getMcpProposal(ownerId: string, id: string) {
  pruneDrafts();
  const draft = drafts.get(id);
  if (!draft || draft.ownerId !== ownerId) return null;
  const owner = getPublicUserById(ownerId);
  if (!owner || owner.disabled || !canWriteLab(owner, draft.proposal.batch.labId, fetchUserLabAccess(owner.id))) return null;
  return { ...publicDraft(draft), batch: draft.proposal.batch };
}

export function applyMcpProposal(ownerId: string, id: string) {
  pruneDrafts();
  const draft = drafts.get(id);
  if (!draft || draft.ownerId !== ownerId) throw new ValidationError("Proposal not found or expired.", 404);
  const owner = getPublicUserById(ownerId);
  if (!owner || owner.disabled || !canWriteLab(owner, draft.proposal.batch.labId, fetchUserLabAccess(owner.id))) {
    throw new ValidationError("Write access to this lab is required.", 403);
  }
  const summary = db.transaction(() => {
    try {
      if (proposalFingerprint(draft.proposal) === draft.fingerprint) {
        // Recheck derived changes and warnings under the write lock. A changed
        // shared guest, duplicate MAC or IPAM allocation rolls the batch back.
        const applied = runProposal(draft.proposal, owner.username);
        if (isDeepStrictEqual(applied, draft.summary)) return applied;
      }
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
    }
    drafts.delete(id);
    throw new ValidationError("Inventory changed since preview. Create a new proposal.", 409);
  }).immediate();
  drafts.delete(id);
  return summary;
}
