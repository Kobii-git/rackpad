import type Database from "better-sqlite3";
import { BUILT_IN_DEVICE_TYPES, deviceTypeBaseFromParents, parseCustomDeviceTypes } from "../device-type-model.js";
import { asObject, ensureIsoDate, requiredString, ValidationError } from "../validation.js";
import { isProxmoxIdentity, isProxmoxRegistrationTime } from "./proxmox-observation-model.js";

export const PROXMOX_REVIEW_FIELDS = ["hostname", "cpuCores", "memoryGb", "storageGb"] as const;
export type ProxmoxReviewField = (typeof PROXMOX_REVIEW_FIELDS)[number];
type FieldValue = string | number | null;
export interface ProxmoxFieldChange {
  field: ProxmoxReviewField;
  before: FieldValue;
  after: string | number;
}

export function isProxmoxReviewValue(field: ProxmoxReviewField, value: unknown): value is string | number {
  if (field === "hostname") {
    return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 120 &&
      ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (field === "cpuCores") return Number.isInteger(value) && value >= 1 && value <= 4096;
  if (field === "memoryGb") return value >= 0.1 && value <= 1024 * 1024;
  return value >= 0 && value <= 1024 * 1024 * 10;
}

export function parseProxmoxFieldChanges(value: unknown): ProxmoxFieldChange[] {
  let rows: unknown;
  try { rows = typeof value === "string" ? JSON.parse(value) : value; }
  catch { throw new ValidationError("Invalid Proxmox sync changes."); }
  if (!Array.isArray(rows) || rows.length > PROXMOX_REVIEW_FIELDS.length) {
    throw new ValidationError("Invalid Proxmox sync changes.");
  }
  const seen = new Set<ProxmoxReviewField>();
  return rows.map((entry) => {
    const row = asObject(entry);
    const field = row.field as ProxmoxReviewField;
    if (!PROXMOX_REVIEW_FIELDS.includes(field) || seen.has(field) ||
        (row.before !== null && !isProxmoxReviewValue(field, row.before)) ||
        !isProxmoxReviewValue(field, row.after) || row.before === row.after) {
      throw new ValidationError("Invalid Proxmox sync change.");
    }
    seen.add(field);
    return { field, before: row.before, after: row.after };
  });
}

export function parseStoredProxmoxSyncRecord(row: Record<string, unknown>) {
  const connectionId = requiredString(row, "connectionId", { maxLength: 120 });
  const labId = requiredString(row, "labId", { maxLength: 120 });
  const deviceId = requiredString(row, "deviceId", { maxLength: 120 });
  const revision = requiredString(row, "revision", { maxLength: 64 });
  if (!/^[a-f0-9]{64}$/.test(revision)) throw new ValidationError("Invalid Proxmox sync revision.");
  const observedAt = ensureIsoDate(requiredString(row, "observedAt", { maxLength: 80 }), "observedAt");
  const missingSince = row.missingSince == null ? null
    : ensureIsoDate(requiredString(row, "missingSince", { maxLength: 80 }), "missingSince");
  const sourceId = row.sourceId ?? null;
  const sourceKey = row.sourceKey ?? null;
  if (sourceId !== null || sourceKey !== null || missingSince) {
    const guest = typeof sourceKey === "string" ? /^(?:qemu|lxc):([1-9]\d{2,8}):([a-z0-9]{20}):([1-9]\d{0,15})$/.exec(sourceKey) : null;
    if (!isProxmoxIdentity(sourceId) || typeof sourceKey !== "string" ||
        (!/^host:[a-z0-9][a-z0-9.-]{0,119}$/i.test(sourceKey) &&
        !(guest && isProxmoxRegistrationTime(Number(guest[3]))))) {
      throw new ValidationError("Invalid Proxmox sync source.");
    }
  }
  const changes = parseProxmoxFieldChanges(row.changes);
  if (missingSince && changes.length) throw new ValidationError("A missing Proxmox device cannot have pending changes.");
  return {
    connectionId, labId, deviceId, revision,
    sourceId: sourceId as string | null, sourceKey: sourceKey as string | null, observedAt, missingSince,
    changes: JSON.stringify(changes), dismissedChanges: JSON.stringify(parseProxmoxFieldChanges(row.dismissedChanges)),
  };
}

export function validateStoredProxmoxSyncRecords(database: Database.Database) {
  const rows = database.prepare(`
    SELECT r.*, d.labId AS deviceLab, d.deviceType, c.provider
    FROM proxmoxSyncRecords r LEFT JOIN devices d ON d.id = r.deviceId
    LEFT JOIN integrationConnections c ON c.id = r.connectionId
  `).all() as Record<string, unknown>[];
  if (!rows.length) return;
  const settings = database.prepare("SELECT value FROM appSettings WHERE key = 'deviceTypes'").get() as { value: string } | undefined;
  const custom = parseCustomDeviceTypes(settings ? JSON.parse(settings.value)?.custom : null);
  const parents = new Map([...BUILT_IN_DEVICE_TYPES, ...custom].map(type => [
    type.id, "parentType" in type ? type.parentType : null,
  ]));
  const sourceBaseTypes = new Map([["host", "server"], ["qemu", "vm"], ["lxc", "container"]]);
  for (const row of rows) {
    const record = parseStoredProxmoxSyncRecord(row);
    const deviceType = typeof row.deviceType === "string" ? deviceTypeBaseFromParents(row.deviceType, parents) : "";
    const sourceType = record.sourceKey?.split(":", 1)[0];
    const compatibleDevice = sourceType ? sourceBaseTypes.get(sourceType) === deviceType
      : deviceType === "server" || deviceType === "vm" || deviceType === "container";
    if (record.labId !== row.deviceLab || row.provider !== "proxmox" || !compatibleDevice) {
      throw new ValidationError("Invalid Proxmox sync record scope.");
    }
    if (record.changes !== row.changes || record.dismissedChanges !== row.dismissedChanges) {
      throw new ValidationError("Proxmox sync change data is not normalized.");
    }
  }
}
