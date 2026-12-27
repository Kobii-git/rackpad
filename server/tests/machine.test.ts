import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { DOWNGRADE_TO_75 } from "./helpers/legacy-schema.js";

const directory = mkdtempSync(path.join(os.tmpdir(), "rackpad-machine-"));
process.env.DATABASE_PATH = path.join(directory, "test.db");
process.env.RACKPAD_NATIVE_BACKUP_DIR = directory;
process.env.NODE_ENV = "test";
process.env.RACKPAD_SECRET_KEY = "synthetic-machine-fixture";
process.env.TRUST_PROXY = "172.20.0.5";
const { db } = await import("../db.js");
const { createApp } = await import("../app.js");
const { setPinnedRequestTransportForTests, setNetworkHostLookupForTests } = await import("../lib/net-guard.js");
const { deliverMachineWebhooks } = await import("../lib/machine-webhooks.js");
const { createNativeBackup } = await import("../lib/native-backup.js");
const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
const { pruneAvailability } = await import("../lib/availability.js");
const app = await createApp();
const adminPath = "/api/admin/machine/a";
const labPath = "/api/v1/labs/a";
const password = "synthetic-machine-password";
let browser: string;
const call = (method: "GET" | "POST" | "DELETE", url: string, token?: string, payload?: Record<string, unknown>,
  key?: string, secure = true, remoteAddress = "172.20.0.5") =>
  app.inject({ method, url, payload, remoteAddress, headers: {
    ...(token ? { authorization: "Bearer " + token } : {}),
    ...(key ? { "idempotency-key": key } : {}),
    ...(secure ? { "x-forwarded-proto": "https" } : {}),
  } });
const count = (from: string) => db.prepare("SELECT count(*) FROM " + from).pluck().get() as number;
const observation = (extra = {}) => ({ source: "collector", kind: "dhcp.lease", subjectId: "s",
  observedAt: new Date().toISOString(), value: { ipAddress: "10.0.0.22", macAddress: "02:11:22:33:44:55" }, ...extra });
async function issue(capabilities: string[], source = "collector") {
  const created = await call("POST", adminPath + "/tokens", browser, { source, capabilities });
  assert.equal(created.statusCode, 200);
  return created.json() as { id: string; token: string };
}

