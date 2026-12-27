import type Database from "better-sqlite3";

export const AVAILABILITY_COLUMNS = {
  availabilityPolicy: ["labId", "retentionDays", "notifyInventory", "lastPrunedAt", "prunedCount"],
  availabilityMaintenance: ["labId", "deviceId", "startsAt", "endsAt"],
  availabilityEvents: ["sequence", "id", "labId", "deviceId", "monitorId", "kind", "source", "label",
    "beforeValue", "afterValue", "ipAddress", "macAddress", "vlanId", "ssidId", "occurredAt",
    "firstSeen", "lastSeen", "suppressed", "notificationState"],
  monitorAvailability: ["labId", "monitorId", "hour", "upCount", "downCount", "unknownCount", "downMs",
    "lastCheckedAt", "lastResult"],
  deviceAvailability: ["labId", "deviceId", "hour", "upCount", "downCount", "unknownCount", "downMs",
    "lastCheckedAt", "lastResult"],
  discoveryPresence: ["labId", "cidr", "source", "identity", "deviceId", "ipAddress", "macAddress",
    "vlanId", "ssidId", "firstSeen", "lastSeen", "lastScannedAt", "misses"],
} as const;

export const NEIGHBOR_INTERFACE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,14}$/;
const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

// device, lab and at are SQL expressions supplied only by the statements below.
export function suppressionSql(device: string, lab: string, at: string) {
  return `EXISTS (
    SELECT 1 FROM devices subject
    JOIN devices host ON host.id IN (subject.id, subject.parentDeviceId) AND host.labId = subject.labId
    LEFT JOIN availabilityMaintenance w ON w.deviceId = host.id AND w.labId = host.labId
    WHERE subject.id = ${device} AND subject.labId = ${lab}
      AND (host.status = 'maintenance' OR (w.startsAt <= ${at} AND w.endsAt > ${at}))
  )`;
}

// Keep inventory writes and their history atomic across imports, API and MCP.
function inventoryTrigger(name: string, clause: string, device: string, kind: string,
  before = "NULL", after = "NULL", vlan = "NULL", ssid = "NULL") {
  return `CREATE TRIGGER availability_${name} ${clause} BEGIN
    INSERT INTO availabilityEvents (id, labId, deviceId, kind, source, label, beforeValue, afterValue,
      ipAddress, macAddress, vlanId, ssidId, occurredAt, lastSeen)
    SELECT lower(hex(randomblob(16))), d.labId, d.id, '${kind}', 'inventory', d.hostname,
      ${before}, ${after}, d.managementIp, d.macAddress, ${vlan}, ${ssid}, ${now}, d.lastSeen
    FROM devices d JOIN labs l ON l.id=d.labId WHERE d.id=${device};
  END;`;
}

function rollupSchema(subject: "device" | "monitor") {
  return `
  CREATE TABLE ${subject}Availability (
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    ${subject}Id TEXT NOT NULL REFERENCES ${subject === "device" ? "devices" : "deviceMonitors"}(id) ON DELETE CASCADE,
    hour TEXT NOT NULL, upCount INTEGER NOT NULL CHECK(upCount>=0),
    downCount INTEGER NOT NULL CHECK(downCount>=0), unknownCount INTEGER NOT NULL CHECK(unknownCount>=0),
    downMs INTEGER NOT NULL CHECK(downMs BETWEEN 0 AND 3600000),
    lastCheckedAt TEXT NOT NULL, lastResult TEXT NOT NULL CHECK(lastResult IN ('online','offline','unknown','degraded')),
    PRIMARY KEY(${subject}Id,hour)
  ) STRICT;
  CREATE INDEX availability_${subject}_hours ON ${subject}Availability(labId,hour);
  `;
}

