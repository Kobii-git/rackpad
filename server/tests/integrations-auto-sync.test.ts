import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IntegrationImportableDevice, IntegrationInventory } from "../lib/integrations/inventory.js";
import { validateRackpadSqliteDatabase } from "../lib/native-backup-validation.js";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "rackpad-autosync-tests-"));
process.env.DATABASE_PATH = path.join(tempDir, "rackpad-autosync-test.db");
process.env.NODE_ENV = "test";
process.env.OIDC_ENABLED = "0";
process.env.RACKPAD_SECRET_KEY = "rackpad-autosync-test-secret";

const { createApp } = await import("../app.js");
const { db } = await import("../db.js");
const { setBootstrapState } = await import("../lib/auth.js");
const { setIntegrationClientOverrideForTests } =
  await import("../lib/integrations/inventory.js");
const {
  applyIntegrationDeviceSync,
  buildIntegrationDeviceSyncPlan,
  filterImportableDevicesForConnection,
  sanitizeImportableDevices,
} = await import("../lib/integrations/device-sync.js");
const { cronMatches, isValidCronExpression, parseCronExpression } =
  await import("../lib/integrations/cron.js");
const {
  findDueIntegrationSyncSchedules,
  runDueIntegrationAutoSyncs,
  runIntegrationSyncSchedule,
  withIntegrationSyncLock,
} = await import("../lib/integrations/auto-sync.js");

type AppInstance = Awaited<ReturnType<typeof createApp>>;

let app: AppInstance;

beforeEach(async () => {
  resetDatabase();
  app = await createApp();
});

afterEach(async () => {
  setIntegrationClientOverrideForTests("opnsense", null);
  setIntegrationClientOverrideForTests("unifi", null);
  setIntegrationClientOverrideForTests("proxmox", null);
  await app.close();
});

after(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("cron expressions parse presets, steps, ranges, and reject junk", () => {
  const everyFifteen = parseCronExpression("*/15 * * * *");
  assert.ok(cronMatches(everyFifteen, new Date(Date.UTC(2026, 7, 15, 10, 30))));
  assert.ok(
    !cronMatches(everyFifteen, new Date(Date.UTC(2026, 7, 15, 10, 31))),
  );

  const dailyTwo = parseCronExpression("0 2 * * *");
  assert.ok(cronMatches(dailyTwo, new Date(Date.UTC(2026, 7, 15, 2, 0))));
  assert.ok(!cronMatches(dailyTwo, new Date(Date.UTC(2026, 7, 15, 3, 0))));

  const weeklySunday = parseCronExpression("0 2 * * 7");
  assert.ok(
    cronMatches(weeklySunday, new Date(Date.UTC(2026, 7, 16, 2, 0))),
  );
  assert.ok(
    !cronMatches(weeklySunday, new Date(Date.UTC(2026, 7, 17, 2, 0))),
  );

  const workHours = parseCronExpression("0 9-17/2 * * 1-5");
  assert.ok(cronMatches(workHours, new Date(Date.UTC(2026, 7, 17, 11, 0))));
  assert.ok(
    !cronMatches(workHours, new Date(Date.UTC(2026, 7, 16, 11, 0))),
  );

  assert.ok(isValidCronExpression("30 4 1,15 * *"));
  assert.ok(!isValidCronExpression("* * * *"));
  assert.ok(!isValidCronExpression("61 * * * *"));
  assert.ok(!isValidCronExpression("*/0 * * * *"));
  assert.ok(!isValidCronExpression("banana * * * *"));
});

test("device inventory sanitizes addresses, deduplicates ports, and honors toggles", () => {
  const warnings: string[] = [];
  const [sanitized] = sanitizeImportableDevices(
    [
      {
        name: "edge-switch",
        deviceType: "switch",
        macAddress: "not-a-mac",
        ipAddress: "999.1.2.3",
        ports: [
          {
            name: "Port 1",
            kind: "rj45",
            linkState: "up",
            ipAddresses: ["192.168.1.10", "192.168.1.10", "300.1.1.1"],
          },
          { name: "port 1", kind: "rj45", linkState: "down" },
        ],
      },
    ],
    warnings,
  );
  assert.equal(sanitized?.macAddress, null);
  assert.equal(sanitized?.ipAddress, null);
  assert.equal(sanitized?.ports.length, 1);
  assert.deepEqual(sanitized?.ports[0]?.ipAddresses, ["192.168.1.10"]);
  assert.match(warnings.join(" "), /invalid MAC/i);
  assert.match(warnings.join(" "), /invalid IPv4/i);
  assert.match(warnings.join(" "), /duplicate port/i);

  const devices = [
    { ...sanitized!, deviceType: "switch" as const },
    { ...sanitized!, name: "host", deviceType: "server" as const },
    { ...sanitized!, name: "guest", deviceType: "vm" as const },
  ];
  assert.deepEqual(
    filterImportableDevicesForConnection(
      {
        syncSwitches: false,
        syncGateways: true,
        syncAccessPoints: true,
        syncHosts: true,
        syncGuests: false,
      },
      devices,
    ).map((device) => device.name),
    ["host"],
  );
});

function integrationDevice(
  input: Pick<
    IntegrationImportableDevice,
    "name" | "deviceType" | "macAddress"
  > &
    Partial<IntegrationImportableDevice>,
): IntegrationImportableDevice {
  return {
    model: null,
    ipAddress: null,
    serial: null,
    firmware: null,
    online: true,
    ports: [],
    ...input,
  };
}

test("controller imports keep management IP ownership and report conflicts", () => {
  const labId = "lab_import_ip_ownership";
  const otherLab = "lab_import_ip_other";
  const subnetId = "sub_import_ip";
  const otherSubnet = "sub_import_ip_other";
  const reservedIp = "192.0.2.12";
  const managedIp = "192.0.2.13";
  for (const [id, subnet] of [[labId, subnetId], [otherLab, otherSubnet]]) {
    db.prepare("INSERT INTO labs (id, name) VALUES (?, ?)").run(id, id);
    db.prepare("INSERT INTO subnets (id, labId, cidr, name) VALUES (?, ?, ?, ?)")
      .run(subnet, id, "192.0.2.0/24", "Fixture subnet");
  }

  const reserve = db.prepare(`
    INSERT INTO ipAssignments (id, subnetId, ipAddress, assignmentType, allocationMode)
    VALUES (?, ?, ?, 'reserved', 'static')
  `);
  reserve.run("ip_import_reserved", subnetId, reservedIp);
  reserve.run("ip_other_lab", otherSubnet, managedIp);
  const port = {
    name: "eth0",
    kind: "rj45",
    speed: "1G",
    linkState: "up",
  } as const;
  const result = applyIntegrationDeviceSync({
    labId, wifi: null, vendor: "Proxmox", actor: "test",
    importableDevices: [
      integrationDevice({
        name: "reserved-address", deviceType: "server", macAddress: null,
        ipAddress: reservedIp, ports: [{ ...port, ipAddresses: [reservedIp] }],
      }),
      integrationDevice({
        name: "first-owner", deviceType: "server", macAddress: null,
        ipAddress: managedIp, ports: [{ ...port, ipAddresses: [managedIp] }],
      }),
      integrationDevice({
        name: "second-owner", deviceType: "server", macAddress: null, ipAddress: managedIp,
      }),
    ],
  });

  assert.equal(result.createdDeviceIds.length, 3);
  assert.equal(result.createdPortCount, 2);
  assert.equal(result.createdIpAssignmentIds.length, 1);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0], /192\.0\.2\.12.*reserved-address.*already documented/);
  assert.match(result.skipped[1], /192\.0\.2\.13.*second-owner.*already documented/);
  const devices = db.prepare("SELECT hostname, managementIp FROM devices WHERE labId = ? ORDER BY hostname").all(labId);
  assert.deepEqual(devices, [
    { hostname: "first-owner", managementIp: managedIp },
    { hostname: "reserved-address", managementIp: null },
    { hostname: "second-owner", managementIp: null },
  ]);
  const assignments = db.prepare(`
    SELECT ipAssignments.ipAddress, ipAssignments.assignmentType, devices.hostname, ports.name AS port
    FROM ipAssignments
    LEFT JOIN devices ON devices.id = ipAssignments.deviceId
    LEFT JOIN ports ON ports.id = ipAssignments.portId
    WHERE ipAssignments.subnetId = ? ORDER BY ipAssignments.ipAddress
  `).all(subnetId);
  assert.deepEqual(assignments, [
    { ipAddress: reservedIp, assignmentType: "reserved", hostname: null, port: null },
    { ipAddress: managedIp, assignmentType: "device", hostname: "first-owner", port: "eth0" },
  ]);
});

test("controller IPs honor technical addresses, DHCP scope and static overrides", () => {
  const labId = "lab_import_scope";
  const subnetId = "sub_import_scope";
  db.prepare("INSERT INTO labs (id,name) VALUES (?,?)").run(labId, "Scopes");
  db.prepare("INSERT INTO subnets (id,labId,cidr,name,gateway) VALUES (?,?,'192.0.2.0/24','LAN','192.0.2.1')").run(subnetId,labId);
  db.prepare("INSERT INTO dhcpScopes (id,subnetId,name,startIp,endIp) VALUES ('scope_test_ip',?,'Pool','192.0.2.50','192.0.2.99')").run(subnetId);
  db.prepare("INSERT INTO ipZones (id,subnetId,kind,startIp,endIp) VALUES ('zone_test_ip',?,'static','192.0.2.60','192.0.2.69')").run(subnetId);
  const result = applyIntegrationDeviceSync({
    labId, wifi: null, vendor: "Proxmox", actor: "test",
    importableDevices: [integrationDevice({
      name: "scope-owner", deviceType: "server", macAddress: null, ipAddress: "192.0.2.1",
      ports: [{ name: "eth0", kind: "rj45", speed: "1G", linkState: "up",
        ipAddresses: ["192.0.2.1", "192.0.2.51", "192.0.2.60"] }],
    })],
  });
  assert.match(result.skipped.join(" "), /gateway/);
  assert.deepEqual(db.prepare("SELECT managementIp FROM devices WHERE labId=?").get(labId), { managementIp: null });
  assert.deepEqual(db.prepare("SELECT ipAddress,allocationMode,dhcpScopeId FROM ipAssignments WHERE subnetId=? ORDER BY ipAddress").all(subnetId), [
    {ipAddress: "192.0.2.51", allocationMode: "dhcp-reservation", dhcpScopeId: "scope_test_ip"},
    {ipAddress: "192.0.2.60", allocationMode: "static", dhcpScopeId: null},
  ]);
});