before(async () => {
  const result = await call("POST", "/api/auth/bootstrap", undefined, {
    username: "admin", displayName: "Admin", password, loadDemoData: false,
  });
  assert.equal(result.statusCode, 201);
});
beforeEach(async () => {
  const login = await call("POST", "/api/auth/login", undefined, { username: "admin", password });
  assert.equal(login.statusCode, 200);
  browser = login.json().token;
  db.exec(`DELETE FROM labs;
    DELETE FROM auditLog;
    INSERT INTO labs(id,name) VALUES('a','Fixture'),('b','Other');
    INSERT INTO devices(id,labId,hostname,deviceType) VALUES('d','a','Local','server'),
      ('g','a','Guest','vm'),('c','a','Container','container'),('f','b','Foreign','server');
    INSERT INTO deviceMonitors(id,deviceId,name,type) VALUES('m','d','Example','icmp');
    INSERT INTO subnets(id,name,cidr,labId) VALUES('s','LAN','10.0.0.0/24','a'),('foreign','Other','10.0.0.0/24','b');
    INSERT INTO storageDrives(id,labId,capacityGb,interface,formFactor,createdAt,updatedAt)
      VALUES('drive','a',512,'sata','2.5','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');`);
  setNetworkHostLookupForTests(async host => [{ address: host === "blocked.test" ? "127.0.0.1" : "10.10.1.1", family: 4 }]);
  setPinnedRequestTransportForTests(async () => { throw new Error("Unexpected transport"); });
});
after(async () => {
  setPinnedRequestTransportForTests(null);
  setNetworkHostLookupForTests(null);
  await app.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("separate HTTPS-only service credentials, per-call audits, capability and lab boundaries", async () => {
  const { token } = await issue(["read"]);
  assert.equal((await call("GET", "/api/v1/me", browser)).statusCode, 401);
  assert.equal((await call("GET", "/api/auth/me", token)).statusCode, 401);
  assert.equal((await call("GET", "/api/v1/me", token, undefined, undefined, false)).statusCode, 426);
  assert.equal((await call("GET", "/api/v1/me", token, undefined, undefined, true, "10.10.10.9")).statusCode, 426);
  assert.equal((await call("GET", "/api/v1/labs/b/inventory", token)).statusCode, 403);
  assert.equal((await call("POST", labPath + "/observations", token, observation(), "key")).statusCode, 403);
  const inventory = await call("GET", labPath + "/inventory", token);
  assert.equal(inventory.statusCode, 200);
  assert.equal(inventory.json().items.length, 3);
  assert.doesNotMatch(inventory.body, /Foreign|password|target|secret|tokenHash/);
  assert.equal(count("auditLog WHERE action='machine.request'"), 6);
  assert.equal(count("auditLog WHERE action='machine.request' AND labIds='[\"a\"]'"), 3);
  const spec = (await call("GET", "/api/v1/openapi.json", token)).json();
  assert.equal(spec.openapi, "3.1.0");
  for (const route of app.routeAuthorizationInventory.filter(item => item.authorization.kind === "machine-token" && item.method !== "HEAD")) {
    const key = route.url.replace("/api/v1","").replace(/:([A-Za-z]+)/g,"{$1}");
    assert.ok(spec.paths[key]?.[route.method.toLowerCase()]);
  }
  for (const resource of spec.paths["/labs/{labId}/inventory"].get.parameters[2].schema.enum) {
    const result = await call("GET", labPath + "/inventory?resource=" + resource, token);
    assert.equal(result.statusCode, 200, resource);
    assert.doesNotMatch(result.body, /Foreign|secret|tokenHash/);
  }
  assert.equal((await call("GET", labPath + "/inventory?resource=__proto__", token)).statusCode, 400);
  assert.equal((await call("GET", "/api/auth/me", browser)).statusCode, 200);
});

test("administrator-only service token creation, rotation and revocation never redisplay credentials", async () => {
  const input = { source: "collector", capabilities: ["read"] };
  assert.equal((await call("POST", adminPath + "/tokens", browser, input, undefined, false)).statusCode, 426);
  assert.equal((await call("POST", adminPath + "/tokens", browser, { ...input, expiresInDays: 366 })).statusCode, 400);
  await call("POST", "/api/users", browser, { username: "viewer", password, role: "viewer",
    displayName: "Viewer", labAccess: [{ labId: "a", role: "viewer" }] });
  const viewer = (await call("POST", "/api/auth/login", undefined, { username: "viewer", password })).json().token;
  assert.equal((await call("POST", adminPath + "/tokens", viewer, input)).statusCode, 403);
  const issued = await issue(["read"]);
  const path = adminPath + "/tokens/" + issued.id;
  const rotated = (await call("POST", path + "/rotate", browser, { expiresInDays: 7 })).json();
  assert.ok(rotated.token && rotated.token !== issued.token);
  assert.equal((await call("GET", "/api/v1/me", issued.token)).statusCode, 401);
  assert.equal((await call("GET", "/api/v1/me", rotated.token)).statusCode, 200);
  const listed = await call("GET", adminPath, browser);
  assert.ok(!listed.body.includes(rotated.token) && !listed.body.includes(issued.token));
  assert.doesNotMatch(listed.body, /tokenHash/);
  assert.equal((await call("DELETE", path, browser)).statusCode, 200);
  assert.equal((await call("GET", "/api/v1/me", rotated.token)).statusCode, 401);
  assert.equal((await call("POST", path + "/rotate", browser)).statusCode, 404);
  assert.equal(count("auditLog WHERE action LIKE 'machine.token.%'"), 3);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM auditLog").all()).includes(rotated.token));
});

test("normalized observation retries, conflicts, provenance and subject validation stay bounded", async () => {
  const { token } = await issue(["ingest", "read"]);
  const url = labPath + "/observations";
  const body = observation();
  assert.equal((await call("POST", url, token, body)).statusCode, 400);
  const accepted = await call("POST", url, token, body, "one");
  assert.equal(accepted.statusCode, 201, accepted.body);
  const again = await call("POST", url, token, body, "one");
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().id, accepted.json().id);
  const changed = { ...body, value: { ...body.value, hostname: "different" } };
  for (const key of ["one","one","two"]) {
    const conflict = await call("POST", url, token, changed, key);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().conflictWith, accepted.json().id);
    assert.equal(conflict.json().code, "conflict");
  }
  assert.equal(count("machineObservations WHERE conflictWith IS NULL"), 1);
  assert.equal(count("machineObservations WHERE conflictWith IS NOT NULL"), 2);
  assert.equal(count("auditLog WHERE action='machine.conflict'"), 3);
  const review = (await call("GET", url + "?conflicts=true", token)).json();
  assert.equal(review.items.length, 2);
  assert.equal(review.items[0].value.hostname, "different");
  assert.deepEqual(review.items[0].priorValue, body.value);
  assert.equal((await call("POST", url, token, { ...body, source: "other" }, "forged")).statusCode, 403);
  assert.equal((await call("POST", url, token, { ...body, subjectId: "foreign" }, "foreign")).statusCode, 422);
  assert.equal((await call("POST", url, token, { ...body, observedAt: "2000-01-01T00:00:00.000Z" }, "old")).statusCode, 400);
  assert.equal((await call("POST", url, token, { ...body, ignored: "x".repeat(17000) }, "large")).statusCode, 413);
  for (const [kind, subjectId, value] of [
    ["container.state", "c", { state: "stopped" }], ["vm.state","g",{ state: "running" }],
    ["storage.health","drive",{ health: "degraded", temperatureC: 40 }],
    ["storage.snapshot","d",{ host: "machine-test", version: "1", state: "STARTED", health: "healthy",
      disks: [], pools: [{ name: "main", health: "healthy", disks: [], datasets: ["data"] }], parity: null }],
    ["monitor.result","m",{ result: "offline", latencyMs: 42 }], ["dhcp.reservation","s",body.value],
  ] as const) {
    const response = await call("POST", url, token, { ...body, kind, subjectId, value }, kind);
    assert.equal(response.statusCode, 201, kind);
  }
  assert.equal(count("deviceMonitors WHERE lastCheckAt IS NOT NULL"), 0);
  assert.equal(count("ipAssignments"), 0);
  assert.equal(count("storageSources WHERE deviceId='d' AND endpoint IS NULL"), 1);
  assert.ok(validateRackpadSqliteDatabase(db,"typed"));
  pruneAvailability("a", Date.now()+31*86400000);
  assert.equal(count("machineObservations"), 0);
  assert.equal(count("storageSources WHERE deviceId='d'"), 0);
});

