import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { DOWNGRADE_TO_73 } from "./helpers/legacy-schema.js";
import { validateRackpadSqliteDatabase } from "../lib/native-backup-validation.js";

const directory = mkdtempSync(path.join(os.tmpdir(), "rackpad-logical-canvas-"));
process.env.DATABASE_PATH = path.join(directory, "inventory.db");
process.env.NODE_ENV = "test";
process.env.OIDC_ENABLED = "0";
const { createApp } = await import("../app.js");
const { CURRENT_SCHEMA_VERSION, db } = await import("../db.js");
const app = await createApp();

after(async () => {
  await app.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("logical canvas migrations preserve inventory, roll back and validate native ownership", async () => {
  const file = path.join(directory, "previous.db");
  await db.backup(file);
  const migrate = () => execFileSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e", "const {db}=await import('./server/db.ts');db.close()",
  ], { env: { ...process.env, DATABASE_PATH: file }, stdio: "pipe" });
  const previous = new Database(file);
  previous.exec(`
    INSERT INTO labs (id,name) VALUES ('lab','Lab');
    INSERT INTO devices (id,labId,hostname,deviceType) VALUES ('device','lab','host','server');
    ${DOWNGRADE_TO_73}
    UPDATE schemaVersion SET version=72;
  `);
  assert.throws(() => validateRackpadSqliteDatabase(previous, "Unexpected canvas"));
  previous.exec(`
    DROP TABLE logicalCanvasPositions;
    CREATE TRIGGER fixture_failure BEFORE UPDATE ON schemaVersion
    WHEN NEW.version = 73 BEGIN SELECT RAISE(ABORT,'fixture failure'); END;
  `);
  assert.equal(validateRackpadSqliteDatabase(previous, "Previous"), 72);
  previous.close();
  assert.throws(migrate);
  const failed = new Database(file);
  assert.equal(validateRackpadSqliteDatabase(failed, "Rolled back"), 72);
  failed.exec("DROP TRIGGER fixture_failure");
  failed.close();
  migrate();
  migrate();
  const current = new Database(file);
  assert.deepEqual(current.prepare("SELECT * FROM logicalCanvasPositions").all(), []);
  current.exec("INSERT INTO logicalCanvasPositions (deviceId,x,y) VALUES ('device',10,-20)");
  assert.equal(validateRackpadSqliteDatabase(current, "Current"), CURRENT_SCHEMA_VERSION);
  assert.throws(() => current.exec("INSERT INTO logicalCanvasPositions (deviceId,x,y) VALUES ('device',20,0)"));
  assert.throws(() => current.exec("INSERT INTO logicalCanvasPositions (x,y) VALUES (20,0)"));
  assert.throws(() => current.exec("UPDATE logicalCanvasPositions SET x = 0.1"));
  current.exec("PRAGMA ignore_check_constraints=ON; UPDATE logicalCanvasPositions SET y = 1000001");
  assert.throws(() => validateRackpadSqliteDatabase(current, "Malformed position"));
  current.exec("DELETE FROM devices WHERE id = 'device'");
  assert.deepEqual(current.prepare("SELECT * FROM logicalCanvasPositions").all(), []);
  current.close();
});

