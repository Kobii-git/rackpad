import { DOWNGRADE_TO_70, DOWNGRADE_TO_73 } from "./helpers/legacy-schema.js";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  restoreNativeBackup,
  validateNativeRestoreDatabase,
} from "../cli/restore-native-backup.js";
import { CURRENT_SCHEMA_VERSION } from "../schema-version.js";
import { prepareProxmoxObservationInsert } from "../lib/integrations/proxmox-observation-model.js";

const schemaTemplateDirectory = temporaryRestoreDirectory();
const schemaTemplateFile = path.join(schemaTemplateDirectory, "template.db");
process.env.DATABASE_PATH = schemaTemplateFile;
const { db: schemaTemplateDatabase } = await import("../db.js");
schemaTemplateDatabase.exec("CREATE TABLE marker (value TEXT NOT NULL);");
schemaTemplateDatabase.close();

after(() => {
  rmSync(schemaTemplateDirectory, { recursive: true, force: true });
});

function fixture(
  file: string,
  value: string,
  version = CURRENT_SCHEMA_VERSION,
) {
  copyFileSync(schemaTemplateFile, file);
  const database = new Database(file);
  database
    .prepare(
      "UPDATE schemaVersion SET version = ?, updatedAt = ? WHERE id = 1",
    )
    .run(version, new Date().toISOString());
  database.prepare("INSERT INTO marker (value) VALUES (?)").run(value);
  database.close();
}

function marker(file: string) {
  const database = new Database(file, { readonly: true });
  try {
    return (
      database.prepare("SELECT value FROM marker").get() as { value: string }
    ).value;
  } finally {
    database.close();
  }
}

function temporaryRestoreDirectory() {
  return mkdtempSync(path.join(os.tmpdir(), "rackpad-native-restore-"));
}