test("only accepted DHCP observations update IPAM without claiming a complete snapshot", async () => {
  const { token } = await issue(["ingest"]);
  const url = labPath + "/observations";
  const row = observation();
  const value = { ...row.value, hostname: "office", ssid: "Office", vlanNumber: 102 };
  const first = { ...row, value };
  assert.equal((await call("POST", url, token, first, "lease")).statusCode, 201);
  assert.equal((await call("POST", url, token, first, "lease")).statusCode, 200);
  const other = { ...first, value: { ...value, hostname: "room" } };
  assert.equal((await call("POST", url, token, other, "lease")).statusCode, 409);
  const reserve = { ...first, kind: "dhcp.reservation" };
  assert.equal((await call("POST", url, token, reserve, "reservation")).statusCode, 201);
  assert.equal(count("ipamObservations WHERE source='machine:collector' AND labId='a'"), 2);
  const record = db.prepare("SELECT record FROM ipamObservations WHERE kind='dhcp.lease'").pluck().get() as string;
  assert.deepEqual(JSON.parse(record).value, value);
  assert.equal(count("ipamSnapshotMarks"), 0);
  assert.equal(count("ipAssignments"), 0);
  assert.equal(count("discoveryPresence"), 0);
});

test("a second key for the same observation remains bound even after a conflict", async () => {
  const { token } = await issue(["ingest"]);
  const url = labPath + "/observations";
  const body = observation();
  const accepted = await call("POST", url, token, body, "first");
  assert.equal(accepted.statusCode, 201);
  const duplicate = await call("POST", url, token, body, "second");
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().conflictWith, accepted.json().id);
  const retry = await call("POST", url, token, body, "second");
  assert.equal(retry.statusCode, 409);
  assert.equal(retry.json().id, duplicate.json().id);
  const different = { ...body, observedAt: new Date(Date.parse(body.observedAt) - 1000).toISOString() };
  assert.equal((await call("POST", url, token, different, "second")).statusCode, 409);
  assert.equal(count("machineObservations WHERE conflictWith IS NULL"), 1);
  assert.equal(count("machineObservations WHERE conflictWith IS NOT NULL"), 2);
});

