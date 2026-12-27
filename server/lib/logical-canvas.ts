import type Database from "better-sqlite3";
import { ValidationError } from "./validation.js";

// A position belongs to exactly one inventory row. Its lab is always the
// current owner's lab, including after inventory edits or a restore.
export const canvasOwners = {
  device: { table: "devices", column: "deviceId" },
  vlan: { table: "vlans", column: "vlanId" },
  ssid: { table: "wifiSsids", column: "ssidId" },
} as const;

type Row = Record<string, unknown>;

export function validateCanvasPositions(
  rows: Row[],
  inventory: Record<"devices" | "vlans" | "wifiSsids", Row[]>,
) {
  const ids = {
    devices: new Set(inventory.devices.map(row => row.id)),
    vlans: new Set(inventory.vlans.map(row => row.id)),
    wifiSsids: new Set(inventory.wifiSsids.map(row => row.id)),
  };
  const seen = new Set<string>();
  for (const row of rows) {
    const owners = Object.values(canvasOwners).filter(({ column }) => row[column] != null);
    const [owner] = owners;
    const id = owner && row[owner.column];
    if (!owner || owners.length !== 1 || typeof id !== "string" || !id ||
      !ids[owner.table].has(id) || seen.has(`${owner.column}:${id}`) ||
      ![row.x, row.y].every(value => typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 1_000_000)) {
      throw new ValidationError("Invalid logical canvas position or owner.", 422, "BACKUP_INTEGRITY_INVALID");
    }
    seen.add(`${owner.column}:${id}`);
  }
}

export function validateStoredCanvas(database: Database.Database) {
  for (const { column, table } of Object.values(canvasOwners)) {
    const cascade = database.prepare(`
      SELECT 1 FROM pragma_foreign_key_list('logicalCanvasPositions')
      WHERE "from" = ? AND "table" = ? AND "to" = 'id' AND on_delete = 'CASCADE'
    `).get(column, table);
    const unique = database.prepare(`
      SELECT 1 FROM pragma_index_list('logicalCanvasPositions') AS i
      WHERE i."unique" = 1 AND i.partial = 0 AND
        (SELECT group_concat(name) FROM pragma_index_info(i.name)) = ?
    `).get(column);
    if (!cascade || !unique) throw new Error("Missing logical canvas ownership constraints.");
  }
  validateCanvasPositions(
    database.prepare("SELECT * FROM logicalCanvasPositions").all() as Row[],
    {
      devices: database.prepare("SELECT id FROM devices").all() as Row[],
      vlans: database.prepare("SELECT id FROM vlans").all() as Row[],
      wifiSsids: database.prepare("SELECT id FROM wifiSsids").all() as Row[],
    },
  );
}