export const AVAILABILITY_SCHEMA = `
  ALTER TABLE discoveryScanSchedules ADD COLUMN neighborInterface TEXT
    CHECK(neighborInterface IS NULL OR (length(neighborInterface) BETWEEN 1 AND 15
      AND neighborInterface GLOB '[a-zA-Z0-9]*' AND neighborInterface NOT GLOB '*[^a-zA-Z0-9_.:-]*'));
  CREATE TABLE availabilityPolicy (
    labId TEXT PRIMARY KEY REFERENCES labs(id) ON DELETE CASCADE,
    retentionDays INTEGER NOT NULL DEFAULT 30 CHECK(retentionDays BETWEEN 1 AND 90),
    notifyInventory INTEGER NOT NULL DEFAULT 0 CHECK(notifyInventory IN (0,1)),
    lastPrunedAt TEXT, prunedCount INTEGER NOT NULL DEFAULT 0 CHECK(prunedCount >= 0)
  ) STRICT;
  CREATE TABLE availabilityMaintenance (
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    deviceId TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    startsAt TEXT NOT NULL, endsAt TEXT NOT NULL CHECK(endsAt > startsAt)
  ) STRICT;
  -- Historical identities outlive inventory removal, never the owning lab.
  CREATE TABLE availabilityEvents (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE, labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    deviceId TEXT, monitorId TEXT, kind TEXT NOT NULL, source TEXT NOT NULL, label TEXT NOT NULL,
    beforeValue TEXT, afterValue TEXT, ipAddress TEXT, macAddress TEXT, vlanId TEXT, ssidId TEXT,
    occurredAt TEXT NOT NULL, firstSeen TEXT, lastSeen TEXT,
    suppressed INTEGER NOT NULL DEFAULT 0 CHECK(suppressed IN (0,1)),
    notificationState TEXT NOT NULL DEFAULT 'skipped'
      CHECK(notificationState IN ('pending','delivered','skipped','failed'))
  ) STRICT;
  CREATE INDEX availability_lab ON availabilityEvents(labId,sequence DESC);
  CREATE INDEX availability_device ON availabilityEvents(labId,deviceId,sequence DESC);
  CREATE INDEX availability_time ON availabilityEvents(labId,occurredAt);
  CREATE INDEX availability_delivery ON availabilityEvents(sequence) WHERE notificationState='pending';
  ${rollupSchema("device")}
  ${rollupSchema("monitor")}
  CREATE TABLE discoveryPresence (
    labId TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE, cidr TEXT NOT NULL, source TEXT NOT NULL,
    identity TEXT NOT NULL, deviceId TEXT REFERENCES devices(id) ON DELETE SET NULL,
    ipAddress TEXT NOT NULL, macAddress TEXT, vlanId TEXT, ssidId TEXT,
    firstSeen TEXT NOT NULL, lastSeen TEXT NOT NULL, lastScannedAt TEXT NOT NULL,
    misses INTEGER NOT NULL CHECK(misses BETWEEN 0 AND 2),
    PRIMARY KEY(labId,cidr,source,identity)
  ) STRICT;
  CREATE INDEX availability_presence_device ON discoveryPresence(labId,deviceId);
  CREATE TRIGGER availability_event AFTER INSERT ON availabilityEvents
    WHEN NEW.notificationState='skipped'
    BEGIN
      UPDATE availabilityEvents SET
        suppressed = ${suppressionSql("NEW.deviceId", "NEW.labId", "NEW.occurredAt")},
        notificationState = CASE WHEN NEW.source <> 'monitor' AND
          (SELECT notifyInventory FROM availabilityPolicy WHERE labId=NEW.labId)=1 AND
          (SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$.enabled') END
            FROM appSettings WHERE key='alertSettings')=1
          THEN 'pending' ELSE 'skipped' END
        WHERE sequence=NEW.sequence;
      UPDATE availabilityEvents SET notificationState='skipped' WHERE sequence=NEW.sequence AND suppressed=1;
    END;
  ${inventoryTrigger("created", "AFTER INSERT ON devices", "NEW.id", "device.discovered", "NULL", "NEW.deviceType")}
  ${inventoryTrigger("removed", "BEFORE DELETE ON devices", "OLD.id", "device.removed", "OLD.deviceType")}
  ${inventoryTrigger("ip", "AFTER UPDATE OF managementIp ON devices WHEN OLD.managementIp IS NOT NEW.managementIp",
    "NEW.id", "ip.changed", "OLD.managementIp", "NEW.managementIp")}
  ${inventoryTrigger("vlan", "AFTER UPDATE OF vlanId ON ports WHEN OLD.vlanId IS NOT NEW.vlanId",
    "NEW.deviceId", "vlan.changed", "OLD.vlanId", "NEW.vlanId", "NEW.vlanId")}
  ${inventoryTrigger("ssid", "AFTER UPDATE OF ssidId ON wifiClientAssociations WHEN OLD.ssidId IS NOT NEW.ssidId",
    "NEW.clientDeviceId", "ssid.changed", "OLD.ssidId", "NEW.ssidId", "NULL", "NEW.ssidId")}
  ${inventoryTrigger("associated", "AFTER INSERT ON wifiClientAssociations WHEN NEW.ssidId IS NOT NULL",
    "NEW.clientDeviceId", "ssid.changed", "NULL", "NEW.ssidId", "NULL", "NEW.ssidId")}
  ${inventoryTrigger("disassociated", "AFTER DELETE ON wifiClientAssociations WHEN OLD.ssidId IS NOT NULL",
    "OLD.clientDeviceId", "ssid.changed", "OLD.ssidId")}
  ${inventoryTrigger("docker", "AFTER UPDATE OF state ON dockerContainerLinks WHEN NEW.state='missing' AND OLD.state<>'missing'",
    "NEW.deviceId", "container.missing", "OLD.state", "NEW.state")}
  ${inventoryTrigger("guest", "AFTER UPDATE OF missingSince ON proxmoxSyncRecords WHEN OLD.missingSince IS NULL AND NEW.missingSince IS NOT NULL",
    "NEW.deviceId", "guest.missing")}
  CREATE TRIGGER availability_move AFTER UPDATE OF labId ON devices WHEN NEW.labId <> OLD.labId BEGIN
    DELETE FROM availabilityMaintenance WHERE deviceId=NEW.id;
    DELETE FROM deviceAvailability WHERE deviceId=NEW.id;
    DELETE FROM monitorAvailability WHERE monitorId IN (SELECT id FROM deviceMonitors WHERE deviceId=NEW.id);
    UPDATE discoveryPresence SET deviceId=NULL WHERE deviceId=NEW.id;
  END;
`;