test("same-name controller devices remain distinct when MACs identify them", () => {
  db.prepare("INSERT INTO labs (id, name) VALUES ('lab_identity', 'Identity')").run();
  const devices = [
    integrationDevice({
      providerRecordId: "device:first",
      name: "shared-name",
      deviceType: "switch",
      macAddress: "AA:BB:CC:DD:EE:01",
    }),
    integrationDevice({
      providerRecordId: "device:second",
      name: "shared-name",
      deviceType: "ap",
      macAddress: "AA:BB:CC:DD:EE:02",
    }),
  ];

  const preview = buildIntegrationDeviceSyncPlan({
    labId: "lab_identity",
    importableDevices: devices,
    wifi: null,
  });
  assert.deepEqual(
    preview.devices.map((entry) => [entry.providerRecordId, entry.action]),
    [
      ["device:first", "create"],
      ["device:second", "create"],
    ],
  );

  const applied = applyIntegrationDeviceSync({
    labId: "lab_identity",
    importableDevices: devices,
    wifi: null,
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(applied.createdDeviceIds.length, 2);
  assert.deepEqual(applied.skipped, []);
  assert.deepEqual(
    db
      .prepare(
        "SELECT hostname, macAddress FROM devices WHERE labId = 'lab_identity' ORDER BY macAddress",
      )
      .all(),
    [
      { hostname: "shared-name", macAddress: "AA:BB:CC:DD:EE:01" },
      { hostname: "shared-name", macAddress: "AA:BB:CC:DD:EE:02" },
    ],
  );
  assert.ok(
    buildIntegrationDeviceSyncPlan({
      labId: "lab_identity",
      importableDevices: devices,
      wifi: null,
    }).devices.every((entry) => entry.action === "exists"),
  );
});

test("dependents keep the exact same-name host identity and require its selection", () => {
  db.prepare("INSERT INTO labs (id, name) VALUES ('lab_dependency', 'Dependency')").run();
  db.prepare(
    `INSERT INTO devices
      (id, labId, hostname, displayName, deviceType, macAddress, status, placement, heightU)
     VALUES ('existing_host', 'lab_dependency', 'shared-host', 'shared-host', 'server',
       'AA:BB:CC:DD:EE:31', 'unknown', 'room', 1)`,
  ).run();
  const devices = [
    integrationDevice({
      providerRecordId: "device:new-host",
      name: "shared-host",
      deviceType: "server",
      macAddress: "AA:BB:CC:DD:EE:32",
    }),
    integrationDevice({
      providerRecordId: "device:new-guest",
      name: "guest-on-new-host",
      deviceType: "vm",
      macAddress: null,
      parentName: "shared-host",
    }),
  ];
  const virtualSwitches = [
    {
      providerRecordId: "virtual-switch:new-host",
      name: "vmbr0",
      hostName: "shared-host",
      kind: "external" as const,
      notes: null,
    },
  ];
  const preview = buildIntegrationDeviceSyncPlan({
    labId: "lab_dependency",
    importableDevices: devices,
    wifi: null,
    virtualSwitches,
  });
  assert.ok(
    [...preview.devices, ...preview.virtualSwitches].every(
      (entry) => entry.action === "create",
    ),
  );

  const dependentOnly = applyIntegrationDeviceSync({
    labId: "lab_dependency",
    importableDevices: devices,
    wifi: null,
    virtualSwitches,
    selectedProviderRecordIds: new Set(["device:new-guest"]),
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(dependentOnly.createdDeviceIds.length, 0);
  assert.match(dependentOnly.skipped.join(" "), /must be selected/i);

  const applied = applyIntegrationDeviceSync({
    labId: "lab_dependency",
    importableDevices: devices,
    wifi: null,
    virtualSwitches,
    selectedProviderRecordIds: new Set([
      "device:new-host",
      "device:new-guest",
      "virtual-switch:new-host",
    ]),
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(applied.createdDeviceIds.length, 2);
  assert.equal(applied.createdVirtualSwitchIds.length, 1);
  assert.deepEqual(applied.skipped, []);
  assert.deepEqual(
    db
      .prepare(
        `SELECT parent.macAddress AS parentMac
         FROM devices child
         JOIN devices parent ON parent.id = child.parentDeviceId
         WHERE child.labId = 'lab_dependency'
           AND child.hostname = 'guest-on-new-host'`,
      )
      .get(),
    { parentMac: "AA:BB:CC:DD:EE:32" },
  );
  assert.deepEqual(
    db
      .prepare(
        `SELECT host.macAddress AS hostMac
         FROM virtualSwitches
         JOIN devices host ON host.id = virtualSwitches.hostDeviceId
         WHERE virtualSwitches.id = ?`,
      )
      .get(applied.createdVirtualSwitchIds[0]),
    { hostMac: "AA:BB:CC:DD:EE:32" },
  );
});

test("apply-time matches are reported as skips for preview selections", () => {
  db.prepare("INSERT INTO labs (id, name) VALUES ('lab_race', 'Race')").run();
  const source = integrationDevice({
    providerRecordId: "device:race",
    name: "race-host",
    deviceType: "server",
    macAddress: "AA:BB:CC:DD:EE:41",
  });
  assert.equal(
    buildIntegrationDeviceSyncPlan({
      labId: "lab_race",
      importableDevices: [source],
      wifi: null,
    }).devices[0].action,
    "create",
  );
  db.prepare(
    `INSERT INTO devices
      (id, labId, hostname, displayName, deviceType, macAddress, status, placement, heightU)
     VALUES ('raced_host', 'lab_race', 'race-host', 'race-host', 'server',
       'AA:BB:CC:DD:EE:41', 'unknown', 'room', 1)`,
  ).run();

  const applied = applyIntegrationDeviceSync({
    labId: "lab_race",
    importableDevices: [source],
    wifi: null,
    selectedProviderRecordIds: new Set(["device:race"]),
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(applied.createdDeviceIds.length, 0);
  assert.match(applied.skipped.join(" "), /now matches.*pull inventory/i);
});

test("MAC-less guests use parent scope while ambiguous records stay blocked", () => {
  db.prepare("INSERT INTO labs (id, name) VALUES ('lab_scope', 'Scope')").run();
  const scopedDevices = [
    integrationDevice({
      providerRecordId: "device:host-a",
      name: "host-a",
      deviceType: "server",
      macAddress: "AA:BB:CC:DD:EE:11",
    }),
    integrationDevice({
      providerRecordId: "device:host-b",
      name: "host-b",
      deviceType: "server",
      macAddress: "AA:BB:CC:DD:EE:12",
    }),
    integrationDevice({
      providerRecordId: "device:guest-a",
      name: "worker",
      deviceType: "vm",
      macAddress: null,
      parentName: "host-a",
    }),
    integrationDevice({
      providerRecordId: "device:guest-b",
      name: "worker",
      deviceType: "vm",
      macAddress: null,
      parentName: "host-b",
    }),
  ];
  assert.ok(
    buildIntegrationDeviceSyncPlan({
      labId: "lab_scope",
      importableDevices: scopedDevices,
      wifi: null,
    }).devices.every((entry) => entry.action === "create"),
  );
  const applied = applyIntegrationDeviceSync({
    labId: "lab_scope",
    importableDevices: scopedDevices,
    wifi: null,
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(applied.createdDeviceIds.length, 4);
  assert.deepEqual(
    db
      .prepare(
        `SELECT child.hostname, parent.hostname AS parent
         FROM devices child
         JOIN devices parent ON parent.id = child.parentDeviceId
         WHERE child.labId = 'lab_scope'
         ORDER BY parent.hostname`,
      )
      .all(),
    [
      { hostname: "worker", parent: "host-a" },
      { hostname: "worker", parent: "host-b" },
    ],
  );

  const ambiguous = [
    integrationDevice({
      providerRecordId: "device:ambiguous-a",
      name: "no-identity",
      deviceType: "switch",
      macAddress: null,
    }),
    integrationDevice({
      providerRecordId: "device:ambiguous-b",
      name: "no-identity",
      deviceType: "switch",
      macAddress: null,
    }),
  ];
  const ambiguousPlan = buildIntegrationDeviceSyncPlan({
    labId: "lab_scope",
    importableDevices: ambiguous,
    wifi: null,
  });
  assert.equal(ambiguousPlan.devices.length, 2);
  assert.ok(
    ambiguousPlan.devices.every(
      (entry) => entry.action === "conflict" && entry.reason,
    ),
  );
  const ambiguousApply = applyIntegrationDeviceSync({
    labId: "lab_scope",
    importableDevices: ambiguous,
    wifi: null,
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(ambiguousApply.createdDeviceIds.length, 0);
  assert.equal(ambiguousApply.skipped.length, 2);
});

test("manual name-only matches are protected and missing switch hosts are reported", () => {
  db.prepare("INSERT INTO labs (id, name) VALUES ('lab_manual', 'Manual')").run();
  db.prepare(
    `INSERT INTO devices
      (id, labId, hostname, displayName, deviceType, status, placement, heightU)
     VALUES ('manual_device', 'lab_manual', 'manual-switch', 'Manual switch', 'switch', 'unknown', 'room', 1)`,
  ).run();
  const source = integrationDevice({
    providerRecordId: "device:manual-match",
    name: "manual-switch",
    deviceType: "switch",
    macAddress: "AA:BB:CC:DD:EE:21",
  });
  const preview = buildIntegrationDeviceSyncPlan({
    labId: "lab_manual",
    importableDevices: [source],
    wifi: null,
    virtualSwitches: [
      {
        providerRecordId: "virtual-switch:missing",
        name: "vmbr0",
        hostName: "missing-host",
        kind: "external",
        notes: null,
      },
    ],
  });
  assert.equal(preview.devices[0].action, "exists");
  assert.equal(preview.devices[0].existingId, "manual_device");
  assert.equal(preview.virtualSwitches[0].action, "conflict");
  assert.match(preview.virtualSwitches[0].reason ?? "", /host.*unavailable/i);

  const applied = applyIntegrationDeviceSync({
    labId: "lab_manual",
    importableDevices: [],
    wifi: null,
    virtualSwitches: [
      {
        providerRecordId: "virtual-switch:missing",
        name: "vmbr0",
        hostName: "missing-host",
        kind: "external",
        notes: null,
      },
    ],
    vendor: "Controller",
    actor: "test",
  });
  assert.equal(applied.createdVirtualSwitchIds.length, 0);
  assert.match(applied.skipped.join(" "), /host.*unavailable/i);
});

test("multiple schedules per connection are admin-only and validated", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const secondLabId = await createLab(adminToken, "Second lab");
  const editorToken = await createUserAndLogin(adminToken, {
    username: "autosync-editor",
    displayName: "Auto-sync Editor",
    password: "autosync-editor-1",
    role: "editor",
  });
  const created = await createConnection(adminToken, {
    labId,
    provider: "opnsense",
    name: "Edge firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });

  const editorAttempt = await app.inject({
    method: "POST",
    url: "/api/integrations/schedules",
    headers: authHeaders(editorToken),
    payload: {
      connectionId: created.id,
      name: "Hourly",
      cron: "0 * * * *",
    },
  });
  assert.equal(editorAttempt.statusCode, 403);

  const badCron = await app.inject({
    method: "POST",
    url: "/api/integrations/schedules",
    headers: authHeaders(adminToken),
    payload: { connectionId: created.id, name: "Bad", cron: "not a cron" },
  });
  assert.equal(badCron.statusCode, 400);

  const badLab = await app.inject({
    method: "POST",
    url: "/api/integrations/schedules",
    headers: authHeaders(adminToken),
    payload: {
      connectionId: created.id,
      name: "Bad lab",
      cron: "0 * * * *",
      labIds: ["lab_missing"],
    },
  });
  assert.equal(badLab.statusCode, 422);

  // Two schedules with different labs and cadences on one connection.
  const hourly = await createSchedule(adminToken, {
    connectionId: created.id,
    name: "Hourly main lab",
    cron: "0 * * * *",
    mode: "merge",
    labIds: [labId],
  });
  const nightly = await createSchedule(adminToken, {
    connectionId: created.id,
    name: "Nightly staging",
    cron: "0 2 * * *",
    mode: "skip",
    labIds: [secondLabId],
  });
  assert.notEqual(hourly.id, nightly.id);

  const listResponse = await app.inject({
    method: "GET",
    url: `/api/integrations/schedules?connectionId=${created.id}`,
    headers: authHeaders(adminToken),
  });
  assert.equal(listResponse.statusCode, 200);
  const schedules = JSON.parse(listResponse.body) as Array<{
    id: string;
    name: string;
    mode: string;
    labIds: string[];
  }>;
  assert.equal(schedules.length, 2);
  assert.deepEqual(schedules.map((entry) => entry.mode).sort(), [
    "merge",
    "skip",
  ]);

  const mirrorAttempt = await app.inject({
    method: "POST",
    url: "/api/integrations/schedules",
    headers: authHeaders(adminToken),
    payload: {
      connectionId: created.id,
      name: "Unsafe mirror",
      cron: "0 3 * * *",
      mode: "mirror",
      labIds: [labId],
    },
  });
  assert.equal(mirrorAttempt.statusCode, 400);
  assert.match(mirrorAttempt.body, /merge, skip/);

  const patched = await app.inject({
    method: "PATCH",
    url: `/api/integrations/schedules/${hourly.id}`,
    headers: authHeaders(adminToken),
    payload: { cron: "*/30 * * * *", name: "Half-hourly" },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(
    (JSON.parse(patched.body) as { cron: string }).cron,
    "*/30 * * * *",
  );

  const deleted = await app.inject({
    method: "DELETE",
    url: `/api/integrations/schedules/${nightly.id}`,
    headers: authHeaders(adminToken),
  });
  assert.equal(deleted.statusCode, 204);
});

test("schedule runs populate their own target labs and honor modes", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const secondLabId = await createLab(adminToken, "Second lab");
  const created = await createConnection(adminToken, {
    labId,
    provider: "opnsense",
    name: "Edge firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const mergeSchedule = await createSchedule(adminToken, {
    connectionId: created.id,
    name: "Merge both labs",
    cron: "*/15 * * * *",
    mode: "merge",
    labIds: [labId, secondLabId],
  });
  const skipSchedule = await createSchedule(adminToken, {
    connectionId: created.id,
    name: "Updater",
    cron: "0 * * * *",
    mode: "skip",
    labIds: [labId],
  });
  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => ({ product: "OPNsense", version: "25.7", summary: {} }),
    fetchInventory: async () => ({
      collection: {
        vlans: [{ vlanNumber: 10, name: "Servers" }],
        subnets: [{ cidr: "10.0.10.0/24", name: "Servers", vlanNumber: 10 }],
        dhcpScopes: [],
      },
      devices: [],
      warnings: [],
    }),
  });

  const mergeRun = await runIntegrationSyncSchedule(mergeSchedule.id);
  assert.equal(mergeRun.status, "ok", mergeRun.message);
  for (const targetLab of [labId, secondLabId]) {
    const vlan = db
      .prepare("SELECT name FROM vlans WHERE labId = ? AND vlanId = 10")
      .get(targetLab) as { name: string } | undefined;
    assert.equal(vlan?.name, "Servers", `lab ${targetLab} should have VLAN 10`);
  }
  const auditRow = db
    .prepare(
      "SELECT user FROM auditLog WHERE action = 'integration.sync.apply' LIMIT 1",
    )
    .get() as { user: string } | undefined;
  assert.equal(auditRow?.user, "integration-auto-sync");

  // Upstream rename: skip mode applies adds and updates but never deletes.
  db.prepare(
    "INSERT INTO vlans (id, labId, vlanId, name) VALUES ('v_gone', ?, 99, 'Stale')",
  ).run(labId);
  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => ({ product: "OPNsense", version: "25.7", summary: {} }),
    fetchInventory: async () => ({
      collection: {
        vlans: [{ vlanNumber: 10, name: "Renamed Servers" }],
        subnets: [{ cidr: "10.0.10.0/24", name: "Servers", vlanNumber: 10 }],
        dhcpScopes: [],
      },
      devices: [],
      warnings: [],
    }),
  });
  const skipRun = await runIntegrationSyncSchedule(skipSchedule.id);
  assert.equal(skipRun.status, "ok", skipRun.message);
  const vlanName = (
    db
      .prepare("SELECT name FROM vlans WHERE labId = ? AND vlanId = 10")
      .get(labId) as { name: string }
  ).name;
  assert.equal(vlanName, "Renamed Servers", "skip mode applies updates");
  assert.ok(
    db.prepare("SELECT id FROM vlans WHERE id = 'v_gone'").get(),
    "skip mode never deletes",
  );

});

test("auto-sync reports ambiguous and missing-dependent records without blocking valid imports", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const connection = await createConnection(adminToken, {
    labId,
    provider: "opnsense",
    name: "Mixed controller",
    baseUrl: "https://mixed.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const schedule = await createSchedule(adminToken, {
    connectionId: connection.id,
    name: "Mixed import",
    cron: "0 * * * *",
    mode: "merge",
    labIds: [labId],
  });
  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => ({ product: "Controller", version: null, summary: {} }),
    fetchInventory: async () => ({
      collection: { vlans: [], subnets: [], dhcpScopes: [] },
      devices: [],
      importableDevices: [
        integrationDevice({
          name: "valid-firewall",
          deviceType: "firewall",
          macAddress: "AA:BB:CC:DD:EE:31",
        }),
        integrationDevice({
          name: "ambiguous-device",
          deviceType: "switch",
          macAddress: null,
        }),
        integrationDevice({
          name: "ambiguous-device",
          deviceType: "switch",
          macAddress: null,
        }),
      ],
      virtualSwitches: [
        {
          name: "vmbr0",
          hostName: "missing-host",
          kind: "external",
          notes: null,
        },
      ],
      warnings: [],
    }),
  });

  const result = await runIntegrationSyncSchedule(schedule.id);
  assert.equal(result.status, "ok");
  assert.match(result.message, /\+1 device\(s\)/);
  assert.match(result.message, /3 record\(s\) skipped/);
  assert.ok(
    db
      .prepare(
        "SELECT id FROM devices WHERE labId = ? AND hostname = 'valid-firewall'",
      )
      .get(labId),
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM devices WHERE labId = ? AND hostname = 'ambiguous-device'",
      )
      .get(labId),
    { n: 0 },
  );
});

test("schedule failures back off and the scanner respects pauses", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const created = await createConnection(adminToken, {
    labId,
    provider: "opnsense",
    name: "Flaky firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const schedule = await createSchedule(adminToken, {
    connectionId: created.id,
    name: "Every minute",
    cron: "* * * * *",
  });

  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => ({ product: "OPNsense", version: "25.7", summary: {} }),
    fetchInventory: async () => {
      throw new Error("Could not reach OPNsense: connection refused.");
    },
  });

  const firstFailure = await runIntegrationSyncSchedule(schedule.id);
  assert.equal(firstFailure.status, "error");
  assert.match(firstFailure.message, /Retrying after 5 minute/);

  const secondFailure = await runIntegrationSyncSchedule(schedule.id);
  assert.match(secondFailure.message, /Retrying after 10 minute/);

  const due = findDueIntegrationSyncSchedules(new Date(), null);
  assert.ok(!due.includes(schedule.id), "paused schedules are not due");

  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => ({ product: "OPNsense", version: "25.7", summary: {} }),
    fetchInventory: async () => ({
      collection: { vlans: [], subnets: [], dhcpScopes: [] },
      devices: [],
      warnings: [],
    }),
  });
  const recovery = await runIntegrationSyncSchedule(schedule.id);
  assert.equal(recovery.status, "ok");
  const row = db
    .prepare(
      "SELECT failureCount, pausedUntil FROM integrationSyncSchedules WHERE id = ?",
    )
    .get(schedule.id) as { failureCount: number; pausedUntil: string | null };
  assert.equal(row.failureCount, 0);
  assert.equal(row.pausedUntil, null);
});

test("the scanner finds due schedules and disabled connections are skipped", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const created = await createConnection(adminToken, {
    labId,
    provider: "opnsense",
    name: "Edge firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const schedule = await createSchedule(adminToken, {
    connectionId: created.id,
    name: "Nightly",
    cron: "30 2 * * *",
  });

  const at230 = new Date(Date.UTC(2026, 7, 15, 2, 30, 5));
  const at229 = new Date(Date.UTC(2026, 7, 15, 2, 29, 5));
  assert.deepEqual(findDueIntegrationSyncSchedules(at230, at229), [
    schedule.id,
  ]);
  assert.deepEqual(
    findDueIntegrationSyncSchedules(
      new Date(Date.UTC(2026, 7, 15, 3, 0, 5)),
      null,
    ),
    [],
  );
  // A slow tick that jumps past 02:30 still catches the run.
  assert.deepEqual(
    findDueIntegrationSyncSchedules(
      new Date(Date.UTC(2026, 7, 15, 2, 32, 5)),
      new Date(Date.UTC(2026, 7, 15, 2, 28, 5)),
    ),
    [schedule.id],
  );

  await app.inject({
    method: "PATCH",
    url: `/api/integrations/connections/${created.id}`,
    headers: authHeaders(adminToken),
    payload: { enabled: false },
  });
  assert.deepEqual(findDueIntegrationSyncSchedules(at230, at229), []);
});

