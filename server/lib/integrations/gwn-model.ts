import type Database from "better-sqlite3";
import { z } from "zod";

const label = z.string().min(1).max(128);
const mac = z.string().regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
const channel = z.int().min(1).max(255).nullable();
const radio = z.strictObject({
  network: label, apMac: mac, name: label, channel, channel5g: channel,
});
const client = z.strictObject({
  network: label, mac, hostname: label.nullable(), ipAddress: z.ipv4().nullable(), ipv6: z.ipv6().nullable(),
  ssid: label, apMac: mac, vlanNumber: z.int().min(1).max(4094).nullable(),
  band: z.enum(["2.4 GHz", "5 GHz", "6 GHz"]).nullable(), channel, lastSeen: label.nullable(),
});
// Keep collection within the shared preview/apply limits. A truncated
// network must never look like a complete, successful observation.
export const GWN_LIMITS = { aps: 500, ssids: 200, clients: 5000 } as const;
export class GwnInventoryLimitError extends Error {
  constructor() {
    super("Select fewer GWN networks. A collection supports up to 500 APs, 200 SSIDs and 5,000 clients.");
  }
}
export const gwnWireless = z.strictObject({
  clients: z.array(client).max(GWN_LIMITS.clients), radios: z.array(radio).max(GWN_LIMITS.aps),
});
export type GwnWireless = z.infer<typeof gwnWireless>;

// A replaceable observation, never a source of manual Wi-Fi or DHCP ownership.
// The owner lab is always derived from the connection, never caller input.
export const GWN_SCHEMA = `
  CREATE TABLE gwnWireless (
    connectionId TEXT PRIMARY KEY NOT NULL REFERENCES integrationConnections(id) ON DELETE CASCADE,
    observedAt TEXT NOT NULL,
    snapshot TEXT NOT NULL CHECK (json_valid(snapshot) AND length(snapshot) <= 4194304)
  );
  CREATE TRIGGER gwn_source_change AFTER UPDATE OF labId,provider,baseUrl,authId,authSecretEnc,
    siteRef,scopeRefs,enabled,syncWifi,verifyTls ON integrationConnections
    WHEN OLD.labId IS NOT NEW.labId OR OLD.provider IS NOT NEW.provider OR OLD.baseUrl IS NOT NEW.baseUrl
      OR OLD.authId IS NOT NEW.authId OR OLD.authSecretEnc IS NOT NEW.authSecretEnc OR OLD.siteRef IS NOT NEW.siteRef
      OR OLD.scopeRefs IS NOT NEW.scopeRefs OR OLD.enabled IS NOT NEW.enabled OR OLD.syncWifi IS NOT NEW.syncWifi
      OR OLD.verifyTls IS NOT NEW.verifyTls
    BEGIN DELETE FROM gwnWireless WHERE connectionId=OLD.id; END;
`;

export function validGwnWireless(database: Database.Database) {
  try {
    if (!database.prepare(`SELECT 1 FROM sqlite_schema WHERE type='trigger'
      AND name='gwn_source_change' AND tbl_name='integrationConnections'`).get()) return false;
    const rows = database.prepare(`SELECT w.observedAt, w.snapshot, c.provider, c.enabled, c.syncWifi
      FROM gwnWireless w LEFT JOIN integrationConnections c ON c.id=w.connectionId`).iterate();
    for (const row of rows as Iterable<Record<string,unknown>>) {
      if (row.provider !== "gwn" || !row.enabled || !row.syncWifi ||
          !z.iso.datetime().safeParse(row.observedAt).success ||
          !gwnWireless.safeParse(JSON.parse(String(row.snapshot))).success) return false;
    }
    return true;
  } catch { return false; }
}

export function omitGwnCredentials(snapshot: Database.Database) {
  if (!snapshot.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gwnWireless'").get()) return;
  snapshot.exec("DELETE FROM gwnWireless; UPDATE integrationConnections SET authSecretEnc=NULL WHERE provider='gwn';");
}