test("offline native restore validates, preserves mode, and creates a safety snapshot", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  try {
    fixture(active, "before");
    fixture(source, "after");
    chmodSync(active, 0o640);

    const safety = await restoreNativeBackup({ source, active });

    assert.equal(marker(active), "after");
    assert.equal(statSync(active).mode & 0o777, 0o640);
    assert.equal(marker(safety), "before");
    assert.equal(statSync(safety).mode & 0o777, 0o640);
    validateNativeRestoreDatabase(safety);
    assert.equal(
      readdirSync(directory).some((name) => name.startsWith(".rackpad-")),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native recovery upgrades schema 73 documentation without replacing linked pages", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  try {
    fixture(active, "before");
    fixture(source, "schema 73", 73);
    const legacy = new Database(source);
    try {
      legacy.exec(`
        ${DOWNGRADE_TO_73}
        INSERT INTO labs (id,name) VALUES ('lab','Fixture');
        INSERT INTO devices (id,labId,hostname,deviceType) VALUES ('device','lab','core','switch');
        INSERT INTO documentationPages(id,labId,title,content,createdAt,updatedAt) VALUES ('page','lab','Manual','old','date','date');
        INSERT INTO documentationDeviceLinks(id,documentationPageId,deviceId,createdAt) VALUES ('link','page','device','date');
      `);
    } finally {
      legacy.close();
    }
    await restoreNativeBackup({ source, active });
    const upgrade = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import('./server/db.ts')"], {
      encoding: "utf8", env: { ...process.env, DATABASE_PATH: active },
    });
    assert.equal(upgrade.status, 0, upgrade.stderr);
    validateNativeRestoreDatabase(active);
    const db = new Database(active, { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT content,deviceId FROM documentationPages JOIN documentationDeviceLinks ON documentationPageId=documentationPages.id").get(),
        { content: "old", deviceId: "device" });
      assert.deepEqual(db.prepare("SELECT * FROM documentationPageMetadata").all(), []);
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native recovery preserves Proxmox observations and accepts a schema 65 snapshot for migration", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  const legacy = path.join(directory, "legacy.db");
  try {
    fixture(active, "before");
    fixture(source, "with Proxmox observations");
    const writer = new Database(source);
    try {
      writer.exec(`
        INSERT INTO labs (id, name) VALUES ('pve-lab', 'Fixture lab');
        INSERT INTO devices (id, labId, hostname, deviceType) VALUES ('vm-one', 'pve-lab', 'manual', 'vm');
        INSERT INTO integrationConnections (id, labId, provider, name, baseUrl, authKind, createdAt, updatedAt)
        VALUES ('pve-one', 'pve-lab', 'proxmox', 'Fixture connection', 'https://pve.example.test',
          'api-token', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z');
      `);
      prepareProxmoxObservationInsert(writer).run({
        id: "obs-one", connectionId: "pve-one", labId: "pve-lab", deviceId: "vm-one",
        sourceId: "aaaaaaaaaaaaaaaaaaaa", guestUid: "bbbbbbbbbbbbbbbbbbbb", registrationTime: 1_794_320_571_482,
        vmid: 101, guestName: "provider-name", node: "pve1", collectedAt: "2026-12-01T10:00:00.000Z",
        reviewReason: "guest-missing",
      });
    } finally {
      writer.close();
    }

    await restoreNativeBackup({ source, active });
    const restored = new Database(active, { readonly: true });
    try {
      assert.deepEqual(restored.prepare("SELECT guestName, node, reviewReason FROM proxmoxObservations").get(), {
        guestName: "provider-name", node: "pve1", reviewReason: "guest-missing",
      });
    } finally {
      restored.close();
    }

    fixture(legacy, "schema 65", 65);
    const legacyWriter = new Database(legacy);
    try {
      legacyWriter.exec(DOWNGRADE_TO_70 + "ALTER TABLE dockerContainerLinks DROP COLUMN stackName; ALTER TABLE dockerContainerLinks DROP COLUMN stackKind; DROP TRIGGER docker_auto_import_host_lab_change; ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId; DROP TRIGGER proxmox_sync_record_device_change; DROP TABLE proxmoxSyncRecords; ALTER TABLE deviceMonitors DROP COLUMN observedLinkSpeedMbps;");
      legacyWriter.exec("DROP TRIGGER proxmox_observation_device_change; DROP TABLE proxmoxObservations;");
    } finally {
      legacyWriter.close();
    }
    await restoreNativeBackup({ source: legacy, active });
    const upgraded = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import('./server/db.ts')"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_PATH: active },
    });
    assert.equal(upgraded.status, 0, upgraded.stderr);
    const migrated = new Database(active, { readonly: true });
    try {
      assert.deepEqual(migrated.prepare("SELECT version FROM schemaVersion").get(), { version: CURRENT_SCHEMA_VERSION });
      assert.deepEqual(migrated.prepare("SELECT * FROM proxmoxObservations").all(), []);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native recovery preserves Proxmox sync review and migrates schema 66", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  const legacy = path.join(directory, "legacy.db");
  const timestamp = "2026-12-01T10:00:00.000Z";
  try {
    fixture(active, "before");
    fixture(source, "with Proxmox sync reviews");
    const writer = new Database(source);
    writer.exec(`
      INSERT INTO labs (id, name) VALUES ('pve-lab', 'Fixture lab');
      INSERT INTO appSettings (key, value, updatedAt)
      VALUES ('deviceTypes', '{"custom":[{"id":"pve_hypervisor","parentType":"server"}]}', '${timestamp}');
      INSERT INTO devices (id, labId, hostname, deviceType) VALUES ('pve-node', 'pve-lab', 'pve1', 'pve_hypervisor');
      INSERT INTO integrationConnections (id, labId, provider, name, baseUrl, authKind, createdAt, updatedAt)
      VALUES ('pve-one', 'pve-lab', 'proxmox', 'Fixture connection', 'https://pve.example.test',
        'api-token', '${timestamp}', '${timestamp}');
    `);
    writer.prepare(`INSERT INTO proxmoxSyncRecords
      (connectionId, labId, deviceId, revision, sourceId, sourceKey, observedAt, missingSince)
      VALUES ('pve-one', 'pve-lab', 'pve-node', ?, ?, 'host:pve1', ?, ?)`)
      .run("a".repeat(64), "b".repeat(20), timestamp, timestamp);
    writer.close();

    await restoreNativeBackup({ source, active });
    const restored = new Database(active, { readonly: true });
    try {
      assert.deepEqual(restored.prepare("SELECT sourceKey, missingSince FROM proxmoxSyncRecords").get(), {
        sourceKey: "host:pve1", missingSince: timestamp,
      });
    } finally {
      restored.close();
    }

    const invalid = new Database(source);
    invalid.exec("UPDATE proxmoxSyncRecords SET sourceId = 'invalid'");
    invalid.close();
    await assert.rejects(restoreNativeBackup({ source, active }), /contains invalid Proxmox sync reviews/);
    assert.equal(marker(active), "with Proxmox sync reviews");

    const wrongType = new Database(source);
    wrongType.prepare("UPDATE proxmoxSyncRecords SET sourceId = ?, sourceKey = ?")
      .run("b".repeat(20), `qemu:100:${"c".repeat(20)}:1000`);
    wrongType.close();
    await assert.rejects(restoreNativeBackup({ source, active }), /contains invalid Proxmox sync reviews/);

    const whitespace = new Database(source);
    whitespace.exec("UPDATE proxmoxSyncRecords SET sourceKey = 'host:pve1', changes = ' [ ] '");
    whitespace.close();
    await assert.rejects(restoreNativeBackup({ source, active }), /contains invalid Proxmox sync reviews/);

    const missingConstraints = new Database(source);
    missingConstraints.exec(`
      CREATE TEMP TABLE reviewRows AS SELECT * FROM proxmoxSyncRecords;
      DROP TRIGGER proxmox_sync_record_device_change;
      DROP TABLE proxmoxSyncRecords;
      CREATE TABLE proxmoxSyncRecords AS SELECT * FROM reviewRows;
    `);
    missingConstraints.close();
    await assert.rejects(restoreNativeBackup({ source, active }), /missing required Proxmox sync review constraints/);
    assert.equal(marker(active), "with Proxmox sync reviews");

    fixture(legacy, "schema 66", 66);
    const legacyWriter = new Database(legacy);
    legacyWriter.exec(DOWNGRADE_TO_70 + "ALTER TABLE dockerContainerLinks DROP COLUMN stackName; ALTER TABLE dockerContainerLinks DROP COLUMN stackKind; DROP TRIGGER docker_auto_import_host_lab_change; ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId; DROP TRIGGER proxmox_sync_record_device_change; DROP TABLE proxmoxSyncRecords; ALTER TABLE deviceMonitors DROP COLUMN observedLinkSpeedMbps;");
    legacyWriter.close();
    await restoreNativeBackup({ source: legacy, active });
    const upgraded = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import('./server/db.ts')"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_PATH: active },
    });
    assert.equal(upgraded.status, 0, upgraded.stderr);
    const migrated = new Database(active, { readonly: true });
    try {
      assert.deepEqual(migrated.prepare("SELECT * FROM proxmoxSyncRecords").all(), []);
      assert.deepEqual(migrated.prepare("SELECT version FROM schemaVersion").get(), { version: CURRENT_SCHEMA_VERSION });
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native recovery preserves SNMP link speeds and migrates schema 67 without inventing observations", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  const checkedAt = "2026-12-26T12:00:00.000Z";
  try {
    fixture(active, "before");
    fixture(source, "speed fixture");
    const writer = new Database(source);
    try {
      writer.exec(`
        INSERT INTO labs (id, name) VALUES ('lab-speed', 'Fixture lab');
        INSERT INTO devices (id, labId, hostname, deviceType) VALUES ('switch-one', 'lab-speed', 'fixture', 'switch');
        INSERT INTO ports (id, deviceId, name, position, kind, speed)
        VALUES ('port-one', 'switch-one', 'Port 1', 1, 'rj45', '2.5G');
      `);
      writer.prepare(`INSERT INTO deviceMonitors (id, deviceId, name, type, portId, lastCheckAt, observedLinkSpeedMbps)
        VALUES ('mon-one', 'switch-one', 'Port 1', 'snmp', 'port-one', ?, 1000)`).run(checkedAt);
    } finally {
      writer.close();
    }
    await restoreNativeBackup({ source, active });
    const restored = new Database(active, { readonly: true });
    try {
      assert.deepEqual(restored.prepare("SELECT observedLinkSpeedMbps, lastCheckAt FROM deviceMonitors").get(),
        { observedLinkSpeedMbps: 1000, lastCheckAt: checkedAt });
    } finally {
      restored.close();
    }

    const old = new Database(source);
    try {
      old.exec(DOWNGRADE_TO_70 + "ALTER TABLE dockerContainerLinks DROP COLUMN stackName; ALTER TABLE dockerContainerLinks DROP COLUMN stackKind; DROP TRIGGER docker_auto_import_host_lab_change; ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId; ALTER TABLE deviceMonitors DROP COLUMN observedLinkSpeedMbps; UPDATE schemaVersion SET version = 67;");
    } finally {
      old.close();
    }
    await restoreNativeBackup({ source, active });
    const upgrade = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import('./server/db.ts')"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_PATH: active },
    });
    assert.equal(upgrade.status, 0, upgrade.stderr);
    const migrated = new Database(active, { readonly: true });
    try {
      assert.deepEqual(migrated.prepare("SELECT version FROM schemaVersion").get(), { version: CURRENT_SCHEMA_VERSION });
      assert.deepEqual(migrated.prepare("SELECT observedLinkSpeedMbps, lastCheckAt FROM deviceMonitors").get(),
        { observedLinkSpeedMbps: null, lastCheckAt: checkedAt });
      assert.deepEqual(migrated.prepare("SELECT speed FROM ports").get(), { speed: "2.5G" });
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native recovery preserves Docker stacks and auto-import hosts and migrates older links", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "docker-source.db");
  try {
    fixture(active, "before");
    fixture(source, "docker auto-import");
    const writer = new Database(source);
    writer.exec(`
      INSERT INTO labs (id, name) VALUES ('docker', 'Docker lab'), ('other', 'Other lab');
      INSERT INTO devices (id, labId, hostname, deviceType)
      VALUES ('docker-host', 'docker', 'docker-host', 'server'), ('other-host', 'other', 'other-host', 'server');
      INSERT INTO dockerImportSources (id, labId, name, endpoint, createdAt, updatedAt, autoImportHostDeviceId)
      VALUES ('docker-source', 'docker', 'Docker', 'https://docker.example.test',
        '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'docker-host');
      INSERT INTO devices (id, labId, hostname, deviceType, placement, parentDeviceId)
      VALUES ('container-one', 'docker', 'container-one', 'container', 'virtual', 'docker-host');
      INSERT INTO dockerContainerLinks (
        deviceId, sourceId, containerId, containerName, image, state, status, createdAt, updatedAt, stackKind, stackName
      ) VALUES ('container-one', 'docker-source', 'container-v1', 'container-one', 'example/one', 'running', 'Up',
        '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'compose', 'fixture-project');
    `);
    writer.close();

    await restoreNativeBackup({ source, active });
    const restored = new Database(active);
    try {
      const target = restored.prepare("SELECT autoImportHostDeviceId FROM dockerImportSources WHERE id = 'docker-source'");
      assert.deepEqual(target.get(), { autoImportHostDeviceId: "docker-host" });
      assert.deepEqual(restored.prepare("SELECT stackKind, stackName FROM dockerContainerLinks").get(), {
        stackKind: "compose", stackName: "fixture-project",
      });
      assert.throws(() => restored.exec("UPDATE dockerContainerLinks SET stackKind = NULL"), /CHECK constraint failed/);
      restored.exec("UPDATE devices SET labId = 'other' WHERE id = 'docker-host'");
      assert.deepEqual(target.get(), { autoImportHostDeviceId: null });
    } finally {
      restored.close();
    }

    for (const version of [68, 69, 70]) {
      const legacy = path.join(directory, `schema-${version}.db`);
      copyFileSync(source, legacy);
      const legacyWriter = new Database(legacy);
      try {
        legacyWriter.exec(DOWNGRADE_TO_70);
        if (version < 70) legacyWriter.exec(`
          ALTER TABLE dockerContainerLinks DROP COLUMN stackName;
          ALTER TABLE dockerContainerLinks DROP COLUMN stackKind;
        `);
        if (version === 68) {
          legacyWriter.exec(`
            DROP TRIGGER docker_auto_import_host_lab_change;
            ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId;
          `);
        }
        legacyWriter.prepare("UPDATE schemaVersion SET version = ?").run(version);
      } finally {
        legacyWriter.close();
      }
      await restoreNativeBackup({ source: legacy, active });
      const upgraded = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "await import('./server/db.ts')"], {
        encoding: "utf8",
        env: { ...process.env, DATABASE_PATH: active },
      });
      assert.equal(upgraded.status, 0, upgraded.stderr);
      const migrated = new Database(active, { readonly: true });
      try {
        assert.deepEqual(migrated.prepare("SELECT version FROM schemaVersion").get(), { version: CURRENT_SCHEMA_VERSION });
        assert.deepEqual(migrated.prepare("SELECT deviceId, containerId, stackKind, stackName FROM dockerContainerLinks").get(), {
          deviceId: "container-one", containerId: "container-v1", stackKind: version === 70 ? "compose" : null, stackName: version === 70 ? "fixture-project" : null,
        });
        assert.deepEqual(migrated.prepare("SELECT autoImportHostDeviceId FROM dockerImportSources").get(), {
          autoImportHostDeviceId: version === 68 ? null : "docker-host",
        });
      } finally {
        migrated.close();
      }
    }

    const invalid = new Database(source);
    invalid.pragma("ignore_check_constraints = ON");
    invalid.exec("UPDATE dockerContainerLinks SET stackName = 'invalid/name'");
    invalid.close();
    await assert.rejects(restoreNativeBackup({ source, active }), /SQLite integrity|invalid Docker stack/i);
    assert.equal(marker(active), "docker auto-import");

    const otherLab = new Database(source);
    otherLab.exec(`
      UPDATE dockerContainerLinks SET stackName = 'fixture-project';
      UPDATE dockerImportSources SET autoImportHostDeviceId = 'other-host' WHERE id = 'docker-source';
    `);
    otherLab.close();
    await assert.rejects(restoreNativeBackup({ source, active }), /Docker auto-import host outside its source lab/);
    assert.equal(marker(active), "docker auto-import");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("offline native recovery preserves PDF attachments larger than the logical restore limit", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  const backup = path.join(directory, "native-backup.db");
  try {
    fixture(active, "before");
    fixture(source, "with attachments");
    const writer = new Database(source);
    const limit = 6 * 1024 * 1024;
    const bytes = Buffer.alloc(limit, 32);
    bytes.write("%PDF-1.4\n");
    bytes.write("%%EOF\n", limit - 6);
    const dataBase64 = bytes.toString("base64");
    try {
      writer.exec(`INSERT INTO labs(id, name) VALUES ('lab-pdf','Manuals');
        INSERT INTO documentationPages(id,labId,title,content,createdAt,updatedAt)
        VALUES ('doc-pdf','lab-pdf','Device manuals','','2026-12-18','2026-12-18');`);
      const insert = writer.prepare(`INSERT INTO documentationAttachments
        (id, documentationPageId, fileName, dataBase64, byteLength, createdAt)
        VALUES (?, 'doc-pdf', ?, ?, ?, '2026-12-18')`);
      for (const index of [1, 2, 3]) insert.run(`pdf-${index}`, `manual-${index}.pdf`, dataBase64, limit);
      assert.ok(dataBase64.length * 3 > 20 * 1024 * 1024);
      await writer.backup(backup);
    } finally {
      writer.close();
    }
    await restoreNativeBackup({ source: backup, active });
    assert.equal(marker(active), "with attachments");
    const restored = new Database(active, { readonly: true });
    try {
      const rows = restored.prepare(`SELECT id, documentationPageId, dataBase64, byteLength
        FROM documentationAttachments ORDER BY id`).iterate() as Iterable<{
          id: string; documentationPageId: string; dataBase64: string; byteLength: number;
        }>;
      let count = 0;
      for (const row of rows) {
        count += 1;
        assert.equal(row.id, `pdf-${count}`);
        assert.equal(row.documentationPageId, "doc-pdf");
        assert.equal(row.byteLength, limit);
        assert.equal(row.dataBase64 === dataBase64, true);
      }
      assert.equal(count, 3);
    } finally {
      restored.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("offline native restore rejects an attachment table marked as schema 63", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  try {
    fixture(active, "before");
    fixture(source, "forged", 63);
    const assertRejected = async () => {
      await assert.rejects(restoreNativeBackup({ source, active }), /inconsistent legacy documentation attachment schema/);
      assert.equal(marker(active), "before");
    };
    await assertRejected();
    const database = new Database(source);
    try {
      database.exec("ALTER TABLE documentationAttachments RENAME TO temporaryAttachments; ALTER TABLE temporaryAttachments RENAME TO DOCUMENTATIONATTACHMENTS;");
    } finally {
      database.close();
    }
    await assertRejected();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("offline native restore round-trips unmanaged device status", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  try {
    fixture(active, "before");
    fixture(source, "after");
    const sourceDatabase = new Database(source);
    sourceDatabase
      .prepare("INSERT INTO labs (id, name) VALUES (?, ?)")
      .run("lab-unmanaged", "Unmanaged restore lab");
    sourceDatabase
      .prepare(
        "INSERT INTO devices (id, labId, hostname, deviceType, status) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "device-unmanaged",
        "lab-unmanaged",
        "unmanaged-restore",
        "server",
        "unmanaged",
      );
    sourceDatabase.close();

    await restoreNativeBackup({ source, active });

    const restoredDatabase = new Database(active, { readonly: true });
    try {
      const restored = restoredDatabase
        .prepare("SELECT status FROM devices WHERE id = ?")
        .get("device-unmanaged") as { status: string };
      assert.equal(restored.status, "unmanaged");
    } finally {
      restoredDatabase.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("offline native restore includes committed WAL data in the replacement", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  let sourceDatabase: Database.Database | null = null;
  try {
    fixture(active, "before");
    fixture(source, "source-before");
    sourceDatabase = new Database(source);
    sourceDatabase.pragma("journal_mode = WAL");
    sourceDatabase.pragma("wal_checkpoint(TRUNCATE)");
    sourceDatabase
      .prepare("UPDATE marker SET value = ?")
      .run("source-after");

    await restoreNativeBackup({ source, active });

    assert.equal(marker(active), "source-after");
  } finally {
    sourceDatabase?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("offline native restore rejects corrupt, unsupported, symlink, and active sources", async (t) => {
  await t.test("corrupt database", async () => {
    const directory = temporaryRestoreDirectory();
    try {
      const active = path.join(directory, "active.db");
      const source = path.join(directory, "corrupt.db");
      fixture(active, "before");
      writeFileSync(source, "not sqlite");
      await assert.rejects(
        restoreNativeBackup({ source, active }),
        /not a valid Rackpad SQLite database|integrity validation/,
      );
      assert.equal(marker(active), "before");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  await t.test("newer schema", async () => {
    const directory = temporaryRestoreDirectory();
    try {
      const active = path.join(directory, "active.db");
      const source = path.join(directory, "newer.db");
      fixture(active, "before");
      fixture(source, "after", CURRENT_SCHEMA_VERSION + 1);
      await assert.rejects(
        restoreNativeBackup({ source, active }),
        /schema is not supported/,
      );
      assert.equal(marker(active), "before");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  await t.test("incomplete Rackpad schema", async () => {
    const directory = temporaryRestoreDirectory();
    try {
      const active = path.join(directory, "active.db");
      const source = path.join(directory, "incomplete.db");
      fixture(active, "before");
      const incomplete = new Database(source);
      incomplete.exec(
        "CREATE TABLE schemaVersion (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, updatedAt TEXT NOT NULL);",
      );
      incomplete
        .prepare(
          "INSERT INTO schemaVersion (id, version, updatedAt) VALUES (1, ?, ?)",
        )
        .run(CURRENT_SCHEMA_VERSION, new Date().toISOString());
      incomplete.close();

      await assert.rejects(
        restoreNativeBackup({ source, active }),
        /missing required Rackpad schema/,
      );
      assert.equal(marker(active), "before");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  await t.test("foreign-key violation", async () => {
    const directory = temporaryRestoreDirectory();
    try {
      const active = path.join(directory, "active.db");
      const source = path.join(directory, "foreign-key.db");
      fixture(active, "before");
      fixture(source, "after");
      const invalid = new Database(source);
      invalid.pragma("foreign_keys = OFF");
      invalid
        .prepare(
          "INSERT INTO racks (id, labId, name, totalU) VALUES (?, ?, ?, ?)",
        )
        .run("rack_orphan", "lab_missing", "Orphan rack", 42);
      invalid.close();

      await assert.rejects(
        restoreNativeBackup({ source, active }),
        /foreign-key validation/,
      );
      assert.equal(marker(active), "before");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  await t.test("symlink source", async () => {
    const directory = temporaryRestoreDirectory();
    try {
      const active = path.join(directory, "active.db");
      const source = path.join(directory, "source.db");
      const link = path.join(directory, "source-link.db");
      fixture(active, "before");
      fixture(source, "after");
      symlinkSync(source, link);
      await assert.rejects(
        restoreNativeBackup({ source: link, active }),
        /regular file, not a symlink/,
      );
      assert.equal(marker(active), "before");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  await t.test("active database as source", async () => {
    const directory = temporaryRestoreDirectory();
    try {
      const active = path.join(directory, "active.db");
      fixture(active, "before");
      await assert.rejects(
        restoreNativeBackup({ source: active, active }),
        /cannot be the active database/,
      );
      assert.equal(marker(active), "before");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("offline native restore leaves the active database and safety snapshot recoverable when replacement fails", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  try {
    fixture(active, "before");
    fixture(source, "after");
    const beforeBytes = readFileSync(active);

    await assert.rejects(
      restoreNativeBackup({
        source,
        active,
        beforeReplace: () => {
          throw new Error("forced replacement failure");
        },
      }),
      /forced replacement failure/,
    );

    assert.deepEqual(readFileSync(active), beforeBytes);
    assert.equal(marker(active), "before");
    const safety = readdirSync(directory).find((name) =>
      name.startsWith("rackpad-pre-restore-"),
    );
    assert.ok(safety);
    assert.equal(marker(path.join(directory, safety)), "before");
    assert.equal(
      readdirSync(directory).some((name) => name.startsWith(".rackpad-")),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


test("offline native restore retains room and rack colors and per-device label position", async () => {
  const directory = temporaryRestoreDirectory();
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "source.db");
  try {
    fixture(active, "before");
    fixture(source, "after");
    const snapshot = new Database(source);
    snapshot.exec(`INSERT INTO labs(id,name) VALUES ('presentation','Presentation');
      INSERT INTO rooms(id,labId,name,headerColor) VALUES ('room','presentation','Room','#123456');
      INSERT INTO racks(id,labId,name,totalU,roomId,headerColor) VALUES ('rack','presentation','Rack',12,'room','#abcdef');
      INSERT INTO devices(id,labId,hostname,deviceType,labelPosition) VALUES ('device','presentation','Device','server','upper-left');`);
    snapshot.close();
    await restoreNativeBackup({source, active});
    const restored = new Database(active, {readonly: true});
    try {
      assert.deepEqual(restored.prepare("SELECT headerColor FROM rooms WHERE id='room'").get(), {headerColor: "#123456"});
      assert.deepEqual(restored.prepare("SELECT headerColor FROM racks WHERE id='rack'").get(), {headerColor: "#abcdef"});
      assert.deepEqual(restored.prepare("SELECT labelPosition FROM devices WHERE id='device'").get(), {labelPosition: "upper-left"});
    } finally { restored.close(); }
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
