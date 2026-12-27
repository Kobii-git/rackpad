import { DOWNGRADE_TO_70 } from "./helpers/legacy-schema.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { validateRackpadSqliteDatabase } from "../lib/native-backup-validation.js";
import { CURRENT_SCHEMA_VERSION } from "../schema-version.js";

test("schema 54 presentation upgrade preserves inventory and native recovery", () => {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), "rackpad-presentation-migration-"),
  );
  const file = path.join(directory, "fixture.db");
  const migrate = () =>
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        "const {db} = await import('./server/db.ts'); db.close();",
      ],
      {
        env: {
          ...process.env,
          DATABASE_PATH: file,
          NODE_ENV: "test",
          RACKPAD_SECRET_KEY: "synthetic-migration-key",
        },
        stdio: "pipe",
      },
    );
  try {
    migrate();
    const legacy = new Database(file);
    legacy.prepare("UPDATE schemaVersion SET version=54").run();
    assert.throws(
      () => validateRackpadSqliteDatabase(legacy, "Forged fixture"),
      /inconsistent legacy presentation/,
    );
    legacy.exec(DOWNGRADE_TO_70 + "ALTER TABLE dockerContainerLinks DROP COLUMN stackName; ALTER TABLE dockerContainerLinks DROP COLUMN stackKind; DROP TRIGGER docker_auto_import_host_lab_change; ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId; DROP TRIGGER proxmox_sync_record_device_change; DROP TABLE proxmoxSyncRecords; ALTER TABLE deviceMonitors DROP COLUMN observedLinkSpeedMbps;");
    legacy.exec(`DROP TRIGGER proxmox_observation_device_change; DROP TABLE proxmoxObservations; DROP TRIGGER vlan_segment_insert; DROP TRIGGER vlan_segment_update; DROP INDEX idx_vlans_segment_vlanId; DROP INDEX idx_vlans_lab_vlanId; ALTER TABLE vlans DROP COLUMN segmentId; CREATE UNIQUE INDEX idx_vlans_lab_vlanId ON vlans(labId, vlanId); DROP TABLE networkSegments; DROP TABLE documentationAttachments; DROP INDEX idx_ip_discovery_exclusions; ALTER TABLE ipAssignments DROP COLUMN skipDiscovery; ALTER TABLE ports DROP COLUMN mtu; ALTER TABLE integrationConnections DROP COLUMN options; DROP TRIGGER external_binding_delete; DROP TRIGGER external_binding_update; DROP TRIGGER external_binding_detach; DROP TRIGGER external_device_lab; DROP TABLE externalMonitorMappings; DROP TABLE integrationRecordBindings; DROP TABLE integrationLatestReadings; ALTER TABLE integrationConnections DROP COLUMN healthPollingEnabled; ALTER TABLE integrationConnections DROP COLUMN healthIntervalSeconds; ALTER TABLE integrationConnections DROP COLUMN healthLastCheckedAt; ALTER TABLE integrationConnections DROP COLUMN healthLastError; DROP TRIGGER floorplan_background_revision; DROP TRIGGER floorplan_marker_insert; DROP TRIGGER floorplan_marker_update; DROP TRIGGER floorplan_marker_delete; DROP TRIGGER floorplan_device_room; DROP TRIGGER floorplan_rack_room; DROP TABLE roomFloorplanMarkers; DROP TABLE roomFloorplans; DROP TRIGGER device_reference_immutable; DROP TRIGGER cable_reference_immutable; DROP INDEX idx_devices_publicReference; DROP INDEX idx_portLinks_publicReference; ALTER TABLE devices DROP COLUMN publicReference; ALTER TABLE portLinks DROP COLUMN publicReference; ALTER TABLE auditLog DROP COLUMN labIds; DROP INDEX IF EXISTS idx_auditLog_entity; ALTER TABLE deviceMonitors DROP COLUMN lastAlertAttemptAt; ALTER TABLE deviceMonitors DROP COLUMN pendingAlertAt; ALTER TABLE deviceMonitors DROP COLUMN pendingAlertKind; ALTER TABLE deviceServices DROP COLUMN transportProtocol; ALTER TABLE deviceServices DROP COLUMN networkPort; ALTER TABLE rooms DROP COLUMN headerColor;
      ALTER TABLE racks DROP COLUMN headerColor;
      ALTER TABLE devices DROP COLUMN labelPosition;
      UPDATE schemaVersion SET version=54;
      INSERT INTO labs(id,name) VALUES ('lab','Lab');
      INSERT INTO rooms(id,labId,name) VALUES ('room','lab','Room');
      INSERT INTO racks(id,labId,name,totalU,roomId) VALUES ('rack','lab','Rack',12,'room');
      INSERT INTO devices(id,labId,hostname,deviceType) VALUES ('device','lab','Device','server');`);
    assert.equal(validateRackpadSqliteDatabase(legacy, "Legacy fixture"), 54);
    const before = legacy.prepare("SELECT * FROM devices").get() as Record<
      string,
      unknown
    >;
    legacy.exec(
      "CREATE TRIGGER fail_presentation_migration BEFORE UPDATE ON schemaVersion WHEN NEW.version=55 BEGIN SELECT RAISE(ABORT,'synthetic migration failure'); END",
    );
    legacy.close();
    assert.throws(migrate);
    const failed = new Database(file);
    try {
      assert.deepEqual(
        failed.prepare("SELECT version FROM schemaVersion").get(),
        { version: 54 },
      );
      assert.deepEqual(failed.prepare("SELECT * FROM devices").get(), before);
      for (const [table, field] of [
        ["rooms", "headerColor"],
        ["racks", "headerColor"],
        ["devices", "labelPosition"],
      ]) {
        const columns = failed
          .prepare(`PRAGMA table_info(${table})`)
          .all() as Array<{ name: string }>;
        assert.equal(
          columns.some((column) => column.name === field),
          false,
        );
      }
      failed.exec("DROP TRIGGER fail_presentation_migration");
    } finally {
      failed.close();
    }
    migrate();
    migrate();
    const database = new Database(file);
    try {
      assert.equal(
        validateRackpadSqliteDatabase(database, "Upgraded fixture"),
        CURRENT_SCHEMA_VERSION,
      );
      const after = database.prepare("SELECT * FROM devices").get() as Record<
        string,
        unknown
      >;
      for (const [key, value] of Object.entries(before))
        assert.deepEqual(after[key], value);
      assert.equal(after.labelPosition, "upper-right");
      assert.deepEqual(
        database.prepare("SELECT headerColor FROM rooms").get(),
        { headerColor: null },
      );
      assert.deepEqual(
        database.prepare("SELECT headerColor FROM racks").get(),
        { headerColor: null },
      );
      database.exec(
        "UPDATE rooms SET headerColor='#123456'; UPDATE racks SET headerColor='#ffffff'; UPDATE devices SET labelPosition='upper-left';",
      );
      assert.equal(
        validateRackpadSqliteDatabase(database, "Colored fixture"),
        CURRENT_SCHEMA_VERSION,
      );
      assert.throws(
        () => database.exec("UPDATE rooms SET headerColor='red'"),
        /CHECK/,
      );
      assert.throws(
        () => database.exec("UPDATE devices SET labelPosition='bottom'"),
        /CHECK/,
      );
      database.pragma("ignore_check_constraints=ON");
      database.exec("UPDATE racks SET headerColor='red'");
      assert.throws(
        () => validateRackpadSqliteDatabase(database, "Invalid fixture"),
        /presentation/,
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
