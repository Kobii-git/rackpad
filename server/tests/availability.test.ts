import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

const directory = mkdtempSync(path.join(os.tmpdir(), "rackpad-availability-"));
process.env.DATABASE_PATH = path.join(directory, "fixture.db");
process.env.NODE_ENV = "test";
process.env.RACKPAD_SECRET_KEY = "synthetic-availability-key";
process.env.DISCOVERY_MAC_SCAN_MODE = "neighbor";
const { db } = await import("../db.js");
const { createApp } = await import("../app.js");
const { recordMonitorResult, setProbeTransportsForTests } = await import("../lib/monitoring.js");
const { saveAlertSettings, deliverAvailabilityEvents } = await import("../lib/alerts.js");
const { setPinnedRequestTransportForTests, setNetworkHostLookupForTests } = await import("../lib/net-guard.js");
const { availabilityHistory, pruneAvailability, recordAvailability } = await import("../lib/availability.js");
const { runDiscoveryScan, runDiscoveryScanSchedule } = await import("../routes/discovery.js");
const { setNeighborReaderForTests } = await import("../lib/neighbor-presence.js");
const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
const app = await createApp();
const password = "synthetic-availability-password";
let headers: Record<string, string>;
const history = "/api/device-monitors/history";
const request = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>, auth = headers) =>
  app.inject({ method, url, payload, headers: auth });
const count = (sql: string) => (db.prepare(`SELECT count(*) AS total FROM ${sql}`).get() as { total: number }).total;