test("inventory proposals require independent apply permission and reject drift without partial changes", async () => {
  const proposer = await issue(["propose"]);
  const approver = await issue(["read","apply"],"approval");
  const url = labPath + "/proposals";
  const input = { kind: "create", batch: { labId: "a", devices: [{ key: "one", hostname: "New", deviceType: "server" }] } };
  const draft = await call("POST", url, proposer.token, input);
  assert.equal(draft.statusCode, 201, draft.body);
  assert.equal(count("devices WHERE hostname='New'"), 0);
  assert.equal((await call("POST", url, proposer.token, { ...input, batch: { ...input.batch, labId: "b" } })).statusCode, 403);
  const apply = url + "/" + draft.json().id + "/apply";
  assert.equal((await call("POST", apply, proposer.token)).statusCode, 403);
  const review = (await call("GET", url, approver.token)).json();
  assert.equal(review[0].summary.devices[0].hostname,"New");
  assert.equal((await call("POST", apply, approver.token)).statusCode, 200);
  assert.equal((await call("POST", apply, approver.token)).json().replay, true);
  assert.equal(count("devices WHERE hostname='New'"), 1);
  const change = await call("POST", url, proposer.token, { kind: "device-update", batch: {
    labId: "a", devices: [{ deviceId: "d", changes: { serial: "next" } }],
  } });
  db.exec("UPDATE devices SET serial='different' WHERE id='d'");
  assert.equal((await call("POST", url + "/" + change.json().id + "/apply", approver.token)).statusCode, 409);
  assert.equal(count("devices WHERE serial='different'"), 1);
});

test("signed webhooks deliver post-subscription events only, retry and expose terminal failure", async () => {
  const make = (url: string) => call("POST", adminPath + "/webhooks", browser, { name: "Events", url });
  for (const url of ["https://blocked.test/events","http://example.test","https://example.test/?token=value"])
    assert.equal((await make(url)).statusCode, 400);
  const webhook = await make("https://local.example.test/events");
  assert.equal(webhook.statusCode, 200);
  const { id, secret } = webhook.json();
  let attempts = 0;
  let verified = false;
  setPinnedRequestTransportForTests(async (_url, address, options) => {
    attempts++;
    const signature = createHmac("sha256",secret).update(options.headers["X-Rackpad-Timestamp"] + "." + options.body).digest("hex");
    verified = options.headers["X-Rackpad-Signature"] === "sha256=" + signature &&
      address.address === "10.10.1.1" && options.rejectUnauthorized &&
      JSON.parse(options.body!).event.kind === "ip.changed";
    return { statusCode: attempts === 2 ? 204 : 503 };
  });
  const now = Date.now();
  await deliverMachineWebhooks(now);
  assert.equal(attempts, 0);
  db.exec("UPDATE devices SET managementIp='10.0.0.9' WHERE id IN ('d','f')");
  assert.equal(attempts, 0);
  await deliverMachineWebhooks(now);
  await deliverMachineWebhooks(now+1);
  assert.equal(attempts, 1);
  assert.ok(verified);
  await deliverMachineWebhooks(now+15000);
  assert.equal(count("machineDeliveries WHERE state='delivered' AND attempts=2"), 1);
  db.exec("UPDATE devices SET managementIp='10.0.0.10' WHERE id='d'");
  for (let n=1;n<=6;n++) await deliverMachineWebhooks(now+n*3600000);
  const state = await call("GET", adminPath, browser);
  assert.equal(state.json().deliveries[0].state, "failed");
  assert.equal(state.json().deliveries[0].attempts, 5);
  assert.ok(!state.body.includes(secret));
  assert.doesNotMatch(state.body, /local.example.test|urlEnc|secretEnc/);
  assert.equal((await call("DELETE", adminPath + "/webhooks/" + id, browser)).statusCode, 200);
  assert.equal(count("machineDeliveries"), 0);
});