test("scheduled overlap is skipped without incrementing its failure counter", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const connection = await createConnection(adminToken, {
    labId,
    provider: "opnsense",
    name: "Busy firewall",
    baseUrl: "https://busy-fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const schedule = await createSchedule(adminToken, {
    connectionId: connection.id,
    name: "Every minute",
    cron: "* * * * *",
  });

  let releaseLock!: () => void;
  const heldLock = withIntegrationSyncLock(
    connection.id,
    () =>
      new Promise<void>((resolve) => {
        releaseLock = resolve;
      }),
  );
  const results = await runDueIntegrationAutoSyncs(new Date(), null);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "drift");
  assert.match(results[0]?.message ?? "", /occurrence was skipped/);
  const row = db
    .prepare(
      "SELECT failureCount, lastRunAt FROM integrationSyncSchedules WHERE id = ?",
    )
    .get(schedule.id) as { failureCount: number; lastRunAt: string | null };
  assert.equal(row.failureCount, 0);
  assert.equal(row.lastRunAt, null);
  releaseLock();
  await heldLock;
});

const PROXMOX_RUN_ACTION = "integration.proxmox.sync.run";

async function createProxmoxAutoSyncConnection(token: string, labId: string) {
  return createConnection(token, {
    labId, provider: "proxmox", name: "PVE fixture", baseUrl: "https://pve.lab.internal",
    authKind: "api-token", authId: "audit@pve!fixture", authSecret: "fixture-proxmox-token",
  });
}

function setProxmoxAutoSyncInventory(fetch: () => IntegrationInventory | Promise<IntegrationInventory>) {
  setIntegrationClientOverrideForTests("proxmox", {
    provider: "proxmox",
    test: async () => ({ product: "Proxmox VE", version: "9.3", summary: {} }),
    fetchInventory: async () => fetch(),
  });
}

function proxmoxInventory(importableDevices: IntegrationImportableDevice[], warnings: string[] = []): IntegrationInventory {
  return { collection: { vlans: [], subnets: [], dhcpScopes: [] }, devices: [], importableDevices, warnings };
}