test("logical canvas isolates labs, checks roles and preserves edits through sync and restore", async () => {
  const admin = await app.inject({
    method: "POST", url: "/api/auth/bootstrap",
    payload: { username: "admin", displayName: "Canvas admin", password: "fixture-admin-pass" },
  });
  assert.equal(admin.statusCode, 201);
  const headers = { authorization: "Bearer " + admin.json().token };
  async function login(role: "viewer" | "editor") {
    const account = { username: role, password: "fixture-password-" + role };
    const created = await app.inject({
      method: "POST", url: "/api/users", headers,
      payload: { ...account, role, displayName: role, labAccess: [{ labId: "lab_home", role }] },
    });
    assert.equal(created.statusCode, 201);
    const auth = await app.inject({ method: "POST", url: "/api/auth/login", payload: account });
    assert.equal(auth.statusCode, 200);
    return { authorization: "Bearer " + auth.json().token };
  }
  db.exec(`
    INSERT INTO labs (id, name) VALUES ('outside', 'Outside');
    INSERT INTO devices (id, labId, hostname, deviceType) VALUES
      ('local','lab_home','host','server'), ('other','outside','peer','server');
    INSERT INTO vlans (id, labId, vlanId, name) VALUES ('v','lab_home',1,'VLAN');
    INSERT INTO wifiSsids (id,labId,name) VALUES ('s','lab_home','Example');
    INSERT INTO logicalCanvasPositions (deviceId,x,y) VALUES ('other', 1, 1);
    INSERT INTO deviceMonitors (id,deviceId,type,target,enabled,lastResult)
      VALUES ('m','local','icmp','192.0.2.1',1,'offline');
  `);
  const editor = await login("editor");
  const viewer = await login("viewer");
  const url = "/api/logical-canvas/lab_home";
  const read = async () => (await app.inject({ url, headers: viewer })).json();
  const request = { kind: "device", id: "local", expected: null, position: { x: -140, y: 65 } };
  const put = async (payload: object, auth = editor) =>
    app.inject({ method: "PUT", url, headers: auth, payload });
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/logical-canvas/outside", headers: editor })).statusCode, 403);
  assert.equal((await put(request, viewer)).statusCode, 403);
  assert.equal((await put({ ...request, id: "other" })).statusCode, 404);
  for (const invalid of [{ kind: "rack" }, { position: { x: 1, y: 1.5 } }, { expected: undefined },
    { position: { x: 1000001, y: 2 } }, { labId: "outside" }]) {
    assert.equal((await put({ ...request, ...invalid })).statusCode, 400);
  }
  const before = await read();
  assert.deepEqual(before.positions, []);
  assert.equal(before.health.find((row: { id: string }) => row.id === "local").failing, 1);
  assert.ok(!before.health.some((row: { id: string }) => row.id === "other"));
  assert.equal((await put(request)).statusCode, 204);
  assert.equal((await put(request)).statusCode, 409);
  assert.equal((await put({ ...request, kind: "vlan", id: "v" })).statusCode, 204);
  assert.equal((await put({ ...request, kind: "ssid", id: "s" })).statusCode, 204);
  db.exec("UPDATE devices SET hostname='renamed' WHERE id='local'");
  const saved = (await read()).positions;
  assert.equal(saved.length, 3);
  assert.deepEqual(saved[0], { kind: "device", id: "local", ...request.position });
  assert.equal(db.prepare("SELECT COUNT(*) FROM auditLog WHERE action='logicalCanvas.move' AND labIds='[\"lab_home\"]'").pluck().get(), 3);
  const snapshot = (await app.inject({ url: "/api/admin/export", headers })).json();
  const restore = (payload: object) => app.inject({ method: "POST", url: "/api/admin/restore", headers, payload });
  const rows = snapshot.data.logicalCanvasPositions;
  assert.equal(rows.length, 4);
  const missing = { ...snapshot, data: { ...snapshot.data, logicalCanvasPositions: undefined } };
  assert.equal((await restore(missing)).statusCode, 400);
  assert.deepEqual((await read()).positions, saved);
  for (const invalid of [{ deviceId: "orphan" }, { deviceId: "local", ssidId: "s" }, { deviceId: "local", y: -1000001 }, rows[0]]) {
    const malformed = { ...snapshot.data, logicalCanvasPositions: [...rows, { x: 0, y: 0, ...invalid }] };
    assert.equal((await restore({ ...snapshot, data: malformed })).statusCode, 422);
    assert.deepEqual((await read()).positions, saved);
  }
  assert.equal((await put({ ...request, expected: request.position, position: null })).statusCode, 204);
  db.exec("DELETE FROM vlans WHERE id='v'; DELETE FROM wifiSsids WHERE id='s'");
  assert.deepEqual((await read()).positions, []);
  const restored = await restore(snapshot);
  assert.equal(restored.statusCode, 200, restored.statusCode === 200 ? "" : restored.json().error);
  assert.deepEqual(db.prepare("SELECT * FROM logicalCanvasPositions ORDER BY deviceId,vlanId,ssidId").all(), rows);
  const previous = await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "fixture-admin-pass" },
  });
  assert.equal(previous.statusCode, 200);
  const legacy = await app.inject({
    method: "POST", url: "/api/admin/restore",
    headers: { authorization: "Bearer " + previous.json().token },
    payload: { ...missing, schemaVersion: 72 },
  });
  assert.equal(legacy.statusCode, 200);
  assert.deepEqual(db.prepare("SELECT * FROM logicalCanvasPositions").all(), []);
});