test("webhook rotation, blocked destinations and maintenance respect the selected lab", async () => {
  const created = await call("POST", adminPath + "/webhooks", browser,
    { name: "Local", url: "https://local.example.test/path" });
  const rotated = await call("POST", adminPath + "/webhooks/" + created.json().id + "/rotate", browser);
  assert.equal(rotated.statusCode, 200);
  assert.ok(rotated.json().secret !== created.json().secret);
  let sends = 0;
  setPinnedRequestTransportForTests(async () => {
    sends++;
    return { statusCode: 302, location: "https://redirect.example.test" };
  });
  db.exec("UPDATE devices SET status='maintenance', managementIp='10.0.0.9' WHERE id='d'");
  await deliverMachineWebhooks();
  assert.equal(count("machineDeliveries"), 0);
  db.exec("UPDATE devices SET status='online', managementIp='10.0.0.10' WHERE id='d'");
  await deliverMachineWebhooks();
  assert.equal(sends, 1);
  setNetworkHostLookupForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
  await deliverMachineWebhooks(Date.now()+16000);
  assert.equal(sends, 1);
  assert.equal(count("machineDeliveries WHERE state='pending' AND attempts=2"), 1);
});

test("raw native recovery drops stale service credentials and queued outbound work", async () => {
  const { restoreNativeBackup } = await import("../cli/restore-native-backup.js");
  const active = path.join(directory, "active.db");
  const source = path.join(directory, "raw.db");
  await db.backup(active);
  await issue(["read"]);
  await call("POST", adminPath + "/webhooks", browser, { name: "Hook", url: "https://local.example.test/path" });
  await db.backup(source);
  await restoreNativeBackup({ source, active });
  const restored = new Database(active, { readonly: true });
  try {
    assert.equal(restored.prepare("SELECT count(*) FROM machineTokens").pluck().get(), 0);
    assert.equal(restored.prepare("SELECT count(*) FROM machineWebhooks").pluck().get(), 0);
  } finally { restored.close(); }
});

test("logical and native snapshots retain observations and discard service authority", async () => {
  const { token } = await issue(["ingest"]);
  await call("POST", labPath + "/observations", token, observation(), "key");
  const webhook = (await call("POST", adminPath + "/webhooks", browser,
    { name: "Destination", url: "https://local.example.test/path" })).json();
  const tokenHash = db.prepare("SELECT tokenHash FROM machineTokens").pluck().get() as string;
  const exported = await call("GET", "/api/admin/export", browser);
  assert.ok([token,tokenHash,webhook.secret,"local.example.test"].every(value => !exported.body.includes(value)));
  const native = await createNativeBackup("admin");
  const file = path.join(directory,native.name);
  const raw = readFileSync(file);
  assert.ok([token,tokenHash,webhook.secret].every(value => !raw.includes(Buffer.from(value))));
  const snapshot = new Database(file);
  try {
    assert.equal(snapshot.prepare("SELECT count(*) FROM machineTokens").pluck().get(), 0);
    assert.equal(snapshot.prepare("SELECT count(*) FROM machineWebhooks").pluck().get(), 0);
    assert.equal(snapshot.prepare("SELECT count(*) FROM machineObservations").pluck().get(), 1);
    snapshot.exec(DOWNGRADE_TO_75);
    snapshot.exec("UPDATE schemaVersion SET version=75");
    assert.equal(validateRackpadSqliteDatabase(snapshot,"legacy"), 75);
  } finally { snapshot.close(); }
  const invalid = exported.json();
  invalid.data.machineObservations[0].value = "{}";
  assert.equal((await call("POST", "/api/admin/restore", browser, invalid)).statusCode, 422);
  assert.equal(count("machineTokens"), 1);
  const restored = await call("POST", "/api/admin/restore", browser, exported.json());
  assert.equal(restored.statusCode, 200);
  assert.equal(count("machineTokens"), 0);
  assert.equal(count("machineWebhooks"), 0);
  assert.equal(count("machineObservations"), 1);
  assert.equal((await call("GET","/api/v1/me",token)).statusCode, 401);
});