test("Proxmox history and Last seen cover scheduler, custom cron and authenticated Run now", async (t) => {
  const due = "2026-08-15T10:30:05.000Z";
  const onDemand = "2026-08-15T10:31:05.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: new Date(due) });
  const token = await bootstrapAdmin();
  const lab = await firstLabId(token);
  const targetLab = await createLab(token, "Sync target");
  const otherLab = await createLab(token, "Excluded lab");
  const connection = await createProxmoxAutoSyncConnection(token, lab);
  const schedule = await createSchedule(token, {
    connectionId: connection.id, name: "Custom PVE cron", cron: "30 10 * * *", labIds: [targetLab],
  });

  const previous = "2026-08-12T10:30:05.000Z";
  const newer = "2026-08-16T10:30:05.000Z";
  const insert = db.prepare(`
    INSERT INTO devices (id, labId, hostname, deviceType, parentDeviceId, lastSeen, status, notes, macAddress)
    VALUES (?, ?, ?, ?, ?, ?, 'maintenance', 'Manually curated', ?)
  `);
  insert.run("host", targetLab, "pve-main", "server", null, previous, null);
  insert.run("vm", targetLab, "vm-one", "vm", "host", null, null);
  insert.run("lxc", targetLab, "lxc-one", "container", "host", previous, null);
  insert.run("future", targetLab, "newer-host", "server", null, newer, null);
  insert.run("missing", targetLab, "not-returned", "server", null, previous, null);
  insert.run("duplicate-one", targetLab, "ambiguous", "server", null, previous, null);
  insert.run("duplicate-two", targetLab, "ambiguous", "server", null, previous, null);
  insert.run("unrelated", targetLab, "unrelated", "switch", null, previous, "00:11:22:33:44:55");
  insert.run("wrong-parent", targetLab, "moved-vm", "vm", "future", previous, "00:11:22:33:44:66");
  insert.run("other-host", otherLab, "pve-main", "server", null, previous, null);
  insert.run("connection-host", lab, "pve-main", "server", null, previous, null);

  const fixture = proxmoxInventory([
    integrationDevice({
      deviceType: "server", name: "pve-main", macAddress: null,
      metadata: { cpuCores: 12, memoryGb: null, storageGb: null, guestOsName: null, proxmoxVersion: null, notes: "From PVE" },
    }),
    integrationDevice({ deviceType: "vm", name: "vm-one", macAddress: null, parentName: "pve-main" }),
    integrationDevice({ deviceType: "container", name: "lxc-one", macAddress: null, parentName: "pve-main", online: false }),
    integrationDevice({ deviceType: "server", name: "newer-host", macAddress: null }),
    integrationDevice({ deviceType: "server", name: "ambiguous", macAddress: null }),
    integrationDevice({ deviceType: "server", name: "wrong-type", macAddress: "00:11:22:33:44:55" }),
    integrationDevice({ deviceType: "vm", name: "moved-vm", macAddress: "00:11:22:33:44:66", parentName: "pve-main" }),
  ], ["A different node could not be collected"]);
  setProxmoxAutoSyncInventory(() => fixture);
  const devices = () => db.prepare("SELECT id, status, parentDeviceId, notes FROM devices ORDER BY id").all();
  const before = devices();
  const seen = () => Object.fromEntries((db.prepare("SELECT id, lastSeen FROM devices").all() as Array<{
    id: string; lastSeen: string | null;
  }>).map(({ id, lastSeen }) => [id, lastSeen]));

  assert.deepEqual(findDueIntegrationSyncSchedules(new Date("2026-08-15T10:29:05.000Z"), null), []);
  const scheduled = await runDueIntegrationAutoSyncs(new Date(due), null);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.status, "ok");
  assert.match(scheduled[0]?.message ?? "", /Last seen refreshed for 1 host\(s\), 2 guest\(s\)/);
  assert.match(scheduled[0]?.message ?? "", /1 Proxmox collection warning/);
  assert.deepEqual(await runDueIntegrationAutoSyncs(new Date(due), null), []);
  assert.deepEqual(seen(), {
    host: due, vm: due, lxc: due, future: newer, missing: previous, "duplicate-one": previous,
    "duplicate-two": previous, unrelated: previous, "wrong-parent": previous, "other-host": previous,
    "connection-host": previous,
  });

  t.mock.timers.setTime(new Date(onDemand).getTime());
  const url = `/api/integrations/schedules/${schedule.id}/run`;
  const editor = await createUserAndLogin(token, {
    username: "schedule-editor", displayName: "Editor", password: "schedule-editor-password", role: "editor",
  });
  const noAuth = await app.inject({ method: "POST", url });
  assert.equal(noAuth.statusCode, 401);
  const denied = await app.inject({ method: "POST", url, headers: authHeaders(editor) });
  assert.equal(denied.statusCode, 403);
  const cron = await app.inject({ method: "POST", url, headers: authHeaders(token) });
  assert.equal(cron.statusCode, 200, cron.body);
  assert.equal(cron.json().result.status, "ok");
  assert.equal(cron.json().schedule.lastRunAt, onDemand);
  assert.deepEqual(devices(), before, "no records were created or edited except Last seen");
  assert.deepEqual([seen().host, seen().vm, seen().lxc], [onDemand, onDemand, onDemand]);

  const auditUrl = `/api/audit-log?action=${PROXMOX_RUN_ACTION}&labId=`;
  const history = await app.inject({ url: auditUrl + targetLab, headers: authHeaders(token) });
  assert.equal(history.statusCode, 200);
  assert.deepEqual(history.json().map((event: { ts: string; user: string; entityId: string; labIds: string[] }) => ({
    at: event.ts, user: event.user, id: event.entityId, scope: event.labIds,
  })), [
    { at: onDemand, user: "admin", id: schedule.id, scope: [lab, targetLab].sort() },
    { at: due, user: "integration-auto-sync", id: schedule.id, scope: [lab, targetLab].sort() },
  ]);
  assert.match(history.json()[0].summary, /\(on demand, ok\)/);
  assert.match(history.json()[1].summary, /\(scheduled, ok\)/);
  assert.deepEqual((await app.inject({ url: auditUrl + otherLab, headers: authHeaders(token) })).json(), []);
  assert.deepEqual((await app.inject({ url: auditUrl + targetLab, headers: authHeaders(editor) })).json(), []);

  const backup = await app.inject({ url: "/api/admin/export", headers: authHeaders(token) });
  assert.equal(backup.statusCode, 200);
  const restored = await app.inject({
    method: "POST", url: "/api/admin/restore", headers: authHeaders(token), payload: backup.json(),
  });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual([seen().host, seen().vm, seen().lxc], [onDemand, onDemand, onDemand]);
  assert.deepEqual(db.prepare("SELECT COUNT(*) AS runs FROM auditLog WHERE action = ?").get(PROXMOX_RUN_ACTION), { runs: 2 });
});

