import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const directory = mkdtempSync(path.join(os.tmpdir(), "rackpad-unraid-"));
process.env.DATABASE_PATH = path.join(directory, "fixture.db");
process.env.NODE_ENV = "test";
process.env.RACKPAD_SECRET_KEY = "synthetic-storage-fixture-key";
const { db } = await import("../db.js");
const { createApp } = await import("../app.js");
const { setPinnedRequestTransportForTests, setNetworkHostLookupForTests } = await import("../lib/net-guard.js");
const { pollStorage, storageSources } = await import("../lib/storage-observations.js");
const { mapUnraid } = await import("../lib/unraid.js");
const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
const app = await createApp();
let headers: Record<string,string>;
const apiKey = "synthetic-fixture-key";
const root = "/api/storage/observations/a";
const settings = { enabled: true, endpoint: "https://nas.example.test", apiKey };
const put = (path: string, payload: Record<string,unknown>) => app.inject({ method: "PUT", url: path, headers, payload });
const disk = { id: "one", name: "disk1", device: "sda", size: "2048", temp: 23, status: "DISK_OK" };
const data = {
  info: { os: { hostname: "test-nas" }, versions: { core: { unraid: "7" } } },
  array: { state: "STARTED", parityCheckStatus: { date: null, errors: 0, status: "NEVER_RUN" },
    disks: [disk], parities: [{ ...disk, id: "two", name: "parity", device: null, status: "DISK_NP_MISSING" }],
    caches: [{ ...disk, id: "three", name: "cache2", device: "sdb" }] },
  disks: ["sda","sdb"].map(device => ({ device: "/dev/" + device, name: "Model", serialNum: "serial-" + device,
    smartStatus: "OK", size: 2097152, temperature: 20 })),
};

before(async () => {
  const payload = { username: "admin", password: "storage-fixture-password", displayName: "Admin", loadDemoData: false };
  await app.inject({ method: "POST", url: "/api/auth/bootstrap", payload });
  const auth = await app.inject({ method: "POST", url: "/api/auth/login", payload });
  headers = { authorization: "Bearer " + auth.json().token };
  db.exec(`
    INSERT INTO labs (id,name) VALUES ('a','A'),('b','B');
    INSERT INTO devices (id,labId,hostname,deviceType) VALUES ('host','a','NAS','storage'),('foreign','b','Other','server');
    INSERT INTO storageDrives (id,labId,serial,capacityGb,interface,formFactor,createdAt,updatedAt)
    VALUES ('local','a','serial-sda',5,'sata','3.5','date','date'),('other','b','elsewhere',1,'sata','3.5','date','date');
  `);
  setNetworkHostLookupForTests(async () => [{ address: "10.20.0.5", family: 4 }]);
});
after(async () => {
  setNetworkHostLookupForTests(null);
  setPinnedRequestTransportForTests(null);
  await app.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("Unraid reports pool membership, SMART and parity without fabricating missing devices", () => {
  const view = mapUnraid(data);
  assert.equal(view.health, "failed");
  assert.equal(view.disks[0].model, "Model");
  assert.equal(view.disks[0].smart, "OK");
  assert.equal(view.disks[0].temperatureC, 23);
  assert.equal(view.disks[1].role, "parity");
  assert.equal(view.disks[1].health, "failed");
  assert.deepEqual(view.pools[1], { name: "cache", health: "healthy", disks: ["serial:serial-sdb"], datasets: [] });
  assert.throws(() => mapUnraid({ ...data, disks: [] }));
});

test("isolated storage refresh, overrides, freshness, failures and backup integrity", async () => {
  assert.equal((await app.inject({ url: root })).statusCode, 401);
  assert.equal((await put(root + "/foreign", settings)).statusCode, 404);
  assert.equal((await put(root + "/host", { ...settings, endpoint: "http://nas.example.test" })).statusCode, 400);
  assert.equal((await put(root + "/host", settings)).statusCode, 204);
  assert.equal((await put(root + "/host", { enabled: true, endpoint: "https://other.example.test" })).statusCode, 400);
  let calls = 0;
  setPinnedRequestTransportForTests(async (url, _ip, options) => {
    assert.equal(url.href, settings.endpoint + "/graphql");
    assert.equal(options.headers?.["x-api-key"], apiKey);
    assert.match(String(options.body), /query RackpadStorage/);
    assert.doesNotMatch(String(options.body), /mutation/);
    calls++;
    return { statusCode: 200, bodyText: JSON.stringify({ data }) };
  });
  await pollStorage();
  await pollStorage();
  assert.equal(calls, 1);
  const list = async () => (await app.inject({ url: root, headers })).json();
  const [first] = await list();
  assert.equal(first.stale, false);
  assert.equal(first.snapshot.disks[0].driveId, "local");
  assert.equal(JSON.stringify(first).includes(apiKey), false);
  assert.equal((await app.inject({ url: "/api/storage/observations/b", headers })).body, "[]");
  assert.equal(storageSources("a", Date.now() + 7200001)[0].stale, true);
  const mapping = { diskKey: first.snapshot.disks[0].key, driveId: "other", automatic: false };
  assert.equal((await put(root + "/host/mapping", mapping)).statusCode, 404);
  assert.equal((await put(root + "/host/mapping", { ...mapping, driveId: null })).statusCode, 204);
  assert.equal((await list())[0].snapshot.disks[0].driveId, null);
  const refresh = () => app.inject({ method: "POST", url: root + "/host/refresh", headers });
  assert.equal((await refresh()).statusCode, 204);
  assert.equal((await list())[0].snapshot.disks[0].manual, true);
  setPinnedRequestTransportForTests(async () => ({ statusCode: 200, bodyText: JSON.stringify({ data, errors: [{ message: apiKey }] }) }));
  const fail = await refresh();
  assert.equal(fail.statusCode, 502);
  assert.equal(fail.body.includes(apiKey), false);
  const [stale] = await list();
  assert.equal(stale.failed, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.snapshot.disks.length, 3);
  validateRackpadSqliteDatabase(db, "storage");
  db.prepare("UPDATE storageDiskMappings SET driveId='other'").run();
  assert.throws(() => validateRackpadSqliteDatabase(db, "foreign"));
  db.prepare("UPDATE storageDiskMappings SET driveId=NULL").run();
  db.prepare("UPDATE storageDiskMappings SET diskKey='absent'").run();
  assert.throws(() => validateRackpadSqliteDatabase(db, "missing disk"));
  db.prepare("UPDATE storageDiskMappings SET diskKey=?").run(mapping.diskKey);
  const backup = (await app.inject({ url: "/api/admin/export", headers })).json();
  assert.equal(backup.data.storageSources[0].secretEnc, undefined);
  assert.equal(JSON.stringify(backup).includes(apiKey), false);
  const invalid = structuredClone(backup);
  invalid.data.storageSources[0].labId = "b";
  const restore = (payload: typeof backup) => app.inject({ method: "POST", url: "/api/admin/restore", headers, payload });
  assert.equal((await restore(invalid)).statusCode, 422);
  assert.equal((await restore(backup)).statusCode, 200);
  assert.equal(storageSources("a")[0].enabled, false);
  assert.equal(storageSources("a")[0].hasKey, false);
  assert.equal(storageSources("a")[0].snapshot?.disks?.[0].manual, true);
  db.prepare("UPDATE devices SET labId='b' WHERE id='host'").run();
  assert.equal(storageSources("a").length, 0);
  assert.equal(storageSources("b").length, 0);
});
