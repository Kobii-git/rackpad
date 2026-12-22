import type Database from "better-sqlite3";
import { requiredInteger, requiredString, ValidationError } from "../validation.js";

export const PROXMOX_VMID = { min: 100, max: 999_999_999 };
export const PROXMOX_REVIEW_REASONS = [
  "source-changed", "guest-changed", "guest-missing", "incomplete", "unavailable",
] as const;

export type ProxmoxReviewReason = (typeof PROXMOX_REVIEW_REASONS)[number];

export interface ProxmoxGuestIdentity {
  vmid: number;
  sourceId: string;
  guestUid: string;
  registrationTime: number;
}

export interface ProxmoxGuestObservation extends ProxmoxGuestIdentity {
  guestName: string;
  node: string;
}

export interface ProxmoxObservation extends ProxmoxGuestObservation {
  id: string;
  connectionId: string;
  labId: string;
  deviceId: string;
  collectedAt: string;
  reviewReason: ProxmoxReviewReason | null;
}

export function isProxmoxIdentity(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]{20}$/.test(value);
}

export function isProxmoxRegistrationTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseProxmoxGuestIdentity(row: Record<string, unknown>): ProxmoxGuestIdentity {
  if (!isProxmoxIdentity(row.sourceId) || !isProxmoxIdentity(row.guestUid) ||
      !isProxmoxRegistrationTime(row.registrationTime)) {
    throw new ValidationError("Invalid Proxmox source or guest identity.");
  }
  return {
    vmid: requiredInteger(row, "vmid", PROXMOX_VMID),
    sourceId: row.sourceId,
    guestUid: row.guestUid,
    registrationTime: row.registrationTime,
  };
}

export function parseStoredProxmoxObservation(row: Record<string, unknown>): ProxmoxObservation {
  const identity = parseProxmoxGuestIdentity(row);
  const collectedAt = requiredString(row, "collectedAt", { maxLength: 24 });
  const collectedTime = new Date(collectedAt);
  if (!Number.isFinite(collectedTime.getTime()) || collectedTime.toISOString() !== collectedAt) {
    throw new ValidationError("Invalid Proxmox observation collection time.");
  }
  const reason = row.reviewReason;
  if (reason !== null && !PROXMOX_REVIEW_REASONS.some((value) => reason === value)) {
    throw new ValidationError("Invalid Proxmox observation review reason.");
  }
  return {
    ...identity,
    id: requiredString(row, "id", { maxLength: 80 }),
    connectionId: requiredString(row, "connectionId", { maxLength: 80 }),
    labId: requiredString(row, "labId", { maxLength: 80 }),
    deviceId: requiredString(row, "deviceId", { maxLength: 80 }),
    guestName: requiredString(row, "guestName", { maxLength: 160 }),
    node: requiredString(row, "node", { maxLength: 120 }),
    collectedAt,
    reviewReason: reason as ProxmoxReviewReason | null,
  };
}

export function prepareProxmoxObservationInsert(database: Database.Database) {
  return database.prepare<ProxmoxObservation>(`
    INSERT INTO proxmoxObservations (
      id, connectionId, labId, deviceId, sourceId, guestUid, registrationTime,
      vmid, guestName, node, collectedAt, reviewReason
    ) VALUES (@id, @connectionId, @labId, @deviceId, @sourceId, @guestUid, @registrationTime,
      @vmid, @guestName, @node, @collectedAt, @reviewReason)
  `);
}

export function validateStoredProxmoxObservations(database: Database.Database) {
  const rows = database.prepare(`
    SELECT o.*, c.labId AS connectionLab, c.provider, d.labId AS deviceLab, d.deviceType
    FROM proxmoxObservations o
    LEFT JOIN integrationConnections c ON c.id = o.connectionId
    LEFT JOIN devices d ON d.id = o.deviceId
  `).iterate() as Iterable<Record<string, unknown>>;
  const identities = new Set<string>();
  const vmids = new Set<string>();
  const devices = new Set<string>();
  for (const row of rows) {
    const observation = parseStoredProxmoxObservation(row);
    const identity = JSON.stringify([observation.labId, observation.sourceId, observation.guestUid]);
    const vmid = JSON.stringify([observation.labId, observation.sourceId, observation.vmid]);
    if (row.connectionLab !== observation.labId || row.deviceLab !== observation.labId ||
        row.provider !== "proxmox" || row.deviceType !== "vm" ||
        identities.has(identity) || vmids.has(vmid) || devices.has(observation.deviceId)) {
      throw new ValidationError("Invalid or duplicate Proxmox observation binding.");
    }
    identities.add(identity);
    vmids.add(vmid);
    devices.add(observation.deviceId);
  }
}