test("scheduled and cron Proxmox runs review updates and only flag verified absence", async (t) => {
  const at = (minute: number) => new Date(Date.UTC(2026, 7, 15, 11, minute, 5));
  t.mock.timers.enable({ apis: ["Date"], now: at(0) });
  const token = await bootstrapAdmin();
  const lab = await firstLabId(token);
  const connection = await createProxmoxAutoSyncConnection(token, lab);
  const schedule = await createSchedule(token, { connectionId: connection.id, name: "PVE review", cron: "* * * * *" });
  let headers = authHeaders(token);
  const reviewsUrl = `/api/integrations/connections/${connection.id}/proxmox-sync-reviews`;
  const reviewRows = async () => {
    const response = await app.inject({ url: reviewsUrl, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<Array<{ deviceId: string; changes: unknown[]; token: string; missingSince: string | null }>>();
  };
  const decide = (deviceId: string, reviewToken: string, decision: "apply" | "dismiss", as = headers) => app.inject({
    method: "POST", url: `${reviewsUrl}/${deviceId}`, headers: as, payload: { token: reviewToken, decision },
  });
  const scheduledRun = async (minute: number) => {
    t.mock.timers.setTime(at(minute).getTime());
    const [result] = await runDueIntegrationAutoSyncs(at(minute), null);
    assert.ok(result);
    return result;
  };
  const cronRun = async (minute: number) => {
    t.mock.timers.setTime(at(minute).getTime());
    const response = await app.inject({ method: "POST", url: `/api/integrations/schedules/${schedule.id}/run`, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().result as { status: string; message: string };
  };

  const add = db.prepare(`INSERT INTO devices (id, labId, hostname, deviceType, parentDeviceId, cpuCores, status, notes)
    VALUES (?, ?, ?, ?, ?, ?, 'maintenance', 'Curated')`);
  const customHostType = await app.inject({
    method: "POST", url: "/api/device-types", headers,
    payload: { id: "pve_hypervisor", label: "Hypervisor", parentType: "server" },
  });
  assert.equal(customHostType.statusCode, 201, customHostType.body);
  add.run("host-a", lab, "pve1", "pve_hypervisor", null, 8);
  add.run("host-b", lab, "pve2", "PVE Hypervisor", null, 8);
  add.run("guest-a", lab, "vm", "vm", "host-a", 2);
  add.run("guest-b", lab, "ct", "container", "host-b", 2);
  add.run("local-device", lab, "never-observed", "server", null, 8);
  const metadata = (cpuCores: number) => ({
    cpuCores, memoryGb: null, storageGb: null, guestOsName: null, proxmoxVersion: null, notes: null,
  });
  const host = integrationDevice({ name: "pve1", deviceType: "server", macAddress: null, proxmoxRef: "host:pve1", metadata: metadata(16) });
  const hostB = integrationDevice({ name: "pve2", deviceType: "server", macAddress: null, proxmoxRef: "host:pve2", metadata: metadata(8) });
  const vm = integrationDevice({ name: "vm", deviceType: "vm", parentName: "pve1", macAddress: null, proxmoxRef: "qemu:100", metadata: metadata(4) });
  const ct = integrationDevice({ name: "ct", deviceType: "container", parentName: "pve2", macAddress: null, proxmoxRef: "lxc:101", metadata: metadata(2) });
  const keys = new Map([
    ["host:pve1", "host:pve1"], ["host:pve2", "host:pve2"],
    ["qemu:100", `qemu:100:${"b".repeat(20)}:1000`], ["lxc:101", `lxc:101:${"c".repeat(20)}:1001`],
  ]);
  const inventory = (devices: IntegrationImportableDevice[], complete: boolean, records = new Map(devices.map(device => {
    const ref = device.proxmoxRef!;
    return [ref, keys.get(ref)!];
  })), sourceId = "a".repeat(20)): IntegrationInventory => ({
    ...proxmoxInventory(devices), proxmoxCoverage: { sourceId, records, complete },
  });

  setProxmoxAutoSyncInventory(() => inventory([host, hostB, vm, ct], true));
  assert.match((await scheduledRun(0)).message, /2 device change\(s\) to review/);
  const initial = await reviewRows();
  const originalHost = initial.find(row => row.deviceId === "host-a")!;
  const originalVm = initial.find(row => row.deviceId === "guest-a")!;
  assert.deepEqual(originalHost.changes, [{ field: "cpuCores", before: 8, after: 16 }]);
  assert.deepEqual(originalVm.changes, [{ field: "cpuCores", before: 2, after: 4 }]);
  const editor = await createUserAndLogin(token, {
    username: "review-editor", displayName: "Editor", password: "fixture-editor-password", role: "editor",
  });
  assert.equal((await app.inject({ url: reviewsUrl })).statusCode, 401);
  assert.equal((await app.inject({ url: reviewsUrl, headers: authHeaders(editor) })).statusCode, 403);
  assert.equal((await decide("host-a", originalHost.token, "apply", authHeaders(editor))).statusCode, 403);

  db.prepare("UPDATE devices SET cpuCores = 12 WHERE id = 'host-a'").run();
  assert.equal((await decide("host-a", originalHost.token, "apply")).statusCode, 409);
  assert.equal((await decide("guest-a", originalVm.token, "dismiss")).statusCode, 204);

  setProxmoxAutoSyncInventory(() => inventory([host, vm], false));
  assert.match((await cronRun(1)).message, /completeness could not be verified/);
  const [hostReview] = await reviewRows();
  assert.equal(hostReview.deviceId, "host-a");
  assert.deepEqual(hostReview.changes, [{ field: "cpuCores", before: 12, after: 16 }]);
  assert.equal((await decide("host-a", originalHost.token, "apply")).statusCode, 409);
  assert.equal((await decide("host-a", hostReview.token, "apply")).statusCode, 204);

  setProxmoxAutoSyncInventory(() => { throw new Error("Failed inventory"); });
  assert.equal((await cronRun(2)).status, "error");
  assert.deepEqual(await reviewRows(), []);

  const renamed = { ...vm, name: "vm-renamed" };
  setProxmoxAutoSyncInventory(() => inventory([host, renamed], true));
  assert.match((await cronRun(3)).message, /2 newly missing device\(s\)/);
  const verified = await reviewRows();
  assert.deepEqual(verified.filter(row => row.missingSince).map(row => row.deviceId).sort(), ["guest-b", "host-b"]);
  assert.ok(verified.filter(row => row.missingSince).every(row => row.missingSince === at(3).toISOString()));
  assert.deepEqual(verified.find(row => row.deviceId === "guest-a")?.changes, [
    { field: "hostname", before: "vm", after: "vm-renamed" }, { field: "cpuCores", before: 2, after: 4 },
  ]);
  assert.deepEqual(db.prepare("SELECT hostname, cpuCores, lastSeen, status, notes FROM devices WHERE id = 'guest-b'").get(), {
    hostname: "ct", cpuCores: 2, lastSeen: at(0).toISOString(), status: "maintenance", notes: "Curated",
  });
  assert.deepEqual(db.prepare("SELECT count(*) AS total FROM devices").get(), { total: 5 });

  const backup = await app.inject({ url: "/api/admin/export", headers });
  assert.equal(backup.statusCode, 200);
  const restoreUrl = "/api/admin/restore";
  const tampered = backup.json();
  tampered.data.proxmoxSyncRecords.find((row: { deviceId: string }) => row.deviceId === "guest-b").labId = "wrong-lab";
  assert.equal((await app.inject({ method: "POST", url: restoreUrl, headers, payload: tampered })).statusCode, 422);
  assert.deepEqual(await reviewRows(), verified);
  const wrongType = backup.json();
  wrongType.data.proxmoxSyncRecords.find((row: { deviceId: string }) => row.deviceId === "guest-b").sourceKey =
    `qemu:555:${"d".repeat(20)}:1001`;
  const rejected = await app.inject({ method: "POST", url: restoreUrl, headers, payload: wrongType });
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.match(rejected.json().error, /invalid Proxmox sync record scope/);
  assert.deepEqual(await reviewRows(), verified);
  const restored = await app.inject({ method: "POST", url: restoreUrl, headers, payload: backup.json() });
  assert.equal(restored.statusCode, 200, restored.body);
  const signedIn = await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "super-secret-1" },
  });
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  headers = authHeaders(signedIn.json().token);
  assert.deepEqual(await reviewRows(), verified);

  setProxmoxAutoSyncInventory(() => inventory([host, hostB, renamed, ct], true));
  assert.equal((await scheduledRun(4)).status, "ok");
  assert.deepEqual((await reviewRows()).map(row => [row.deviceId, row.missingSince]), [["guest-a", null]]);

  // A changed source cannot mark previously tracked inventory missing.
  setProxmoxAutoSyncInventory(() => inventory([host, { ...vm, name: "unknown-source-guest" }], true, undefined, "z".repeat(20)));
  assert.equal((await cronRun(5)).status, "ok");
  assert.deepEqual(await reviewRows(), []);
  assert.deepEqual(db.prepare("SELECT count(*) AS total FROM devices").get(), { total: 5 });
  setProxmoxAutoSyncInventory(() => inventory([host, renamed], true));
  assert.match((await scheduledRun(6)).message, /2 newly missing device\(s\)/);
  assert.deepEqual(db.prepare("SELECT id, hostname, cpuCores FROM devices WHERE id IN ('guest-a', 'host-a') ORDER BY id").all(), [
    { id: "guest-a", hostname: "vm", cpuCores: 2 }, { id: "host-a", hostname: "pve1", cpuCores: 16 },
  ]);

  const reparented = await app.inject({
    method: "PATCH", url: "/api/device-types/pve_hypervisor", headers, payload: { parentType: "other" },
  });
  assert.equal(reparented.statusCode, 200, reparented.body);
  assert.deepEqual(db.prepare("SELECT id, deviceType FROM devices WHERE id IN ('host-a', 'host-b') ORDER BY id").all(), [
    { id: "host-a", deviceType: "pve_hypervisor" }, { id: "host-b", deviceType: "PVE Hypervisor" },
  ]);
  assert.deepEqual(db.prepare("SELECT deviceId FROM proxmoxSyncRecords WHERE deviceId IN ('host-a', 'host-b')").all(), []);
});

test("Proxmox confirmation is administrator controlled and preserves verified bindings and dismissals", async () => {
  const admin = await bootstrapAdmin();
  const lab = await firstLabId(admin);
  const other = await createLab(admin, "Secondary");
  const connection = await createProxmoxAutoSyncConnection(admin, lab);
  const schedule = await createSchedule(admin, {
    connectionId: connection.id, name: "Verified PVE", cron: "* * * * *", labIds: [lab, other],
  });
  const editor = await createUserAndLogin(admin, {
    username: "lab-editor", displayName: "Lab editor", password: "synthetic-editor-fixture", role: "editor",
    labAccess: [{ labId: lab, role: "editor" }],
  });
  const headers = authHeaders(admin);
  const url = "/api/integrations/connections/" + connection.id;
  const patch = (payload: Record<string, unknown>, token = admin) =>
    app.inject({ method: "PATCH", url, headers: authHeaders(token), payload });
  const auto = { options: { autoConfirmProxmoxChanges: true } };
  assert.equal((await patch({ name: "Editor allowed" }, editor)).statusCode, 200);
  assert.equal((await patch(auto, editor)).statusCode, 403);
  const creation = await app.inject({ method: "POST", url: "/api/integrations/connections", headers: authHeaders(editor),
    payload: { ...auto, provider: "proxmox", labId: lab, name: "PVE", baseUrl: "https://pve.example.test",
      authId: "fixture@pve!reader", authSecret: "fixture-secret", authKind: "api-token" } });
  assert.equal(creation.statusCode, 403);
  assert.equal((await patch({ options: { autoConfirmProxmoxChanges: "yes" } })).statusCode, 422);
  assert.equal((await patch({ options: { allowUnencrypted: true } })).statusCode, 422);

  const insert = db.prepare(`INSERT INTO devices (id,labId,hostname,deviceType,cpuCores,notes)
    VALUES (?,?,?,'server',4,'Local notes')`);
  insert.run("first", lab, "pve1");
  insert.run("second", lab, "pve2");
  insert.run("elsewhere", other, "pve1");
  const host = (name: string, cpuCores: number) => integrationDevice({
    name, deviceType: "server", macAddress: null, proxmoxRef: "host:" + name,
    metadata: { cpuCores, memoryGb: 16, storageGb: 128, guestOsName: null, proxmoxVersion: null, notes: null },
  });
  const snapshot = (complete = true, devices = [host("pve1", 8), host("pve2", 12)]): IntegrationInventory => ({
    ...proxmoxInventory(devices),
    proxmoxCoverage: { complete, sourceId: "a".repeat(20),
      records: new Map(devices.map(device => [device.proxmoxRef!, device.proxmoxRef!])) },
  });
  const read = (id: string) => db.prepare("SELECT cpuCores FROM devices WHERE id=?").pluck().get(id);
  const run = () => runIntegrationSyncSchedule(schedule.id);
  setProxmoxAutoSyncInventory(() => snapshot());
  assert.equal((await run()).status, "ok");
  assert.equal(read("first"), 4);
  const reviews = async () => (await app.inject({ url: url + "/proxmox-sync-reviews", headers }))
    .json<Array<{ deviceId: string; token: string }>>();
  const second = (await reviews()).find(r => r.deviceId === "second")!;
  const dismissed = await app.inject({ method: "POST", url: url + "/proxmox-sync-reviews/second",
    headers, payload: { token: second.token, decision: "dismiss" } });
  assert.equal(dismissed.statusCode, 204);
  const enabled = await patch(auto);
  assert.equal(enabled.statusCode, 200);
  assert.deepEqual(enabled.json().options, auto.options);
  assert.equal((await patch({ name: "Editor blocked" }, editor)).statusCode, 403);
  assert.deepEqual((await patch({ options: {} })).json().options, auto.options);
  assert.ok((await reviews()).some(r => r.deviceId === "first"));
  setProxmoxAutoSyncInventory(() => snapshot(false));
  assert.equal((await run()).status, "ok");
  assert.equal(read("first"), 4);
  setProxmoxAutoSyncInventory(() => snapshot());
  const response = await app.inject({ method: "POST", url: "/api/integrations/schedules/" + schedule.id + "/run", headers });
  assert.match(response.json().result.message, /1 device update\(s\) automatically applied/);
  assert.deepEqual(db.prepare("SELECT cpuCores,memoryGb,storageGb,notes FROM devices WHERE id='first'").get(),
    { cpuCores: 8, memoryGb: 16, storageGb: 128, notes: "Local notes" });
  assert.equal(read("second"), 4);
  assert.equal(read("elsewhere"), 4);
  assert.deepEqual((await reviews()).map(row => row.deviceId), ["elsewhere"]);
  const audit = db.prepare("SELECT * FROM auditLog WHERE action='integration.proxmox.sync.auto-apply'").get() as
    { user: string; summary: string; labIds: string };
  assert.equal(audit.user, "admin");
  assert.deepEqual(JSON.parse(audit.labIds), [lab]);
  assert.match(audit.summary, /cpuCores 4 → 8/);

  // The switch to automatic confirmation cannot undo a prior dismissal
  // when an intermediate sync reports identity but no hardware fields.
  const withoutSpecs = (name: string) => ({ ...host(name, 4), metadata: undefined });
  setProxmoxAutoSyncInventory(() => snapshot(false, [host("pve1", 8), withoutSpecs("pve2")]));
  assert.equal((await run()).status, "ok");
  setProxmoxAutoSyncInventory(() => snapshot());
  assert.equal((await run()).status, "ok");
  assert.equal(read("second"), 4);
  assert.ok(!(await reviews()).some(row => row.deviceId === "second"));

  // A partial sighting cannot make the first verified return eligible
  // for automatic updates.
  setProxmoxAutoSyncInventory(() => snapshot(true, [host("pve2", 12)]));
  assert.equal((await run()).status, "ok");
  const missing = () => db.prepare("SELECT missingSince FROM proxmoxSyncRecords WHERE deviceId='first'").pluck().get();
  assert.ok(missing());
  setProxmoxAutoSyncInventory(() => snapshot(false, [withoutSpecs("pve1"), host("pve2", 12)]));
  assert.equal((await run()).status, "ok");
  assert.ok(missing());
  setProxmoxAutoSyncInventory(() => snapshot(true, [host("pve1", 16), host("pve2", 12)]));
  assert.equal((await run()).status, "ok");
  assert.equal(missing(), null);
  assert.equal(read("first"), 8);
  assert.ok((await reviews()).some(row => row.deviceId === "first"));
  assert.equal((await patch({ options: { autoConfirmProxmoxChanges: false } })).statusCode, 200);
  setProxmoxAutoSyncInventory(() => snapshot(true, [host("pve1", 16)]));
  assert.equal((await run()).status, "ok");
  assert.equal(read("first"), 8);
  assert.equal(read("second"), 4);
  assert.equal(db.prepare("SELECT COUNT(*) FROM auditLog WHERE action='integration.proxmox.sync.policy'").pluck().get(), 2);
});

test("automatic Proxmox confirmation requires stable identity, fresh inventory and an atomic audit", async () => {
  const token = await bootstrapAdmin();
  const lab = await firstLabId(token);
  const headers = authHeaders(token);
  const connection = await createConnection(token, {
    labId: lab, provider: "proxmox", name: "Bound guests", baseUrl: "https://pve.example.test",
    authId: "fixture@pve!reader", authKind: "api-token", authSecret: "fixture-credential",
    options: { autoConfirmProxmoxChanges: true },
  });
  const schedule = await createSchedule(token, { connectionId: connection.id, name: "PVE", cron: "* * * * *" });
  db.prepare("INSERT INTO devices (id,labId,hostname,deviceType,cpuCores) VALUES ('host',?,'pve','server',4)").run(lab);
  db.prepare("INSERT INTO devices (id,labId,hostname,deviceType,cpuCores,parentDeviceId) VALUES ('guest',?,'vm','vm',2,'host')").run(lab);
  const snapshot = (name = "vm"): IntegrationInventory => ({
    ...proxmoxInventory([
      integrationDevice({ name: "pve", macAddress: null, deviceType: "server", proxmoxRef: "host:pve" }),
      integrationDevice({ name, macAddress: null, deviceType: "vm", parentName: "pve", proxmoxRef: "qemu:100",
        metadata: { cpuCores: 8, memoryGb: null, storageGb: null, guestOsName: null, proxmoxVersion: null, notes: null } }),
    ]),
    proxmoxCoverage: { complete: true, sourceId: "a".repeat(20),
      records: new Map([["host:pve", "host:pve"], ["qemu:100", "qemu:100:" + "b".repeat(20) + ":1000"]]) },
  });
  const run = () => runIntegrationSyncSchedule(schedule.id);
  const read = () => db.prepare("SELECT hostname,cpuCores FROM devices WHERE id='guest'").get();
  setProxmoxAutoSyncInventory(() => snapshot());
  assert.equal((await run()).status, "ok");
  assert.deepEqual(read(), { hostname: "vm", cpuCores: 2 });
  setProxmoxAutoSyncInventory(() => snapshot("pve"));
  assert.equal((await run()).status, "ok");
  assert.deepEqual(read(), { hostname: "vm", cpuCores: 2 });
  setProxmoxAutoSyncInventory(() => {
    db.prepare(`INSERT INTO proxmoxObservations
      (id,connectionId,labId,deviceId,sourceId,guestUid,registrationTime,vmid,guestName,node,collectedAt)
      VALUES ('manual',?,?,'guest',?,?,1000,100,'vm','pve',?)`)
      .run(connection.id, lab, "a".repeat(20), "c".repeat(20), new Date().toISOString());
    return snapshot("renamed");
  });
  assert.equal((await run()).status, "ok");
  assert.deepEqual(read(), { hostname: "vm", cpuCores: 2 });
  db.prepare("DELETE FROM proxmoxObservations WHERE id='manual'").run();
  setProxmoxAutoSyncInventory(() => {
    db.prepare("UPDATE devices SET cpuCores=6 WHERE id='guest'").run();
    return snapshot("renamed");
  });
  assert.equal((await run()).status, "ok");
  assert.deepEqual(read(), { hostname: "vm", cpuCores: 6 });
  setProxmoxAutoSyncInventory(() => snapshot("renamed"));
  db.exec(`CREATE TEMP TRIGGER reject_automatic_audit BEFORE INSERT ON auditLog
    WHEN NEW.action='integration.proxmox.sync.auto-apply' BEGIN SELECT RAISE(ABORT,'fixture'); END`);
  try {
    assert.equal((await run()).status, "error");
    assert.deepEqual(read(), { hostname: "vm", cpuCores: 6 });
  } finally {
    db.exec("DROP TRIGGER reject_automatic_audit");
  }
  assert.equal((await run()).status, "ok");
  assert.deepEqual(read(), { hostname: "renamed", cpuCores: 8 });
  const audit = db.prepare("SELECT user FROM auditLog WHERE action='integration.proxmox.sync.auto-apply'").pluck().get();
  assert.equal(audit, "integration-auto-sync");
  setProxmoxAutoSyncInventory(async () => {
    const change = await app.inject({ method: "PATCH", headers, url: "/api/integrations/connections/" + connection.id,
      payload: { options: { autoConfirmProxmoxChanges: false } } });
    assert.equal(change.statusCode, 200);
    return snapshot("unapproved");
  });
  assert.equal((await run()).status, "drift");
  assert.deepEqual(read(), { hostname: "renamed", cpuCores: 8 });
  const optIn = await app.inject({ method: "PATCH", headers, url: "/api/integrations/connections/" + connection.id,
    payload: { options: { autoConfirmProxmoxChanges: true } } });
  assert.equal(optIn.statusCode, 200);
  assert.ok(validateRackpadSqliteDatabase(db, "Proxmox policy"));
  const backup = (await app.inject({ url: "/api/admin/export", headers })).json();
  const restore = await app.inject({ method: "POST", url: "/api/admin/restore", headers, payload: backup });
  assert.equal(restore.statusCode, 200);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT options FROM integrationConnections WHERE id=?").pluck().get(connection.id))),
    { autoConfirmProxmoxChanges: true });
});

