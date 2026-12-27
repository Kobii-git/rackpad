import { db } from "../../db.js";
import { gwnWireless, type GwnWireless } from "./gwn-model.js";

export function storeGwnWireless(connectionId: string, observedAt: string, snapshot: GwnWireless) {
  db.prepare(`INSERT INTO gwnWireless (connectionId,observedAt,snapshot) VALUES (?,?,?)
    ON CONFLICT(connectionId) DO UPDATE SET observedAt=excluded.observedAt,snapshot=excluded.snapshot
    WHERE excluded.observedAt>gwnWireless.observedAt`).run(connectionId, observedAt,
      JSON.stringify(gwnWireless.parse(snapshot)));
}

export function listGwnWireless(labId: string) {
  const rows = db.prepare(`SELECT c.id AS connectionId,c.name,w.observedAt,w.snapshot FROM gwnWireless w
    JOIN integrationConnections c ON c.id=w.connectionId WHERE c.labId=? AND c.provider='gwn'
      AND c.enabled=1 AND c.syncWifi=1 ORDER BY c.name,c.id`).all(labId) as
      { connectionId: string; name: string; observedAt: string; snapshot: string }[];
  return rows.map(({ snapshot, ...owner }) => ({ ...owner, ...gwnWireless.parse(JSON.parse(snapshot)) }));
}
