import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { DOWNGRADE_TO_76, DOWNGRADE_TO_77 } from "./helpers/legacy-schema.js";
import { validateRackpadSqliteDatabase } from "../lib/native-backup-validation.js";
import { matchSwitchEvidence, readSwitchTables, TOPOLOGY_COLUMNS, type Tables } from "../lib/topology-tables.js";

const directory = mkdtempSync(path.join(os.tmpdir(), "rackpad-topology-"));
process.env.DATABASE_PATH = path.join(directory, "inventory.db");
process.env.NODE_ENV = "test";
process.env.RACKPAD_SECRET_KEY = "topology-synthetic-key";
process.env.SNMP_INVENTORY_SYNC = "0";
process.env.OIDC_ENABLED = "0";
const { createApp } = await import("../app.js");
const { CURRENT_SCHEMA_VERSION, db } = await import("../db.js");
const { syncTopology, topologyReview } = await import("../lib/topology.js");
const { createSnmpCredential } = await import("../lib/snmp-credentials.js");
const app = await createApp();
after(async () => {
  await app.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function tables(): Tables {
  return {
    localName: new Map([["9", "Gi1"]]),
    lldpName: new Map([["0.9.1", "server"]]),
    lldpPort: new Map([["0.9.1", "eth0"]]),
    cdpDevice: new Map([["42.1", "server"]]),
    cdpPort: new Map([["42.1", "eth1"]]),
    bridgeIfIndex: new Map([["99", "73"], ["100", "84"]]),
    fdbPort: new Map([["2.0.0.0.0.1", "99"]]),
    fdbStatus: new Map([["2.0.0.0.0.1", "3"]]),
    vlanFdbPort: new Map([["30.2.0.0.0.0.2", "100"]]),
    vlanFdbStatus: new Map([["30.2.0.0.0.0.2", "3"]]),
  };
}

test("fixed columns join by real LLDP local IDs, CDP ifIndex and learned bridge port indices", async () => {
  const columns = tables();
  const session = { host: "fixture.invalid", version: "2c", community: "synthetic", port: 161, timeoutMs: 1000 } as const;
  const snapshot = await readSwitchTables(session, async (_, cursor) => {
    const column = Object.entries(TOPOLOGY_COLUMNS).find(([, oid]) => oid === cursor);
    const entry = column && columns[column[0] as keyof Tables]?.entries().next().value;
    return entry ? { kind: "value", oid: cursor + "." + entry[0], value: entry[1], type: "string" }
      : { kind: "exception", oid: cursor, exception: "endOfMibView" };
  });
  assert.deepEqual(snapshot.lldpName, columns.lldpName);
  const devices = ["switch", "server", "nas", "tablet"].map(id => ({
    id, hostname: id, macAddress: id === "tablet" ? "02:00:00:00:00:02" : null, wireless: 0, virtual: 0,
  }));
  const ports = [
    { id: "p1", deviceId: "switch", name: "Gi1", snmpIfIndex: 11 },
    { id: "p2", deviceId: "switch", name: "Gi2", snmpIfIndex: 42 },
    { id: "p3", deviceId: "switch", name: "Gi3", snmpIfIndex: 73 },
    { id: "p4", deviceId: "switch", name: "Gi4", snmpIfIndex: 84 },
    { id: "a", deviceId: "server", name: "eth0", snmpIfIndex: null },
    { id: "b", deviceId: "server", name: "eth1", snmpIfIndex: null },
    { id: "c", deviceId: "nas", name: "uplink", snmpIfIndex: null },
  ].map(p => ({ ...p, eligible: 1, macAddress: p.id === "c" ? "02:00:00:00:00:01" : null }));
  const read = () => matchSwitchEvidence("switch", columns, devices, ports);
  assert.deepEqual(read().map(m => [m.fromPortId, m.peerPortId, m.peerDeviceId, m.source]), [
    ["p1", "a", "server", "LLDP"], ["p2", "b", "server", "CDP"],
    ["p3", "c", "nas", "FDB"], ["p4", null, "tablet", "FDB"],
  ]);
  devices[3].wireless = 1;
  columns.fdbPort?.set("2.0.0.0.0.5", "99");
  columns.fdbStatus?.set("2.0.0.0.0.5", "3");
  assert.deepEqual(read().map(m => m.source), ["LLDP", "CDP"]);
  columns.localName!.clear();
  assert.deepEqual(read().map(m => m.source), ["CDP"]);
  devices.push({ ...devices[1], id: "duplicate" });
  assert.deepEqual(read(), []);
  const malformed = await readSwitchTables(session, async (_, cursor) => ({
    kind: "value", type: "string", oid: cursor + ".bad", value: "invalid",
  }));
  assert.deepEqual(malformed, {});
});

test("topology upgrade is atomic and starts without implied evidence", async () => {
  const file = path.join(directory, "previous.db");
  await db.backup(file);
  const migrate = () => execFileSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e", "const {db}=await import('./server/db.ts');db.close()",
  ], { env: { ...process.env, DATABASE_PATH: file }, stdio: "pipe" });
  const previous = new Database(file);
  previous.exec("UPDATE schemaVersion SET version=76");
  previous.exec("SAVEPOINT mixed;" + DOWNGRADE_TO_77);
  assert.throws(() => validateRackpadSqliteDatabase(previous, "Mixed"));
  previous.exec("ROLLBACK TO mixed; RELEASE mixed");
  previous.exec(DOWNGRADE_TO_76);
  previous.exec("CREATE TRIGGER abort_upgrade BEFORE UPDATE ON schemaVersion WHEN NEW.version=77 BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.equal(validateRackpadSqliteDatabase(previous, "Previous"), 76);
  previous.close();
  assert.throws(migrate);
  const rolledBack = new Database(file);
  assert.equal(validateRackpadSqliteDatabase(rolledBack, "Rollback"), 76);
  rolledBack.exec("DROP TRIGGER abort_upgrade");
  rolledBack.close();
  migrate();
  const current = new Database(file);
  assert.equal(validateRackpadSqliteDatabase(current, "Current"), CURRENT_SCHEMA_VERSION);
  assert.deepEqual(current.prepare("SELECT * FROM topologyEvidence").all(), []);
  current.close();
});

test("operators review switch evidence, isolate failed devices, correct a link and keep dismissals through restore", async () => {
  const bootstrap = await app.inject({
    method: "POST", url: "/api/auth/bootstrap",
    payload: { username: "admin", displayName: "Topology", password: "topology-admin-fixture" },
  });
  assert.equal(bootstrap.statusCode, 201);
  const headers = { authorization: "Bearer " + bootstrap.json().token };
  const labId = "lab_home";
  const url = "/api/topology/" + labId;
  const login = { username: "readonly", password: "topology-reader-fixture" };
  const create = await app.inject({ method: "POST", url: "/api/users", headers,
    payload: { ...login, displayName: "Read only", role: "viewer", labAccess: [{ labId, role: "viewer" }] } });
  assert.equal(create.statusCode, 201);
  const auth = await app.inject({ method: "POST", url: "/api/auth/login", payload: login });
  const viewer = { authorization: "Bearer " + auth.json().token };
  const credential = createSnmpCredential({ labId, name: "Fixture", version: "2c", community: "not-live-fixture" });
  db.exec(`
    INSERT INTO labs(id,name) VALUES ('outside','Elsewhere');
    INSERT INTO devices(id,labId,hostname,deviceType,managementIp) VALUES
      ('sw','lab_home','switch','switch','192.0.2.1'),
      ('bad','lab_home','unavailable','switch','192.0.2.2'),
      ('foreign','outside','foreign','switch','192.0.2.3'),
      ('server','lab_home','server','server',NULL),
      ('nas','lab_home','nas','storage',NULL);
    INSERT INTO ports(id,deviceId,name,kind,position,snmpIfIndex,macAddress) VALUES
      ('p1','sw','Gi1','rj45',1,11,NULL), ('p2','sw','Gi2','rj45',2,42,NULL),
      ('p3','sw','Gi3','rj45',3,73,NULL), ('p4','sw','Gi4','rj45',4,84,NULL),
      ('a','server','eth0','rj45',1,NULL,NULL), ('b','server','eth1','rj45',2,NULL,NULL),
      ('c','nas','uplink','rj45',1,NULL,'02:00:00:00:00:01'),
      ('x','foreign','test','rj45',1,NULL,NULL);
  `);
  const assign = (id: string, auth = headers) => app.inject({
    method: "PATCH", url: "/api/devices/" + id, headers: auth, payload: { snmpCredentialId: credential.id },
  });
  assert.equal((await assign("sw", viewer)).statusCode, 403);
  assert.equal((await assign("foreign")).statusCode, 400);
  for (const id of ["sw", "bad"]) assert.equal((await assign(id)).statusCode, 200);
  const read = async () => (await app.inject({ url, headers: viewer })).json();
  const sync = (deviceIds: string[], auth = headers) =>
    app.inject({ method: "POST", url: url + "/sync", headers: auth, payload: { deviceIds } });
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/topology/outside", headers: viewer })).statusCode, 403);
  assert.equal((await sync(["sw"])).statusCode, 503);
  process.env.SNMP_INVENTORY_SYNC = "1";
  assert.equal((await sync(["sw"], viewer)).statusCode, 403);
  assert.equal((await sync(["sw", "foreign"])).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: url + "/sync", headers,
    payload: { deviceIds: ["sw"], target: "arbitrary.invalid" } })).statusCode, 400);
  const collect = () => syncTopology(labId, ["bad", "sw", "server"], "admin", async session => {
    if (session.host !== "192.0.2.1") throw new Error("not-live-fixture");
    return tables();
  });
  const results = await collect();
  assert.deepEqual(results.map(r => r.status), ["failed", "ok", "unconfigured"]);
  assert.ok(!JSON.stringify(results).includes("not-live-fixture"));
  assert.equal((await read()).candidates.length, 3);
  const canvas = async () => (await app.inject({ url: "/api/logical-canvas/" + labId, headers })).json();
  assert.equal((await canvas()).inferredLinks.length, 3);
  const partial = await syncTopology(labId, ["sw"], "admin", async () => {
    const data = tables();
    delete data.cdpPort;
    return data;
  });
  assert.deepEqual(partial, [{ deviceId: "sw", status: "partial", count: 2 }]);
  const changed = await syncTopology(labId, ["sw"], "admin", async () => {
    db.prepare("UPDATE ports SET name = 'Gi9' WHERE id = 'p4'").run();
    return tables();
  });
  assert.equal(changed[0].status, "changed");
  assert.equal((await read()).candidates.length, 2);
  await collect();
  assert.equal(db.prepare("SELECT COUNT(*) FROM portLinks").pluck().get(), 0);
  const candidate = (source: string) => topologyReview(labId).candidates.find(c => c.source === source)!;
  const exclude = (port: string, excluded: boolean, auth = headers) => app.inject({
    method: "PUT", url: url + "/exclusions/" + port, headers: auth, payload: { excluded },
  });
  assert.equal((await exclude("x", true)).statusCode, 404);
  assert.equal((await exclude("p1", true, viewer)).statusCode, 403);
  assert.equal((await exclude("p1", true)).statusCode, 200);
  assert.equal(candidate("LLDP"), undefined);
  await collect();
  assert.equal(candidate("LLDP"), undefined);
  await exclude("p1", false);
  await collect();
  const dismiss = (id: string, auth = headers) => app.inject({ method: "POST", url: url + "/dismiss/" + id, headers: auth });
  const dismissed = candidate("CDP").id;
  assert.equal((await dismiss(dismissed, viewer)).statusCode, 403);
  assert.equal((await dismiss(dismissed)).statusCode, 200);
  assert.equal((await dismiss(dismissed)).statusCode, 409);
  const stale = candidate("LLDP").id;
  await collect();
  assert.equal(candidate("CDP"), undefined);
  const cable = (fromPortId: string, toPortId: string, topologyEvidenceId?: string, auth = headers) =>
    app.inject({ method: "POST", url: "/api/port-links", headers: auth, payload: { fromPortId, toPortId, topologyEvidenceId } });
  assert.equal((await cable("p1", "a", stale)).statusCode, 409);
  const id = candidate("LLDP").id;
  assert.equal((await cable("p1", "a", id, viewer)).statusCode, 403);
  assert.equal((await cable("p1", "x", id)).statusCode, 409);
  const corrected = await cable("p1", "b", id);
  assert.equal(corrected.statusCode, 201);
  assert.match(corrected.json().notes, /Corrected from LLDP/);
  assert.equal(db.prepare("SELECT COUNT(*) FROM auditLog WHERE action='port.link.topology'").pluck().get(), 1);
  const confirmed = await cable("p3", "c", candidate("FDB").id);
  assert.equal(confirmed.statusCode, 201);
  assert.match(confirmed.json().notes, /Confirmed from FDB/);
  assert.equal(candidate("FDB"), undefined);
  const unlink = await app.inject({ method: "DELETE", url: "/api/port-links/" + confirmed.json().id, headers });
  assert.ok(unlink.statusCode < 300);
  await collect();
  assert.ok(candidate("FDB"));
  assert.equal((await cable("p3", "a")).statusCode, 201);
  await collect();
  assert.equal((await read()).candidates.length, 0);
  assert.deepEqual((await canvas()).inferredLinks, []);
  await exclude("p4", true);
  const snapshot = (await app.inject({ url: "/api/admin/export", headers })).json();
  assert.ok(!JSON.stringify(snapshot).includes("not-live-fixture"));
  assert.equal(snapshot.data.topologyExclusions[0].portId, "p4");
  assert.equal(snapshot.data.topologyEvidence.length, 2);
  assert.equal(validateRackpadSqliteDatabase(db, "With reviewed evidence"), CURRENT_SCHEMA_VERSION);
  const bad = structuredClone(snapshot);
  bad.data.topologyEvidence[0].peerDeviceId = "foreign";
  const restore = (payload: object) => app.inject({ method: "POST", url: "/api/admin/restore", headers, payload });
  for (const field of ["topologyEvidence", "topologyExclusions"]) {
    const missing = structuredClone(snapshot);
    delete missing.data[field];
    assert.equal((await restore(missing)).statusCode, 400);
    missing.data[field] = null;
    assert.equal((await restore(missing)).statusCode, 400);
    assert.equal(topologyReview(labId).excluded[0], "p4");
  }
  assert.equal((await restore(bad)).statusCode, 422);
  assert.equal(topologyReview(labId).excluded[0], "p4");
  db.exec("DELETE FROM topologyEvidence; DELETE FROM topologyExclusions");
  const restored = await restore(snapshot);
  assert.equal(restored.statusCode, 200, restored.statusCode === 200 ? "" : restored.json().error);
  assert.equal(topologyReview(labId).excluded[0], "p4");
  assert.equal(db.prepare("SELECT COUNT(*) FROM topologyEvidence WHERE dismissed=1").pluck().get(), 2);
  assert.equal(validateRackpadSqliteDatabase(db, "Restored"), CURRENT_SCHEMA_VERSION);
  db.exec("UPDATE topologyEvidence SET peerDeviceId='foreign'");
  assert.throws(() => validateRackpadSqliteDatabase(db, "Inconsistent scope"));
});