test("Proxmox failures and empty runs are audited without exposing provider error text", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const connection = await createProxmoxAutoSyncConnection(token, labId);
  const schedule = await createSchedule(token, { connectionId: connection.id, name: "Recovery", cron: "* * * * *" });
  const previous = "2026-08-12T10:30:05.000Z";
  db.prepare("INSERT INTO devices (id, labId, hostname, deviceType, lastSeen) VALUES ('pve', ?, 'pve', 'server', ?)").run(labId, previous);
  setProxmoxAutoSyncInventory(() => { throw new Error("Fixture private provider error"); });
  const failed = await runIntegrationSyncSchedule(schedule.id);
  assert.equal(failed.status, "error");
  assert.match(failed.message, /could not be collected.*5 minute/);
  assert.doesNotMatch(failed.message, /private provider error/);
  assert.equal(findDueIntegrationSyncSchedules(new Date(), null).length, 0);

  setProxmoxAutoSyncInventory(() => proxmoxInventory([]));
  const retry = await app.inject({ method: "POST", url: `/api/integrations/schedules/${schedule.id}/run`, headers: authHeaders(token) });
  assert.equal(retry.json().result.status, "ok");
  assert.equal(retry.json().schedule.failureCount, 0);
  assert.deepEqual(db.prepare("SELECT lastSeen FROM devices WHERE id = 'pve'").get(), { lastSeen: previous });
  const history = db.prepare("SELECT summary FROM auditLog WHERE action = ? ORDER BY rowid").all(PROXMOX_RUN_ACTION) as { summary: string }[];
  assert.equal(history.length, 2);
  assert.match(history[0].summary, /\(scheduled, error\)/);
  assert.match(history[1].summary, /\(on demand, ok\).*in sync/);
  assert.doesNotMatch(JSON.stringify(history), /private provider error/);
});

test("a failed Proxmox apply rolls back earlier target labs and records one failure", async () => {
  const token = await bootstrapAdmin();
  const lab = await firstLabId(token);
  const secondLab = await createLab(token, "Reject apply");
  const connection = await createProxmoxAutoSyncConnection(token, lab);
  const schedule = await createSchedule(token, {
    connectionId: connection.id, name: "Atomic", cron: "* * * * *", labIds: [lab, secondLab],
  });
  db.prepare("INSERT INTO devices (id, labId, hostname, deviceType) VALUES ('first', ?, 'pve', 'server'), ('second', ?, 'pve', 'server')").run(lab, secondLab);
  setProxmoxAutoSyncInventory(() => ({
    ...proxmoxInventory([integrationDevice({ deviceType: "server", name: "pve", macAddress: null })]),
    collection: { vlans: [{ vlanNumber: 10, name: "Imported" }], subnets: [], dhcpScopes: [] },
  }));
  db.exec(`
    CREATE TEMP TRIGGER reject_second_proxmox_apply BEFORE UPDATE OF lastSeen ON devices
    WHEN OLD.id = 'second' BEGIN SELECT RAISE(ABORT, 'Failed apply fixture'); END;
  `);
  try {
    const failed = await runIntegrationSyncSchedule(schedule.id);
    assert.equal(failed.status, "error");
    assert.match(failed.message, /rolled back/);
    assert.deepEqual(db.prepare("SELECT lastSeen FROM devices ORDER BY id").all(), [{ lastSeen: null }, { lastSeen: null }]);
    assert.deepEqual(db.prepare("SELECT id FROM vlans").all(), []);
    const audit = db.prepare("SELECT action, summary FROM auditLog WHERE action LIKE 'integration.%'").all() as Array<{ action: string; summary: string }>;
    assert.deepEqual(audit.map(event => event.action), [PROXMOX_RUN_ACTION]);
    assert.doesNotMatch(audit[0].summary, /Failed apply fixture/);
  } finally {
    db.exec("DROP TRIGGER reject_second_proxmox_apply");
  }
});

test("Proxmox cannot apply a snapshot after its schedule changes during collection", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const nextLab = await createLab(token, "New target");
  const connection = await createProxmoxAutoSyncConnection(token, labId);
  const schedule = await createSchedule(token, { connectionId: connection.id, name: "Changing", cron: "* * * * *" });
  db.prepare("INSERT INTO devices (id, labId, hostname, deviceType) VALUES ('pve', ?, 'pve', 'server')").run(labId);
  setProxmoxAutoSyncInventory(async () => {
    const patched = await app.inject({
      method: "PATCH", url: `/api/integrations/schedules/${schedule.id}`, headers: authHeaders(token),
      payload: { labIds: [nextLab] },
    });
    assert.equal(patched.statusCode, 200);
    return proxmoxInventory([integrationDevice({ deviceType: "server", name: "pve", macAddress: null })]);
  });
  const result = await runIntegrationSyncSchedule(schedule.id);
  assert.equal(result.status, "drift");
  assert.deepEqual(db.prepare("SELECT lastSeen FROM devices WHERE id = 'pve'").get(), { lastSeen: null });
  assert.deepEqual(db.prepare("SELECT failureCount, lastRunAt FROM integrationSyncSchedules WHERE id = ?").get(schedule.id),
    { failureCount: 0, lastRunAt: null });
  const history = db.prepare("SELECT summary FROM auditLog WHERE action = ?").all(PROXMOX_RUN_ACTION) as { summary: string }[];
  assert.equal(history.length, 1);
  assert.match(history[0].summary, /changed during collection/);
});