before(async () => {
  const response = await request("POST", "/api/auth/bootstrap", { username: "admin", password,
    displayName: "Admin", loadDemoData: false }, {});
  assert.equal(response.statusCode, 201);
});
beforeEach(async () => {
  const response = await request("POST", "/api/auth/login", { username: "admin", password }, {});
  assert.equal(response.statusCode, 200);
  headers = { authorization: `Bearer ${response.json().token}` };
  saveAlertSettings({ enabled: false });
  db.exec(`
    DELETE FROM labs;
    DELETE FROM auditLog;
    INSERT INTO labs(id,name) VALUES('a','A'),('b','B');
    INSERT INTO devices(id,labId,hostname,deviceType,managementIp,macAddress)
      VALUES ('d','a','Target','server','10.10.0.2','02:11:22:33:44:55'),
        ('host','a','Host','server',NULL,NULL),('other','b','Foreign','server','10.10.0.2','02:11:22:33:44:55');
    UPDATE devices SET parentDeviceId='host' WHERE id='d';
    INSERT INTO deviceMonitors(id,deviceId,name,type,target,enabled,intervalMs)
      VALUES('m','d','Primary','icmp','10.10.0.2',1,60000);
    INSERT INTO vlans(id,labId,vlanId,name) VALUES('v','a',42,'LAN');
    INSERT INTO subnets(id,labId,cidr,name,vlanId) VALUES('s','a','10.10.0.0/24','Clients','v');
  `);
});
after(async () => {
  setNeighborReaderForTests(null);
  setProbeTransportsForTests(null);
  setPinnedRequestTransportForTests(null);
  setNetworkHostLookupForTests(null);
  await app.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("monitor and device rollups count samples and deduplicate transitions, independently per lab", async () => {
  for (const result of ["online", "offline", "offline", "online", "unknown"] as const) {
    await recordMonitorResult("m", { result, message: "private probe details" });
  }
  const response = await request("GET", history + "?labId=a&deviceId=d");
  assert.equal(response.statusCode, 200, response.body);
  assert.doesNotMatch(response.body, /Foreign|private probe details/);
  const { events, devices, monitors, policy } = response.json();
  assert.equal(policy.retentionDays, 30);
  assert.equal(policy.notifyInventory, false);
  assert.equal(monitors.length, 1);
  assert.equal(devices.length, 1);
  assert.deepEqual(monitors[0].stats.map((s: { uptime: number }) => s.uptime), [50, 50, 50]);
  assert.equal(monitors[0].stats[0].unknown, 1);
  assert.equal(devices[0].stats[0].unknown, 1);
  assert.equal(events.filter((e: { kind: string }) => e.kind === "monitor.offline").length, 1);
  const page = await request("GET", history + "?labId=a&before=" + events[1].sequence);
  assert.ok(page.json().events.every((e: { sequence: number }) => e.sequence < events[1].sequence));
  assert.equal(count("auditLog WHERE action='availability.read' AND labIds='[\"a\"]'"), 2);
});

test("hourly summaries separate 24h, 7d and 30d samples and cap unobserved outage time", async () => {
  const { listMonitors } = await import("../lib/monitoring.js");
  const [monitor] = listMonitors("d");
  const now = Date.UTC(2026, 10, 15, 12, 1);
  for (const [hours, result] of [[240, "online"], [48, "offline"], [0, "online"]] as const) {
    recordAvailability(monitor, { result, checkedAt: new Date(now - hours * 3600000).toISOString(), message: "fixture" });
  }
  const [summary] = availabilityHistory({ labId: "a", deviceId: "d", monitorId: null, before: null }, now).monitors;
  assert.deepEqual(summary.stats.map(row => row.uptime), [100, 50, 66.67]);
  assert.deepEqual(summary.stats.map(row => row.downMs), [0, 120000, 120000]);
  pruneAvailability("a", now + 31 * 86400000);
  assert.equal(count("monitorAvailability"), 0);
});

test("bounded downtime stays in the two original hours after a long collection gap", async () => {
  const { listMonitors } = await import("../lib/monitoring.js");
  const [monitor] = listMonitors("d");
  const now = Date.UTC(2026, 10, 15, 13);
  for (const [result, checkedAt] of [["offline", "2026-11-13T10:59:45.000Z"], ["online", new Date(now).toISOString()]] as const) {
    db.prepare("UPDATE devices SET status=? WHERE id='d'").run(result);
    recordAvailability(monitor, { result, checkedAt, message: "fixture" });
  }
  const report = availabilityHistory({ labId: "a", deviceId: "d", monitorId: null, before: null }, now);
  for (const summary of [report.devices[0], report.monitors[0]]) {
    assert.deepEqual(summary.stats.map(row => row.downMs), [0, 120000, 120000]);
    assert.deepEqual(summary.stats.map(row => row.uptime), [100, 50, 50]);
  }
  for (const table of ["deviceAvailability", "monitorAvailability"]) {
    assert.deepEqual(db.prepare(`SELECT hour,downMs,upCount+downCount+unknownCount AS samples FROM ${table} ORDER BY hour`).all(), [
      { hour: "2026-11-13T10:00:00.000Z", downMs: 15000, samples: 1 },
      { hour: "2026-11-13T11:00:00.000Z", downMs: 105000, samples: 0 },
      { hour: "2026-11-15T13:00:00.000Z", downMs: 0, samples: 1 },
    ]);
  }
});

test("VLAN and SSID updates emit only when associations change", () => {
  db.exec(`INSERT INTO ports(id,deviceId,name,position,kind) VALUES('p','d','LAN',1,'rj45');
    UPDATE ports SET vlanId='v' WHERE id='p';
    UPDATE ports SET vlanId='v' WHERE id='p';
    INSERT INTO wifiSsids(id,labId,name) VALUES('wifi','a','Clients');
    INSERT INTO wifiClientAssociations(clientDeviceId,apDeviceId,ssidId) VALUES('d','host','wifi');
    UPDATE wifiClientAssociations SET ssidId='wifi' WHERE clientDeviceId='d';
    UPDATE wifiClientAssociations SET ssidId=NULL WHERE clientDeviceId='d';`);
  assert.equal(count("availabilityEvents WHERE kind='vlan.changed' AND deviceId='d'"), 1);
  assert.equal(count("availabilityEvents WHERE kind='ssid.changed' AND deviceId='d'"), 2);
});

test("maintenance suppresses host and guest dispatch, inventory uses existing channel once", async () => {
  const sent: string[] = [];
  setNetworkHostLookupForTests(async () => [{ address: "10.1.1.1", family: 4 }]);
  setPinnedRequestTransportForTests(async (_url, _address, options) => {
    sent.push(String(options.body));
    return { statusCode: 200 };
  });
  saveAlertSettings({ enabled: true, discordWebhookUrl: "https://alerts.example.test/hook" });
  assert.equal((await request("POST", history + "/settings", { labId: "a", notifyInventory: true, retentionDays: 90 })).statusCode, 200);
  const snooze = await request("POST", history + "/maintenance",
    { deviceId: "host", endsAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(snooze.statusCode, 200, snooze.body);
  await recordMonitorResult("m", { result: "offline", message: "down" });
  db.exec("UPDATE devices SET managementIp='10.10.0.5' WHERE id='d'");
  await deliverAvailabilityEvents();
  assert.equal(sent.length, 0);
  assert.equal(count("availabilityEvents WHERE suppressed=1"), 2);
  await request("POST", history + "/maintenance", { deviceId: "host", endsAt: null });
  db.exec("UPDATE devices SET managementIp='10.10.0.6' WHERE id='d'; UPDATE devices SET managementIp='10.10.0.6' WHERE id='d'");
  await deliverAvailabilityEvents();
  await deliverAvailabilityEvents();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ip.changed/);
  assert.equal(count("availabilityEvents WHERE notificationState='delivered'"), 1);
  db.exec("DELETE FROM devices WHERE id='d'");
  assert.equal(count("availabilityEvents WHERE kind='device.removed' AND deviceId='d'"), 1);
});

test("history permissions, retention and cross-lab isolation", async () => {
  const created = await request("POST", "/api/users", { username: "viewer", password,
    displayName: "Viewer", role: "viewer", labAccess: [{ labId: "a", role: "viewer" }] });
  assert.equal(created.statusCode, 201, created.body);
  const login = await request("POST", "/api/auth/login", { username: "viewer", password }, {});
  const viewer = { authorization: `Bearer ${login.json().token}` };
  assert.equal((await request("GET", history + "?labId=a", undefined, {})).statusCode, 401);
  assert.equal((await request("GET", history + "?labId=b", undefined, viewer)).statusCode, 403);
  assert.equal((await request("GET", history + "?labId=a&deviceId=other", undefined, viewer)).json().events.length, 0);
  assert.equal((await request("POST", history + "/settings", { labId: "a", retentionDays: 90 }, viewer)).statusCode, 403);
  assert.equal((await request("POST", history + "/maintenance", { deviceId: "d", endsAt: null }, viewer)).statusCode, 403);
  assert.equal((await request("POST", history + "/settings", { labId: "a", retentionDays: 91 })).statusCode, 400);
  assert.equal(pruneAvailability("a", Date.now() + 31 * 86_400_000), 2);
  assert.equal(count("availabilityEvents WHERE labId='b'"), 1);
  assert.equal(count("availabilityEvents WHERE labId='a'"), 0);
});

test("scheduled passive ARP is interface-scoped, excludes reserved IPs and never probes or auto-imports", async () => {
  const header = "IP address HW type Flags HW address Mask Device\n";
  const line = (ip: string, mac = "02:11:22:33:44:55", name = "eth0.42") =>
    `10.10.0.${ip} 0x1 0x2 ${mac} * ${name}\n`;
  let table = header + line("2") + line("4", "02:11:22:33:44:66", "eth1") + line("7") +
    line("8", "00:00:00:00:00:00") + line("9", "02:aa:22:33:44:77");
  let probes = 0;
  setProbeTransportsForTests({ spawn: () => { probes++; throw new Error("No probe expected"); } });
  setNeighborReaderForTests({ localCidrs: name => name === "eth0.42" ? ["10.10.0.1/24"] : [],
    table: async () => table });
  db.exec("INSERT INTO ipAssignments(id,subnetId,ipAddress,assignmentType,skipDiscovery) VALUES('r','s','10.10.0.7','reserved',1)");
  const target = { labId: "a", cidr: "10.10.0.0/24", neighborInterface: "eth0.42" };
  const saved = await request("POST", "/api/discovery/schedules", target);
  assert.equal(saved.statusCode, 201, saved.body);
  const run = async () => {
    await new Promise(resolve => setTimeout(resolve, 3));
    return runDiscoveryScanSchedule(saved.json().id, { force: true });
  };
  assert.equal((await run()).scan?.discoveredCount, 2);
  await run();
  assert.equal(count("availabilityEvents WHERE kind='presence.discovered'"), 2);
  assert.equal(count("discoveredDevices"), 2);
  assert.equal(count("devices"), 3);
  table = header + line("3");
  await run();
  assert.equal(count("availabilityEvents WHERE kind='ip.changed' AND deviceId='d' AND vlanId='v'"), 1);
  assert.equal(count("discoveredDevices"), 2);
  table = "incomplete";
  await assert.rejects(run, /incomplete/i);
  assert.equal(count("availabilityEvents WHERE kind='presence.disappeared'"), 0);
  table = header + line("3");
  await run();
  await run();
  assert.equal(count("availabilityEvents WHERE kind='presence.disappeared'"), 1);
  assert.equal(probes, 0);
  await assert.rejects(runDiscoveryScan("b", target.cidr, target.neighborInterface), /configured/);
  await assert.rejects(runDiscoveryScan("a", target.cidr, "eth1"), /configured/);
  await assert.rejects(runDiscoveryScan("a", target.cidr, "../invalid"), /invalid/);
  const detail = (await request("GET", history + "?labId=a&deviceId=d")).json();
  assert.equal(detail.presence.length, 1);
  assert.equal(detail.presence[0].ipAddress, "10.10.0.3");
  assert.equal(detail.presence[0].source, "arp:eth0.42");
});

test("native validation and logical restore preserve history, reject cross-lab mutations, never replay alerts", async () => {
  await recordMonitorResult("m", { result: "online", message: "fixture" });
  assert.ok(validateRackpadSqliteDatabase(db, "Fixture"));
  const snapshot = (await request("GET", "/api/admin/export")).json();
  const bad = structuredClone(snapshot);
  bad.data.monitorAvailability[0].labId = "b";
  assert.equal((await request("POST", "/api/admin/restore", bad)).statusCode, 422);
  snapshot.data.availabilityEvents[0].notificationState = "pending";
  const restored = await request("POST", "/api/admin/restore", snapshot);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(count("availabilityEvents"), snapshot.data.availabilityEvents.length);
  assert.equal(count("availabilityEvents WHERE notificationState='pending'"), 0);
  assert.equal(count("monitorAvailability"), 1);
  db.exec("UPDATE monitorAvailability SET labId='b'");
  assert.throws(() => validateRackpadSqliteDatabase(db, "Invalid"), /availability/);
});