export function validAvailabilityScope(database: Database.Database) {
  const triggers = new Set((database.prepare(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'availability_*'",
  ).all() as { name: string }[]).map(row => row.name));
  if (["event", "created", "removed", "ip", "vlan", "ssid", "associated", "disassociated",
    "docker", "guest", "move"].some(name => !triggers.has("availability_" + name))) return false;
  return !database.prepare(`
    SELECT 1 FROM availabilityMaintenance w LEFT JOIN devices d ON d.id=w.deviceId
      WHERE d.labId IS NOT w.labId
        OR strftime('%Y-%m-%dT%H:%M:%fZ',w.startsAt) IS NOT w.startsAt
        OR strftime('%Y-%m-%dT%H:%M:%fZ',w.endsAt) IS NOT w.endsAt
        OR julianday(w.endsAt)-julianday(w.startsAt)>90
    UNION ALL SELECT 1 FROM deviceAvailability h LEFT JOIN devices d ON d.id=h.deviceId
      WHERE d.labId IS NOT h.labId OR strftime('%Y-%m-%dT%H:00:00.000Z',h.lastCheckedAt) IS NOT h.hour
        OR strftime('%Y-%m-%dT%H:%M:%fZ',h.lastCheckedAt) IS NOT h.lastCheckedAt
    UNION ALL SELECT 1 FROM monitorAvailability h LEFT JOIN deviceMonitors m ON m.id=h.monitorId
      LEFT JOIN devices d ON d.id=m.deviceId WHERE d.labId IS NOT h.labId OR strftime('%Y-%m-%dT%H:00:00.000Z',h.lastCheckedAt) IS NOT h.hour
        OR strftime('%Y-%m-%dT%H:%M:%fZ',h.lastCheckedAt) IS NOT h.lastCheckedAt
    UNION ALL SELECT 1 FROM discoveryPresence p LEFT JOIN devices d ON d.id=p.deviceId
      WHERE (p.deviceId IS NOT NULL AND d.labId IS NOT p.labId) OR p.firstSeen>p.lastSeen OR p.lastSeen>p.lastScannedAt
        OR strftime('%Y-%m-%dT%H:%M:%fZ',p.firstSeen) IS NOT p.firstSeen
        OR strftime('%Y-%m-%dT%H:%M:%fZ',p.lastSeen) IS NOT p.lastSeen
        OR strftime('%Y-%m-%dT%H:%M:%fZ',p.lastScannedAt) IS NOT p.lastScannedAt
    UNION ALL SELECT 1 FROM availabilityEvents e WHERE
      strftime('%Y-%m-%dT%H:%M:%fZ',e.occurredAt) IS NOT e.occurredAt OR e.sequence NOT BETWEEN 1 AND 9007199254740991
      OR (e.notificationState='pending' AND (e.suppressed=1 OR e.source='monitor'))
    UNION ALL SELECT 1 FROM availabilityPolicy WHERE retentionDays NOT BETWEEN 1 AND 90
    LIMIT 1
  `).get() && (database.prepare("SELECT neighborInterface FROM discoveryScanSchedules WHERE neighborInterface IS NOT NULL")
    .all() as { neighborInterface: string }[]).every(({ neighborInterface }) => NEIGHBOR_INTERFACE.test(neighborInterface));
}