test("device import creates loose gear with ports and WiFi inventory", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const created = await createConnection(adminToken, {
    labId,
    provider: "unifi",
    name: "UniFi console",
    baseUrl: "https://unifi.lab.internal",
    authKind: "api-key",
    authSecret: "unifi-api-key",
  });

  const importableDevices = [
    {
      name: "core-switch",
      deviceType: "switch",
      model: "USW-24-POE",
      macAddress: "AA:BB:CC:00:11:22",
      ipAddress: "192.168.1.2",
      serial: "SER123",
      firmware: "7.1.20",
      online: true,
      ports: [
        {
          name: "Port 1",
          kind: "rj45",
          speed: "1G",
          linkState: "up",
          mode: "access",
          untaggedVlanNumber: 10,
          taggedVlanNumbers: [],
        },
        {
          name: "SFP 1",
          kind: "sfp_plus",
          speed: "10G",
          linkState: "down",
          mode: "trunk",
          untaggedVlanNumber: null,
          // VLAN 20 does not exist in the lab and must be dropped silently.
          taggedVlanNumbers: [10, 20],
        },
      ],
    },
    {
      name: "office-ap",
      deviceType: "ap",
      model: "U6-LR",
      // Dashed lowercase on purpose: stored MACs are canonicalized.
      macAddress: "aa-bb-cc-00-11-33",
      ipAddress: "192.168.1.3",
      serial: null,
      firmware: "6.6.55",
      online: true,
      ports: [],
    },
    {
      name: "pve1",
      deviceType: "server",
      model: "Proxmox VE node",
      macAddress: null,
      ipAddress: null,
      serial: null,
      firmware: null,
      online: true,
      ports: [],
    },
    {
      name: "web01",
      deviceType: "vm",
      model: "QEMU virtual machine",
      macAddress: "AA:BB:CC:00:11:44",
      ipAddress: "192.168.1.50",
      serial: null,
      firmware: null,
      online: true,
      parentName: "pve1",
      ports: [
        {
          name: "net0",
          kind: "virtual",
          speed: "virtual",
          linkState: "up",
          mode: "access",
          untaggedVlanNumber: 10,
          taggedVlanNumbers: [],
          macAddress: "AA:BB:CC:00:11:44",
          virtualSwitchName: "vmbr0",
          ipAddresses: ["192.168.1.50"],
        },
      ],
    },
  ];
  const virtualSwitches = [
    {
      name: "vmbr0",
      hostName: "pve1",
      kind: "external",
      notes: "Members: eno1",
    },
  ];
  const wifi = {
    controllerName: "UniFi Network (UniFi console)",
    vendor: "Ubiquiti",
    managementIp: null,
    ssids: [
      { name: "HomeLab", vlanNumber: 10, security: "wpapsk", hidden: false },
    ],
  };

  setIntegrationClientOverrideForTests("unifi", {
    provider: "unifi",
    test: async () => ({
      product: "UniFi Network",
      version: "10.1.84",
      summary: {},
    }),
    fetchInventory: async () => ({
      collection: {
        vlans: [{ vlanNumber: 10, name: "Servers" }],
        subnets: [],
        dhcpScopes: [],
      },
      devices: [],
      importableDevices:
        importableDevices as unknown as import("../lib/integrations/inventory.js").IntegrationImportableDevice[],
      virtualSwitches:
        virtualSwitches as unknown as import("../lib/integrations/inventory.js").IntegrationVirtualSwitchSpec[],
      wifi,
      warnings: [],
    }),
  });
  try {
    const pullResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(adminToken),
      payload: {},
    });
    assert.equal(pullResponse.statusCode, 200, pullResponse.body);
    const pullBody = JSON.parse(pullResponse.body) as {
      deviceSnapshotToken: string;
      deviceSync: {
        devices: Array<{
          providerRecordId: string;
          action: string;
          name: string;
          portCount: number;
        }>;
        ssids: Array<{
          providerRecordId: string;
          action: string;
          name: string;
          vlanNumber: number | null;
        }>;
        virtualSwitches: Array<{
          providerRecordId: string;
          action: string;
        }>;
      };
    };
    assert.deepEqual(
      pullBody.deviceSync.devices.map((entry) => [
        entry.name,
        entry.action,
        entry.portCount,
      ]),
      [
        ["core-switch", "create", 2],
        ["office-ap", "create", 0],
        ["pve1", "create", 0],
        ["web01", "create", 1],
      ],
    );
    assert.deepEqual(
      pullBody.deviceSync.ssids.map((entry) => [
        entry.name,
        entry.action,
        entry.vlanNumber,
      ]),
      [["HomeLab", "create", 10]],
    );

    // Apply the networks first so the SSID VLAN link resolves, and seed a
    // management subnet so device IPs link as IP assignments.
    const vlanId = db
      .prepare(
        "INSERT INTO vlans (id, labId, vlanId, name) VALUES ('v_test', ?, 10, 'Servers')",
      )
      .run(labId);
    assert.ok(vlanId);
    db.prepare(
      "INSERT INTO subnets (id, labId, cidr, name) VALUES ('sub_test', ?, '192.168.1.0/24', 'Management')",
    ).run(labId);

    const applyResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/apply-devices`,
      headers: authHeaders(adminToken),
      payload: {
        snapshotToken: pullBody.deviceSnapshotToken,
        selectedProviderRecordIds: [
          ...pullBody.deviceSync.devices,
          ...pullBody.deviceSync.ssids,
          ...pullBody.deviceSync.virtualSwitches,
        ].map((entry) => entry.providerRecordId),
      },
    });
    assert.equal(applyResponse.statusCode, 200, applyResponse.body);
    const applyBody = JSON.parse(applyResponse.body) as {
      createdDeviceIds: string[];
      createdPortCount: number;
      createdSsidIds: string[];
      createdIpAssignmentIds: string[];
      linkedAccessPoints: number;
    };
    assert.equal(applyBody.createdDeviceIds.length, 4);
    assert.equal(applyBody.createdPortCount, 3);
    assert.equal(applyBody.createdSsidIds.length, 1);
    assert.equal(applyBody.linkedAccessPoints, 1);
    assert.equal(
      applyBody.createdIpAssignmentIds.length,
      3,
      "device IPs inside the seeded subnet become IP assignments",
    );
    const ipRows = db
      .prepare(
        "SELECT ipAddress FROM ipAssignments WHERE subnetId = 'sub_test' ORDER BY ipAddress",
      )
      .all() as Array<{ ipAddress: string }>;
    assert.deepEqual(
      ipRows.map((row) => row.ipAddress),
      ["192.168.1.2", "192.168.1.3", "192.168.1.50"],
    );

    // MACs are canonicalized to uppercase colon form on the way in.
    const apMac = db
      .prepare("SELECT macAddress FROM devices WHERE hostname = 'office-ap'")
      .get() as { macAddress: string };
    assert.equal(apMac.macAddress, "AA:BB:CC:00:11:33");

    // The guest hangs under its host with its NIC on the virtual switch.
    const guestRow = db
      .prepare(
        "SELECT id, placement, parentDeviceId FROM devices WHERE hostname = 'web01'",
      )
      .get() as {
      id: string;
      placement: string;
      parentDeviceId: string | null;
    };
    const hostRow = db
      .prepare("SELECT id FROM devices WHERE hostname = 'pve1'")
      .get() as { id: string };
    assert.equal(guestRow.placement, "virtual");
    assert.equal(guestRow.parentDeviceId, hostRow.id);
    const vswitchRow = db
      .prepare(
        "SELECT id, kind FROM virtualSwitches WHERE hostDeviceId = ? AND name = 'vmbr0'",
      )
      .get(hostRow.id) as { id: string; kind: string };
    assert.equal(vswitchRow.kind, "external");
    const guestPort = db
      .prepare(
        "SELECT kind, virtualSwitchId, vlanId, macAddress FROM ports WHERE deviceId = ?",
      )
      .get(guestRow.id) as {
      kind: string;
      virtualSwitchId: string | null;
      vlanId: string | null;
      macAddress: string | null;
    };
    assert.equal(guestPort.kind, "virtual");
    assert.equal(guestPort.virtualSwitchId, vswitchRow.id);
    assert.equal(guestPort.vlanId, "v_test");
    assert.equal(guestPort.macAddress, "AA:BB:CC:00:11:44");

    const switchRow = db
      .prepare(
        "SELECT deviceType, placement, rackId, macAddress, manufacturer FROM devices WHERE hostname = 'core-switch'",
      )
      .get() as {
      deviceType: string;
      placement: string;
      rackId: string | null;
      macAddress: string;
      manufacturer: string;
    };
    assert.equal(switchRow.deviceType, "switch");
    assert.equal(switchRow.placement, "room", "imported as loose gear");
    assert.equal(switchRow.rackId, null);
    assert.equal(switchRow.manufacturer, "Ubiquiti");

    const portRows = db
      .prepare(
        "SELECT ports.name, ports.kind, ports.speed, ports.mode, ports.vlanId, ports.allowedVlanIds FROM ports JOIN devices ON devices.id = ports.deviceId WHERE devices.hostname = 'core-switch' ORDER BY ports.position",
      )
      .all() as Array<{
      name: string;
      kind: string;
      speed: string;
      mode: string;
      vlanId: string | null;
      allowedVlanIds: string | null;
    }>;
    assert.deepEqual(portRows, [
      {
        name: "Port 1",
        kind: "rj45",
        speed: "1G",
        mode: "access",
        vlanId: "v_test",
        allowedVlanIds: null,
      },
      {
        name: "SFP 1",
        kind: "sfp_plus",
        speed: "10G",
        mode: "trunk",
        vlanId: null,
        allowedVlanIds: '["v_test"]',
      },
    ]);

    const ssidRow = db
      .prepare(
        "SELECT vlanId FROM wifiSsids WHERE labId = ? AND name = 'HomeLab'",
      )
      .get(labId) as { vlanId: string | null };
    assert.equal(ssidRow.vlanId, "v_test", "SSID linked to the VLAN");
    const apRow = db
      .prepare(
        "SELECT wifiAccessPoints.controllerId FROM wifiAccessPoints JOIN devices ON devices.id = wifiAccessPoints.deviceId WHERE devices.hostname = 'office-ap'",
      )
      .get() as { controllerId: string };
    assert.ok(apRow.controllerId, "AP linked to the controller");

    // Re-applying must be a no-op (merge semantics).
    const refreshSnapshot = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(adminToken),
      payload: {},
    });
    assert.equal(refreshSnapshot.statusCode, 200, refreshSnapshot.body);
    const refreshed = JSON.parse(refreshSnapshot.body) as {
      deviceSnapshotToken: string;
      deviceSync: {
        devices: Array<{ providerRecordId: string; action: string }>;
        ssids: Array<{ providerRecordId: string; action: string }>;
        virtualSwitches: Array<{
          providerRecordId: string;
          action: string;
        }>;
      };
    };
    assert.ok(
      [
        ...refreshed.deviceSync.devices,
        ...refreshed.deviceSync.ssids,
        ...refreshed.deviceSync.virtualSwitches,
      ].every((entry) => entry.action === "exists"),
    );
    const reapply = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/apply-devices`,
      headers: authHeaders(adminToken),
      payload: {
        snapshotToken: refreshed.deviceSnapshotToken,
        selectedProviderRecordIds: [
          ...refreshed.deviceSync.devices,
          ...refreshed.deviceSync.ssids,
          ...refreshed.deviceSync.virtualSwitches,
        ].map((entry) => entry.providerRecordId),
      },
    });
    assert.equal(reapply.statusCode, 400, reapply.body);
    const vswitchCount = db
      .prepare(
        "SELECT COUNT(*) AS n FROM virtualSwitches WHERE hostDeviceId = ?",
      )
      .get(hostRow.id) as { n: number };
    assert.equal(vswitchCount.n, 1, "vswitch upsert is idempotent");
  } finally {
    setIntegrationClientOverrideForTests("unifi", null);
  }
});

