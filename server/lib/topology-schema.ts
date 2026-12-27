import type Database from "better-sqlite3";
import { ValidationError } from "./validation.js";

const clearOccupied = `
  DELETE FROM topologyEvidence WHERE dismissed = 0 AND
    (fromPortId IN (NEW.fromPortId, NEW.toPortId) OR peerPortId IN (NEW.fromPortId, NEW.toPortId));
`;

export const TOPOLOGY_SCHEMA = `
  CREATE TABLE topologyExclusions (
    portId TEXT PRIMARY KEY NOT NULL REFERENCES ports(id) ON DELETE CASCADE
  );
  CREATE TABLE topologyEvidence (
    id TEXT PRIMARY KEY NOT NULL,
    fromPortId TEXT NOT NULL REFERENCES ports(id) ON DELETE CASCADE,
    peerDeviceId TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    peerPortId TEXT REFERENCES ports(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('LLDP','CDP','FDB')),
    observedAt TEXT NOT NULL,
    dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0,1)),
    CHECK (peerPortId IS NOT NULL OR source = 'FDB')
  );
  CREATE UNIQUE INDEX topology_identity ON topologyEvidence
    (fromPortId, peerDeviceId, COALESCE(peerPortId,''), source);
  CREATE INDEX topology_peer ON topologyEvidence(peerDeviceId);
  CREATE INDEX topology_remote_port ON topologyEvidence(peerPortId);
  CREATE TRIGGER topology_link_insert AFTER INSERT ON portLinks BEGIN ${clearOccupied} END;
  CREATE TRIGGER topology_link_update AFTER UPDATE OF fromPortId, toPortId ON portLinks BEGIN ${clearOccupied} END;
  CREATE TRIGGER topology_port_update AFTER UPDATE OF deviceId, name, snmpIfIndex, macAddress, kind, portRole ON ports
    WHEN OLD.deviceId IS NOT NEW.deviceId OR OLD.name IS NOT NEW.name OR OLD.snmpIfIndex IS NOT NEW.snmpIfIndex
      OR OLD.macAddress IS NOT NEW.macAddress OR OLD.kind IS NOT NEW.kind OR OLD.portRole IS NOT NEW.portRole
    BEGIN
      DELETE FROM topologyEvidence WHERE (dismissed = 0 OR OLD.deviceId IS NOT NEW.deviceId)
        AND (fromPortId = OLD.id OR peerPortId = OLD.id);
    END;
  CREATE TRIGGER topology_device_update AFTER UPDATE OF labId, hostname, macAddress, managementIp, snmpCredentialId, deviceType, placement ON devices
    WHEN OLD.labId IS NOT NEW.labId OR OLD.hostname IS NOT NEW.hostname OR OLD.macAddress IS NOT NEW.macAddress
      OR OLD.managementIp IS NOT NEW.managementIp OR OLD.snmpCredentialId IS NOT NEW.snmpCredentialId
      OR OLD.deviceType IS NOT NEW.deviceType OR OLD.placement IS NOT NEW.placement
    BEGIN
      DELETE FROM topologyEvidence WHERE (dismissed = 0 OR OLD.labId IS NOT NEW.labId)
        AND (peerDeviceId = OLD.id OR fromPortId IN (SELECT id FROM ports WHERE deviceId = OLD.id));
    END;
`;

export function validateStoredTopology(database: Database.Database) {
  const inconsistent = database.prepare(`
    SELECT 1 FROM topologyEvidence e
    LEFT JOIN ports p ON p.id = e.fromPortId
    LEFT JOIN devices d ON d.id = p.deviceId
    LEFT JOIN devices peer ON peer.id = e.peerDeviceId
    LEFT JOIN ports q ON q.id = e.peerPortId
    WHERE d.id IS NULL OR peer.id IS NULL OR d.labId != peer.labId OR d.id = peer.id
      OR (e.peerPortId IS NOT NULL AND q.deviceId IS NOT e.peerDeviceId)
      OR (e.peerPortId IS NULL AND e.source != 'FDB')
      OR e.source IS NULL OR e.source NOT IN ('LLDP','CDP','FDB') OR e.dismissed IS NULL OR e.dismissed NOT IN (0,1)
      OR e.id IS NULL OR length(e.id) NOT BETWEEN 1 AND 80 OR e.observedAt IS NULL
      OR strftime('%Y-%m-%dT%H:%M:%fZ', e.observedAt) IS NOT e.observedAt
    UNION ALL SELECT 1 FROM topologyExclusions x LEFT JOIN ports p ON p.id = x.portId WHERE p.id IS NULL
    LIMIT 1
  `).get();
  const triggers = database.prepare(`
    SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (
      'topology_link_insert','topology_link_update','topology_device_update','topology_port_update'
    )
  `).pluck().get();
  if (inconsistent || triggers !== 4) {
    throw new ValidationError("Invalid topology evidence or owner.", 422, "BACKUP_INTEGRITY_INVALID");
  }
}
