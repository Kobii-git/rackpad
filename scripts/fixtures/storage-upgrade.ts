import { DOWNGRADE_TO_70 } from "../../server/tests/helpers/legacy-schema.js";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
// Only start-e2e's freshly owned temporary database can be used by this fixture.
const file = process.env.DATABASE_PATH ?? "";
assert.equal(path.basename(file), "test.db");
assert.match(path.basename(path.dirname(file)), /^rackpad-e2e-/);
assert.equal(
  realpathSync(path.dirname(path.dirname(file))),
  realpathSync(os.tmpdir()),
);
const { db } = await import("../../server/db.js");
try {
  // Remove the later health schema as well: this fixture must reconstruct
  // schema 50 rather than merely lowering its version marker.
  const connectionColumns = db.prepare("PRAGMA table_info(integrationConnections)").all() as {name: string}[];
  if (connectionColumns.some(row => row.name === "healthPollingEnabled")) {
    db.exec(`
      DROP TRIGGER external_binding_delete;
      DROP TRIGGER external_binding_update;
      DROP TRIGGER external_binding_detach;
      DROP TRIGGER external_device_lab;
      DROP TABLE externalMonitorMappings;
      DROP TABLE integrationRecordBindings;
      DROP TABLE integrationLatestReadings;
      ALTER TABLE integrationConnections DROP COLUMN healthPollingEnabled;
      ALTER TABLE integrationConnections DROP COLUMN healthIntervalSeconds;
      ALTER TABLE integrationConnections DROP COLUMN healthLastCheckedAt;
      ALTER TABLE integrationConnections DROP COLUMN healthLastError;
    `);
  }
  if (connectionColumns.some(row => row.name === "options")) db.exec("ALTER TABLE integrationConnections DROP COLUMN options");
  // Reconstruct schema 50 exactly as the migration suite does, before creating
  // any stack data. The application under test must actually run migration 51.
  db.exec(`
    ${DOWNGRADE_TO_70}ALTER TABLE dockerContainerLinks DROP COLUMN stackName; ALTER TABLE dockerContainerLinks DROP COLUMN stackKind; DROP TRIGGER docker_auto_import_host_lab_change; ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId; DROP TRIGGER proxmox_sync_record_device_change; DROP TABLE proxmoxSyncRecords;
    ALTER TABLE deviceMonitors DROP COLUMN observedLinkSpeedMbps;
    DROP TRIGGER proxmox_observation_device_change; DROP TABLE proxmoxObservations; DROP TRIGGER vlan_segment_insert; DROP TRIGGER vlan_segment_update; DROP INDEX idx_vlans_segment_vlanId; DROP INDEX idx_vlans_lab_vlanId; ALTER TABLE vlans DROP COLUMN segmentId; CREATE UNIQUE INDEX idx_vlans_lab_vlanId ON vlans(labId, vlanId); DROP TABLE networkSegments; DROP TABLE documentationAttachments; DROP INDEX idx_ip_discovery_exclusions;
    ALTER TABLE ipAssignments DROP COLUMN skipDiscovery;
    ALTER TABLE ports DROP COLUMN mtu;
    DROP TRIGGER floorplan_background_revision; DROP TRIGGER floorplan_marker_insert; DROP TRIGGER floorplan_marker_update; DROP TRIGGER floorplan_marker_delete; DROP TRIGGER floorplan_device_room; DROP TRIGGER floorplan_rack_room; DROP TABLE roomFloorplanMarkers; DROP TABLE roomFloorplans; DROP TRIGGER device_reference_immutable; DROP TRIGGER cable_reference_immutable; DROP INDEX idx_devices_publicReference; DROP INDEX idx_portLinks_publicReference; ALTER TABLE devices DROP COLUMN publicReference; ALTER TABLE portLinks DROP COLUMN publicReference; ALTER TABLE auditLog DROP COLUMN labIds; DROP INDEX IF EXISTS idx_auditLog_entity; ALTER TABLE deviceMonitors DROP COLUMN lastAlertAttemptAt; ALTER TABLE deviceMonitors DROP COLUMN pendingAlertAt; ALTER TABLE deviceMonitors DROP COLUMN pendingAlertKind; ALTER TABLE deviceServices DROP COLUMN transportProtocol; ALTER TABLE deviceServices DROP COLUMN networkPort; ALTER TABLE rooms DROP COLUMN headerColor; ALTER TABLE racks DROP COLUMN headerColor; ALTER TABLE devices DROP COLUMN labelPosition;
    DROP TRIGGER cable_guide_device_delete;
    DROP TRIGGER cable_guide_device_room;
    DROP TRIGGER cable_guide_rack_room;
    ALTER TABLE portLinks DROP COLUMN routeMode;
    ALTER TABLE portLinks DROP COLUMN routeGuides;
    DROP TRIGGER ports_stack_owner_insert;
    DROP TRIGGER ports_stack_owner_update;
    DROP TRIGGER stack_member_device_immutable;
    DROP TRIGGER stack_device_delete;
    DROP TRIGGER stack_type_guard;
    DROP TRIGGER stack_height_guard;
    DROP INDEX idx_ports_stack_member;
    ALTER TABLE ports DROP COLUMN stackMemberId;
    DROP TABLE deviceStackMemberLayouts;
    DROP TABLE deviceStackMemberMacs;
    DROP TABLE deviceStackMembers;
    DROP TABLE mcpTokens;
    UPDATE schemaVersion SET version = 50;
  `);
  const sections = [
    {
      name: "Existing bays",
      face: "front",
      layout: "grid",
      columns: 2,
      slots: [
        {
          name: "Existing bay 1",
          slotType: "3.5",
          position: 1,
          row: 1,
          column: 1,
        },
        {
          name: "Existing bay 2",
          slotType: "3.5",
          position: 2,
          row: 1,
          column: 2,
        },
      ],
    },
  ];
  db.prepare(
    "INSERT INTO driveBayTemplates (id,name,description,deviceTypes,sections,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?)",
  ).run(
    "storage-upgrade-template",
    "Pre-upgrade storage",
    "Preserved schema-50 template",
    JSON.stringify(["storage"]),
    JSON.stringify(sections),
    "2026-01-01",
    "2026-01-01",
  );
  assert.equal(
    (
      db.prepare("SELECT version FROM schemaVersion").get() as {
        version: number;
      }
    ).version,
    50,
  );
} finally {
  db.close();
}