test("device apply imports only selected records and protects manual devices", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const manualResponse = await app.inject({
    method: "POST",
    url: "/api/devices",
    headers: authHeaders(adminToken),
    payload: {
      labId,
      hostname: "manual-switch",
      displayName: "Manual switch",
      deviceType: "switch",
      manufacturer: "Manual vendor",
      model: "Manual model",
      managementIp: "10.10.10.10",
      macAddress: "AA:BB:CC:00:00:01",
      status: "online",
      placement: "room",
    },
  });
  assert.equal(manualResponse.statusCode, 201, manualResponse.body);
  const manualId = (JSON.parse(manualResponse.body) as { id: string }).id;

  const connection = await createConnection(adminToken, {
    labId,
    provider: "unifi",
    name: "Selective controller",
    baseUrl: "https://unifi-selective.lab.internal",
    authKind: "api-key",
    authSecret: "api-key",
  });
  setIntegrationClientOverrideForTests("unifi", {
    provider: "unifi",
    test: async () => ({ product: "UniFi", version: null, summary: {} }),
    fetchInventory: async () => ({
      collection: { vlans: [], subnets: [], dhcpScopes: [] },
      devices: [],
      importableDevices: [
        {
          name: "provider-rename",
          deviceType: "switch",
          model: "Provider model",
          macAddress: "AA:BB:CC:00:00:01",
          ipAddress: "10.10.10.99",
          serial: "provider-serial",
          firmware: "provider-firmware",
          online: false,
          ports: [],
        },
        {
          name: "selected-switch",
          deviceType: "switch",
          model: null,
          macAddress: "AA:BB:CC:00:00:02",
          ipAddress: null,
          serial: null,
          firmware: null,
          online: true,
          ports: [],
        },
        {
          name: "unselected-switch",
          deviceType: "switch",
          model: null,
          macAddress: "AA:BB:CC:00:00:03",
          ipAddress: null,
          serial: null,
          firmware: null,
          online: true,
          ports: [],
        },
        {
          name: "orphan-guest",
          deviceType: "vm",
          model: null,
          macAddress: null,
          ipAddress: null,
          serial: null,
          firmware: null,
          online: true,
          parentName: "missing-host",
          ports: [],
        },
        {
          name: "pve-create",
          deviceType: "server",
          model: null,
          macAddress: "AA:BB:CC:00:00:04",
          ipAddress: null,
          serial: null,
          firmware: null,
          online: true,
          ports: [],
        },
        {
          name: "dependent-guest",
          deviceType: "vm",
          model: null,
          macAddress: "AA:BB:CC:00:00:05",
          ipAddress: null,
          serial: null,
          firmware: null,
          online: true,
          parentName: "pve-create",
          ports: [],
        },
      ],
      warnings: [],
    }),
  });

  const inventory = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${connection.id}/inventory`,
    headers: authHeaders(adminToken),
    payload: {},
  });
  assert.equal(inventory.statusCode, 200, inventory.body);
  const inventoryBody = JSON.parse(inventory.body) as {
    deviceSnapshotToken: string;
    deviceSync: {
      devices: Array<{
        providerRecordId: string;
        name: string;
        action: string;
        reason: string | null;
        proposedUpdates: string[];
      }>;
    };
  };
  const manualPreview = inventoryBody.deviceSync.devices.find(
    (entry) => entry.name === "provider-rename",
  );
  assert.equal(manualPreview?.action, "exists");
  assert.deepEqual(manualPreview?.proposedUpdates, []);
  const orphanPreview = inventoryBody.deviceSync.devices.find(
    (entry) => entry.name === "orphan-guest",
  );
  assert.equal(orphanPreview?.action, "conflict");
  assert.match(orphanPreview?.reason ?? "", /parent host missing-host/i);
  const selectedNames = new Set([
    "selected-switch",
    "dependent-guest",
  ]);
  const selectedProviderRecordIds = inventoryBody.deviceSync.devices
    .filter((entry) => selectedNames.has(entry.name))
    .map((entry) => entry.providerRecordId);

  const missingSelection = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${connection.id}/apply-devices`,
    headers: authHeaders(adminToken),
    payload: { snapshotToken: inventoryBody.deviceSnapshotToken },
  });
  assert.equal(missingSelection.statusCode, 400);

  const apply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${connection.id}/apply-devices`,
    headers: authHeaders(adminToken),
    payload: {
      snapshotToken: inventoryBody.deviceSnapshotToken,
      selectedProviderRecordIds,
    },
  });
  assert.equal(apply.statusCode, 200, apply.body);
  const result = JSON.parse(apply.body) as {
    createdDeviceIds: string[];
    skipped: string[];
  };
  assert.equal(result.createdDeviceIds.length, 1);
  assert.match(result.skipped.join(" "), /parent host pve-create/i);
  assert.deepEqual(
    db
      .prepare(
        "SELECT hostname, displayName, manufacturer, model, managementIp, status FROM devices WHERE id = ?",
      )
      .get(manualId),
    {
      hostname: "manual-switch",
      displayName: "Manual switch",
      manufacturer: "Manual vendor",
      model: "Manual model",
      managementIp: "10.10.10.10",
      status: "online",
    },
  );
  assert.ok(
    db
      .prepare(
        "SELECT id FROM devices WHERE labId = ? AND hostname = 'selected-switch'",
      )
      .get(labId),
  );
  assert.equal(
    db
      .prepare(
        "SELECT id FROM devices WHERE labId = ? AND hostname = 'unselected-switch'",
      )
      .get(labId),
    undefined,
  );
  assert.equal(
    db
      .prepare(
        "SELECT id FROM devices WHERE labId = ? AND hostname = 'orphan-guest'",
      )
      .get(labId),
    undefined,
  );

  const conflictInventory = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${connection.id}/inventory`,
    headers: authHeaders(adminToken),
    payload: {},
  });
  assert.equal(conflictInventory.statusCode, 200, conflictInventory.body);
  const conflictBody = JSON.parse(conflictInventory.body) as {
    deviceSnapshotToken: string;
    deviceSync: {
      devices: Array<{
        providerRecordId: string;
        name: string;
        action: string;
      }>;
    };
  };
  const orphanConflict = conflictBody.deviceSync.devices.find(
    (entry) => entry.name === "orphan-guest",
  );
  assert.equal(orphanConflict?.action, "conflict");
  const conflictApply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${connection.id}/apply-devices`,
    headers: authHeaders(adminToken),
    payload: {
      snapshotToken: conflictBody.deviceSnapshotToken,
      selectedProviderRecordIds: [orphanConflict?.providerRecordId],
    },
  });
  assert.equal(conflictApply.statusCode, 400, conflictApply.body);
});

function resetDatabase() {
  db.exec(`
    DELETE FROM userSessions;
    DELETE FROM oidcIdentities;
    DELETE FROM userLabAccess;
    DELETE FROM integrationSyncSchedules;
    DELETE FROM integrationConnections;
    DELETE FROM wifiRadioSsids;
    DELETE FROM wifiClientAssociations;
    DELETE FROM wifiRadios;
    DELETE FROM wifiAccessPoints;
    DELETE FROM wifiSsids;
    DELETE FROM wifiControllers;
    DELETE FROM auditLog;
    DELETE FROM ipAssignments;
    DELETE FROM dhcpScopes;
    DELETE FROM subnets;
    DELETE FROM ports;
    DELETE FROM vlans;
    DELETE FROM devices;
    DELETE FROM users;
    DELETE FROM labs;
  `);
  setBootstrapState(null);
}

test("Proxmox metadata survives preview and apply without changing existing records", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const connection = await createConnection(token, {
    labId, provider: "proxmox", name: "Metadata fixture", baseUrl: "https://proxmox.lab.internal",
    authKind: "api-token", authId: "fixture@pve!inventory", authSecret: "synthetic-proxmox-token",
    syncHosts: true, syncGuests: true,
  });
  const metadata = {
    cpuCores: null, memoryGb: null, storageGb: null, guestOsName: null,
    proxmoxVersion: null, notes: null,
  };
  const records = [
    integrationDevice({
      name: "metadata-node", deviceType: "server", macAddress: null,
      metadata: { ...metadata, cpuCores: 16, memoryGb: 64, proxmoxVersion: "8.2.4" },
    }),
    integrationDevice({
      name: "metadata-vm", deviceType: "vm", macAddress: null, parentName: "metadata-node",
      metadata: { ...metadata, cpuCores: 4, memoryGb: 8, storageGb: 32, guestOsName: "l26", notes: " VM notes " },
    }),
    integrationDevice({
      name: "metadata-container", deviceType: "container", macAddress: null, parentName: "metadata-node",
      metadata: { ...metadata, cpuCores: 2.5, memoryGb: -1, storageGb: 8, guestOsName: "LXC debian", notes: "Container notes" },
    }),
  ];
  setIntegrationClientOverrideForTests("proxmox", {
    provider: "proxmox",
    test: async () => ({ product: "Proxmox VE", version: "8.2.4", summary: {} }),
    fetchInventory: async () => ({
      collection: { vlans: [], subnets: [], dhcpScopes: [] },
      devices: [], importableDevices: records, warnings: [],
    }),
  });
  const url = `/api/integrations/connections/${connection.id}`;
  const pull = async () => {
    const result = await app.inject({
      method: "POST", url: `${url}/inventory`, headers: authHeaders(token), payload: {},
    });
    assert.equal(result.statusCode, 200, result.body);
    return JSON.parse(result.body) as {
      deviceSnapshotToken: string;
      importableDevices: IntegrationImportableDevice[];
      deviceSync: { devices: Array<{ providerRecordId: string; action: string }> };
    };
  };
  const preview = await pull();
  const previewContainer = preview.importableDevices.find(({ name }) => name === "metadata-container");
  assert.equal(previewContainer?.metadata?.cpuCores, null);
  assert.equal(previewContainer?.metadata?.memoryGb, null);
  assert.equal(previewContainer?.metadata?.storageGb, 8);
  const applied = await app.inject({
    method: "POST", url: `${url}/apply-devices`, headers: authHeaders(token),
    payload: {
      snapshotToken: preview.deviceSnapshotToken,
      selectedProviderRecordIds: preview.deviceSync.devices.map(({ providerRecordId }) => providerRecordId),
    },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  const readRecord = (hostname: string) => db.prepare(
    "SELECT cpuCores, memoryGb, storageGb, specs, notes FROM devices WHERE labId = ? AND hostname = ?",
  ).get(labId, hostname);
  assert.deepEqual(readRecord("metadata-node"), {
    cpuCores: 16, memoryGb: 64, storageGb: null, specs: "Proxmox version: 8.2.4", notes: null,
  });
  assert.deepEqual(readRecord("metadata-vm"), {
    cpuCores: 4, memoryGb: 8, storageGb: 32, specs: "Guest OS: l26", notes: "VM notes",
  });
  assert.deepEqual(readRecord("metadata-container"), {
    cpuCores: null, memoryGb: null, storageGb: 8, specs: "Guest OS: LXC debian", notes: "Container notes",
  });
  db.prepare("UPDATE devices SET notes = ? WHERE labId = ? AND hostname = ?")
    .run("Operator notes", labId, "metadata-vm");
  const repeated = await pull();
  assert.equal(repeated.deviceSync.devices.length, 3);
  assert.ok(repeated.deviceSync.devices.every(({ action }) => action === "exists"));
  assert.equal((readRecord("metadata-vm") as { notes: string }).notes, "Operator notes");
});

async function bootstrapAdmin() {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/bootstrap",
    payload: {
      username: "admin",
      displayName: "Auto-sync Admin",
      password: "super-secret-1",
    },
  });
  assert.equal(response.statusCode, 201);
  return (JSON.parse(response.body) as { token: string }).token;
}

async function firstLabId(token: string) {
  const response = await app.inject({
    method: "GET",
    url: "/api/labs",
    headers: authHeaders(token),
  });
  assert.equal(response.statusCode, 200);
  return (JSON.parse(response.body) as Array<{ id: string }>)[0].id;
}

async function createLab(token: string, name: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/labs",
    headers: authHeaders(token),
    payload: { name },
  });
  assert.equal(response.statusCode, 201, response.body);
  return (JSON.parse(response.body) as { id: string }).id;
}

async function createConnection(
  token: string,
  payload: Record<string, unknown>,
) {
  const response = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(token),
    payload,
  });
  assert.equal(response.statusCode, 201, response.body);
  return JSON.parse(response.body) as { id: string };
}

async function createSchedule(token: string, payload: Record<string, unknown>) {
  const response = await app.inject({
    method: "POST",
    url: "/api/integrations/schedules",
    headers: authHeaders(token),
    payload,
  });
  assert.equal(response.statusCode, 201, response.body);
  return JSON.parse(response.body) as { id: string };
}

async function createUserAndLogin(
  adminToken: string,
  input: {
    username: string;
    displayName: string;
    password: string;
    role: "editor" | "viewer";
    labAccess?: { labId: string; role: "editor" | "viewer" }[];
  },
) {
  const createResponse = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: authHeaders(adminToken),
    payload: input,
  });
  assert.equal(createResponse.statusCode, 201);
  const loginResponse = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: input.username, password: input.password },
  });
  assert.equal(loginResponse.statusCode, 200);
  return (JSON.parse(loginResponse.body) as { token: string }).token;
}

function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}
