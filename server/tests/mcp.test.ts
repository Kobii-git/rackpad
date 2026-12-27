import { DOWNGRADE_TO_70 } from "./helpers/legacy-schema.js";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "rackpad-mcp-"));
process.env.DATABASE_PATH = path.join(tempDir, "mcp-test.db");
process.env.NODE_ENV = "test";
process.env.OIDC_ENABLED = "0";
process.env.RACKPAD_SECRET_KEY = "mcp-test-secret";
process.env.MCP_ENABLED = "1";
process.env.RACKPAD_NATIVE_BACKUP_DIR = tempDir;

const { createApp } = await import("../app.js");
const { db } = await import("../db.js");
const { createNativeBackup } = await import("../lib/native-backup.js");
const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
const app = await createApp();

after(async () => {
  await app.close();
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.MCP_ENABLED;
  delete process.env.RACKPAD_NATIVE_BACKUP_DIR;
});

function json(response: { body: string }) { return JSON.parse(response.body) as Record<string, unknown>; }
function firstText(content: Array<{ type: string; text?: string }> | undefined) {
  const first = content?.[0];
  assert.equal(first?.type, "text");
  return first.text!;
}

test("real MCP SDK client previews one lab batch and a person applies it once", async () => {
  const bootstrap = await app.inject({ method: "POST", url: "/api/auth/bootstrap",
    payload: { username: "admin", displayName: "Admin", password: "super-secret-1" } });
  assert.equal(bootstrap.statusCode, 201, bootstrap.body);
  const session = (json(bootstrap) as { token: string }).token;
  const headers = { authorization: `Bearer ${session}` };
  const labResponse = await app.inject({ method: "POST", url: "/api/labs", headers, payload: { name: "MCP Lab" } });
  assert.equal(labResponse.statusCode, 201, labResponse.body);
  const labId = String(json(labResponse).id);
  const tokenResponse = await app.inject({ method: "POST", url: "/api/mcp-tokens", headers,
    payload: { name: "Test client", capability: "write", labIds: [labId], expiresInDays: 1 } });
  assert.equal(tokenResponse.statusCode, 201, tokenResponse.body);
  const issued = json(tokenResponse) as { id: string; token: string };
  const listed = await app.inject({ method: "GET", url: "/api/mcp-tokens", headers });
  assert.equal(listed.statusCode, 200);
  assert.ok(!listed.body.includes(issued.token));
  const logicalBackup = await app.inject({ method: "GET", url: "/api/admin/export", headers });
  assert.equal(logicalBackup.statusCode, 200);
  assert.ok(!logicalBackup.body.includes("mcpTokens"));
  assert.ok(!logicalBackup.body.includes(issued.token));
  const nativeBackup = await createNativeBackup("admin");
  const snapshot = new Database(path.join(tempDir, nativeBackup.name), { readonly: true });
  try {
    assert.equal((snapshot.prepare("SELECT COUNT(*) AS n FROM mcpTokens").get() as { n: number }).n, 0);
  } finally { snapshot.close(); }
  const storedHash = (db.prepare("SELECT tokenHash FROM mcpTokens WHERE id = ?").get(issued.id) as { tokenHash: string }).tokenHash;
  assert.equal(readFileSync(path.join(tempDir, nativeBackup.name)).includes(Buffer.from(storedHash)), false);
  const legacyPath = path.join(tempDir, "legacy-schema-52.db");
  await db.backup(legacyPath);
  const legacy = new Database(legacyPath);
  try {
    legacy.exec(DOWNGRADE_TO_70 + "ALTER TABLE dockerContainerLinks DROP COLUMN stackName; ALTER TABLE dockerContainerLinks DROP COLUMN stackKind; DROP TRIGGER docker_auto_import_host_lab_change; ALTER TABLE dockerImportSources DROP COLUMN autoImportHostDeviceId; DROP TRIGGER proxmox_sync_record_device_change; DROP TABLE proxmoxSyncRecords; ALTER TABLE deviceMonitors DROP COLUMN observedLinkSpeedMbps;");
    legacy.exec("DROP TRIGGER proxmox_observation_device_change; DROP TABLE proxmoxObservations; DROP TRIGGER vlan_segment_insert; DROP TRIGGER vlan_segment_update; DROP INDEX idx_vlans_segment_vlanId; DROP INDEX idx_vlans_lab_vlanId; ALTER TABLE vlans DROP COLUMN segmentId; CREATE UNIQUE INDEX idx_vlans_lab_vlanId ON vlans(labId, vlanId); DROP TABLE networkSegments; DROP TABLE documentationAttachments; DROP INDEX idx_ip_discovery_exclusions; ALTER TABLE ipAssignments DROP COLUMN skipDiscovery; ALTER TABLE ports DROP COLUMN mtu; ALTER TABLE integrationConnections DROP COLUMN options; DROP TRIGGER external_binding_delete; DROP TRIGGER external_binding_update; DROP TRIGGER external_binding_detach; DROP TRIGGER external_device_lab; DROP TABLE externalMonitorMappings; DROP TABLE integrationRecordBindings; DROP TABLE integrationLatestReadings; ALTER TABLE integrationConnections DROP COLUMN healthPollingEnabled; ALTER TABLE integrationConnections DROP COLUMN healthIntervalSeconds; ALTER TABLE integrationConnections DROP COLUMN healthLastCheckedAt; ALTER TABLE integrationConnections DROP COLUMN healthLastError; DROP TRIGGER floorplan_background_revision; DROP TRIGGER floorplan_marker_insert; DROP TRIGGER floorplan_marker_update; DROP TRIGGER floorplan_marker_delete; DROP TRIGGER floorplan_device_room; DROP TRIGGER floorplan_rack_room; DROP TABLE roomFloorplanMarkers; DROP TABLE roomFloorplans; DROP TRIGGER device_reference_immutable; DROP TRIGGER cable_reference_immutable; DROP INDEX idx_devices_publicReference; DROP INDEX idx_portLinks_publicReference; ALTER TABLE devices DROP COLUMN publicReference; ALTER TABLE portLinks DROP COLUMN publicReference; ALTER TABLE auditLog DROP COLUMN labIds; DROP INDEX IF EXISTS idx_auditLog_entity; ALTER TABLE deviceMonitors DROP COLUMN lastAlertAttemptAt; ALTER TABLE deviceMonitors DROP COLUMN pendingAlertAt; ALTER TABLE deviceMonitors DROP COLUMN pendingAlertKind; ALTER TABLE deviceServices DROP COLUMN transportProtocol; ALTER TABLE deviceServices DROP COLUMN networkPort; ALTER TABLE rooms DROP COLUMN headerColor; ALTER TABLE racks DROP COLUMN headerColor; ALTER TABLE devices DROP COLUMN labelPosition; DROP TABLE deviceStackMemberLayouts; DROP TABLE mcpTokens; UPDATE schemaVersion SET version = 52");
    assert.equal(validateRackpadSqliteDatabase(legacy, "Legacy snapshot"), 52);
  } finally { legacy.close(); }
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "rackpad-mcp-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  const transport = new StreamableHTTPClientTransport(new URL("/api/mcp", address), {
    requestInit: { headers: { authorization: `Bearer ${issued.token}` } },
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "propose_inventory"));
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
      "list_connections", "list_devices", "list_labs", "list_ports", "list_racks", "list_rooms",
      "propose_device_updates", "propose_inventory",
    ]);
    assert.equal(tools.tools.find(tool=>tool.name==="propose_inventory")!.inputSchema.type,"object");
    for (const name of ["A room", "B room"]) assert.equal((await app.inject({method:"POST",url:"/api/rooms",headers,payload:{labId,name}})).statusCode,201);
    const firstPage = JSON.parse(firstText((await client.callTool({name:"list_rooms",arguments:{labId,limit:1,cursor:0}})).content));
    assert.equal(firstPage.items.length,1); assert.equal(firstPage.nextCursor,1);
    const secondPage = JSON.parse(firstText((await client.callTool({name:"list_rooms",arguments:{labId,limit:1,cursor:firstPage.nextCursor}})).content));
    assert.equal(secondPage.items.length,1); assert.equal(secondPage.nextCursor,null); assert.notEqual(firstPage.items[0].id,secondPage.items[0].id);
    const exhausted = JSON.parse(firstText((await client.callTool({name:"list_rooms",arguments:{labId,limit:1,cursor:2}})).content));
    assert.deepEqual(exhausted.items,[]); assert.equal(exhausted.nextCursor,null);

    const labs = await client.callTool({ name: "list_labs", arguments: { limit: 1, cursor: 0 } });
    assert.equal(JSON.parse(firstText(labs.content)).items[0].id, labId);
    const overLimit = await client.callTool({ name: "list_labs", arguments: { limit: 101, cursor: 0 } });
    assert.equal(overLimit.isError, true);
    const createdFields = {
      macAddress: "02:00:00:00:00:11", managementIp: "192.0.2.11", serial: "MCP-serial",
      cpuCores: 8, memoryGb: 16, storageGb: 256.5, specs: "Fixture hardware",
    };
    const batch = { labId,
      racks: [{ key: "rack", name: "Proposed Rack", totalU: 12 }],
      devices: [{ ...createdFields, macAddress: "02-00-00-00-00-11",
        key: "device", hostname: "proposed-device", deviceType: "server", placement: {
        mountKind: "direct", rack: { key: "rack" }, startU: 2, heightU: 1, face: "front", column: 0, columnSpan: 12,
      } }],
      ports: [{ key: "port", device: { key: "device" }, name: "eth0", kind: "rj45", face: "front" }],
      connections: [],
    };
    const proposed = await client.callTool({ name: "propose_inventory", arguments: batch });
    assert.equal(proposed.isError, undefined, JSON.stringify(proposed));
    const draft = JSON.parse(firstText(proposed.content)) as { id: string; reviewLink: string; summary: { devices: Array<typeof createdFields & { id: string }>; ports: Array<{ id: string }> } };
    assert.equal(draft.summary.devices.length, 1);
    const deviceId = draft.summary.devices[0].id;
    const readDevice = () => db.prepare(`
      SELECT macAddress, managementIp, serial, cpuCores, memoryGb, storageGb, specs
      FROM devices WHERE id = ?
    `).get(deviceId);
    assert.equal(draft.summary.devices[0].macAddress, createdFields.macAddress);
    assert.equal(draft.reviewLink, `/mcp-proposals/${draft.id}`);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM devices WHERE labId = ?").get(labId) as { n: number }).n, 0);
    const reviewed = await app.inject({method:"GET",url:`/api/mcp-proposals/${draft.id}`,headers});
    assert.equal(reviewed.statusCode,200,reviewed.body); assert.equal(json(reviewed).id,draft.id);
    const applied = await app.inject({ method: "POST", url: `/api/mcp-proposals/${draft.id}/apply`, headers });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM devices WHERE labId = ?").get(labId) as { n: number }).n, 1);
    assert.deepEqual(readDevice(), createdFields);
    const listedDevice = JSON.parse(firstText((await client.callTool({
      name: "list_devices", arguments: { labId },
    })).content)).items[0];
    for (const [field, value] of Object.entries(createdFields)) assert.equal(listedDevice[field], value);
    assert.deepEqual((db.prepare("SELECT action FROM auditLog WHERE action LIKE 'mcp.proposal.%' ORDER BY action").all() as Array<{ action: string }>).map(({ action }) => action),
      ["mcp.proposal.device.create", "mcp.proposal.port.create", "mcp.proposal.rack.create"]);
    const repeated = await app.inject({ method: "POST", url: `/api/mcp-proposals/${draft.id}/apply`, headers });
    assert.equal(repeated.statusCode, 404);

    const otherLab = await app.inject({ method: "POST", url: "/api/labs", headers, payload: { name: "Other Lab" } });
    assert.equal(otherLab.statusCode, 201);
    const otherLabId = String(json(otherLab).id);
    const crossLab = await client.callTool({ name: "list_rooms", arguments: { labId: otherLabId } });
    assert.equal(crossLab.isError, true);
    const otherDevice = await app.inject({ method: "POST", url: "/api/devices", headers,
      payload: { labId: otherLabId, hostname: "other-lab-device", deviceType: "server", placement: "room",
        macAddress: "02:00:00:00:00:33" } });
    assert.equal(otherDevice.statusCode, 201, otherDevice.body);
    const otherDeviceId = String(json(otherDevice).id);
    const otherPort = await app.inject({ method: "POST", url: "/api/ports", headers,
      payload: { deviceId: String(json(otherDevice).id), name: "eth9", kind: "rj45" } });
    assert.equal(otherPort.statusCode, 201, otherPort.body);
    const crossLabLink = await app.inject({ method: "POST", url: "/api/port-links", headers,
      payload: { fromPortId: draft.summary.ports[0].id, toPortId: String(json(otherPort).id),
        label: "hidden-cross-lab-link" } });
    assert.equal(crossLabLink.statusCode, 201, crossLabLink.body);
    const scopedConnections = await client.callTool({ name: "list_connections", arguments: { labId } });
    assert.equal(scopedConnections.isError, undefined);
    assert.deepEqual(JSON.parse(firstText(scopedConnections.content)).items, []);
    const malformed = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: "Bearer rpmcp_invalid", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(malformed.status, 401);
    const badOrigin = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: `Bearer ${issued.token}`, origin: "https://untrusted.example",
        "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) });
    assert.equal(badOrigin.status, 403);
    const badHost = await app.inject({ method: "POST", url: "/api/mcp",
      headers: { host: "untrusted.example", authorization: `Bearer ${issued.token}`,
        "content-type": "application/json", accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 3, method: "ping" } });
    assert.equal(badHost.statusCode, 403);

    const viewerResponse = await app.inject({ method: "POST", url: "/api/users", headers,
      payload: { username: "mcp-viewer", displayName: "MCP Viewer", password: "viewer-password-1", role: "viewer",
        labAccess: [{ labId, role: "viewer" }] } });
    assert.equal(viewerResponse.statusCode, 201, viewerResponse.body);
    const viewerId = String(json(viewerResponse).id);
    const viewerLogin = await app.inject({ method: "POST", url: "/api/auth/login",
      payload: { username: "mcp-viewer", password: "viewer-password-1" } });
    assert.equal(viewerLogin.statusCode, 200);
    const viewerHeaders = { authorization: `Bearer ${String(json(viewerLogin).token)}` };
    const viewerWrite = await app.inject({ method: "POST", url: "/api/mcp-tokens", headers: viewerHeaders,
      payload: { name: "Denied", capability: "write", labIds: [labId], expiresInDays: 1 } });
    assert.equal(viewerWrite.statusCode, 403);
    const viewerRead = await app.inject({ method: "POST", url: "/api/mcp-tokens", headers: viewerHeaders,
      payload: { name: "Viewer read", capability: "read", labIds: [labId], expiresInDays: 1 } });
    assert.equal(viewerRead.statusCode, 201, viewerRead.body);
    const viewerToken = String(json(viewerRead).token);
    const viewerClient = new Client({ name: "viewer-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await viewerClient.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", address), {
      requestInit: { headers: { authorization: `Bearer ${viewerToken}` } },
    }));
    try {
      assert.ok(!(await viewerClient.listTools()).tools.some((tool) => tool.name.startsWith("propose_")));
      await assert.rejects(() => viewerClient.callTool({ name: "propose_device_updates",
        arguments: { labId, devices: [{ deviceId, changes: { memoryGb: 64 } }] } }),
      /Tool propose_device_updates not found/);
      const scopedRead=await viewerClient.callTool({name:"list_devices",arguments:{labId}});assert.equal(scopedRead.isError,undefined);
      db.prepare("DELETE FROM userLabAccess WHERE userId=?").run(viewerId);
      await assert.rejects(()=>viewerClient.listTools(),/401|expired or invalid/i);

    } finally { await viewerClient.close(); }

    db.prepare("DELETE FROM userLabAccess WHERE userId = ?").run(viewerId);
    const grantDenied = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(grantDenied.status, 401);

    const peer = await app.inject({ method: "POST", url: "/api/devices", headers, payload: {
      labId, hostname: "duplicate-mac-peer", deviceType: "server", macAddress: "02:00:00:00:00:22",
    } });
    assert.equal(peer.statusCode, 201, peer.body);
    const peerId = String(json(peer).id);
    db.prepare("UPDATE devices SET ignoreDuplicateMac = 1 WHERE id = ?").run(deviceId);
    const proposeUpdates = (devices: Array<{ deviceId: string; changes: Record<string, unknown> }>, targetLab = labId) =>
      client.callTool({ name: "propose_device_updates", arguments: { labId: targetLab, devices } });

    const duplicateCreate = await client.callTool({ name: "propose_inventory", arguments: {
      labId, devices: [{ key: "warn", hostname: "duplicate-mac-preview", deviceType: "server", macAddress: "020000000022" }],
    } });
    assert.equal(duplicateCreate.isError, undefined);
    assert.match(JSON.parse(firstText(duplicateCreate.content)).summary.warnings[0], /Duplicate MAC address 02:00:00:00:00:22/);

    const changes = {
      macAddress: "0200.0000.0022", managementIp: "192.0.2.21", cpuCores: 12, memoryGb: null,
      storageGb: 0, specs: "Updated hardware",
    };
    const update = await proposeUpdates([{ deviceId, changes }]);
    assert.equal(update.isError, undefined, firstText(update.content));
    const updateDraft = JSON.parse(firstText(update.content));
    assert.deepEqual(readDevice(), createdFields);
    assert.deepEqual(updateDraft.summary.deviceUpdates, [{
      id: deviceId, hostname: "proposed-device", changes: [
        { field: "macAddress", before: "02:00:00:00:00:11", after: "02:00:00:00:00:22" },
        { field: "managementIp", before: "192.0.2.11", after: "192.0.2.21" },
        { field: "cpuCores", before: 8, after: 12 },
        { field: "memoryGb", before: 16, after: null },
        { field: "storageGb", before: 256.5, after: 0 },
        { field: "specs", before: "Fixture hardware", after: "Updated hardware" },
      ],
    }]);
    const ipamWarning = "Management IP changes leave IPAM allocations unchanged. Review these addresses in IPAM.";
    assert.deepEqual(updateDraft.summary.warnings, ["Duplicate MAC address 02:00:00:00:00:22 on 2 devices in this lab.", ipamWarning]);
    assert.deepEqual(updateDraft.summary.existingIpamAddresses, []);
    const readUpdate = await app.inject({ method: "GET", url: `/api/mcp-proposals/${updateDraft.id}`, headers });
    assert.equal(readUpdate.statusCode, 200, readUpdate.body);
    assert.deepEqual(json(readUpdate).summary, updateDraft.summary);
    assert.equal((await app.inject({ method: "POST", url: `/api/mcp-proposals/${updateDraft.id}/apply`,
      headers: { authorization: `Bearer ${issued.token}` } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: `/api/mcp-proposals/${updateDraft.id}/apply`,
      headers: viewerHeaders })).statusCode, 404);
    // Background polling and edits outside this proposal must survive Apply.
    db.prepare("UPDATE devices SET lastSeen = CURRENT_TIMESTAMP, status = 'online' WHERE id IN (?, ?)").run(deviceId, peerId);
    db.prepare("UPDATE devices SET specs = 'Independent edit' WHERE id = ?").run(peerId);
    db.prepare("UPDATE ports SET linkState = 'up' WHERE deviceId = ?").run(deviceId);
    const appliedUpdate = await app.inject({ method: "POST", url: `/api/mcp-proposals/${updateDraft.id}/apply`, headers });
    assert.equal(appliedUpdate.statusCode, 200, appliedUpdate.body);
    assert.equal(db.prepare("SELECT specs FROM devices WHERE id = ?").pluck().get(peerId), "Independent edit");
    assert.equal(db.prepare("SELECT status FROM devices WHERE id = ?").pluck().get(deviceId), "online");
    const updatedFields = { ...createdFields, ...changes, macAddress: "02:00:00:00:00:22" };
    assert.deepEqual(readDevice(), updatedFields);
    assert.equal(db.prepare("SELECT ignoreDuplicateMac FROM devices WHERE id = ?").pluck().get(deviceId), 0);
    assert.equal(db.prepare("SELECT COUNT(*) FROM ipAssignments WHERE deviceId = ?").pluck().get(deviceId), 0);
    assert.deepEqual(db.prepare("SELECT entityId, labIds FROM auditLog WHERE action = 'mcp.proposal.device.update'").get(),
      { entityId: deviceId, labIds: JSON.stringify([labId]) });
    assert.equal((await app.inject({ method: "POST", url: `/api/mcp-proposals/${updateDraft.id}/apply`, headers })).statusCode, 404);

    const isolatedMac = await proposeUpdates([{ deviceId, changes: { macAddress: "02:00:00:00:00:33" } }]);
    assert.equal(isolatedMac.isError, undefined);
    assert.deepEqual(JSON.parse(firstText(isolatedMac.content)).summary.warnings, []);
    for (const invalid of [{}, { hostname: "not-a-metadata-field" }, { macAddress: "zz020000000011" },
      { managementIp: "192.0.2.256" }, { cpuCores: 1.5 }, { memoryGb: 0 }, { storageGb: -1 }]) {
      assert.equal((await proposeUpdates([{ deviceId, changes: invalid }])).isError, true);
    }
    assert.equal((await proposeUpdates([{ deviceId, changes: { cpuCores: 12 } }])).isError, true);
    assert.equal((await proposeUpdates([{ deviceId, changes: { cpuCores: 13 } }, { deviceId, changes: { cpuCores: 14 } }])).isError, true);
    assert.equal((await proposeUpdates([{ deviceId: otherDeviceId, changes: { cpuCores: 13 } }], otherLabId)).isError, true);
    assert.equal((await proposeUpdates([
      { deviceId, changes: { cpuCores: 13 } },
      { deviceId: otherDeviceId, changes: { cpuCores: 14 } },
    ])).isError, true);
    assert.deepEqual(readDevice(), updatedFields);

    const staleUpdate = await proposeUpdates([{ deviceId, changes: { specs: "Conflicting update" } }]);
    assert.equal(staleUpdate.isError, undefined);
    db.prepare("UPDATE devices SET specs = ? WHERE id = ?").run("Operator edit", deviceId);
    const staleUpdateId = JSON.parse(firstText(staleUpdate.content)).id;
    const staleUpdateApply = await app.inject({ method: "POST", url: `/api/mcp-proposals/${staleUpdateId}/apply`, headers });
    assert.equal(staleUpdateApply.statusCode, 409, staleUpdateApply.body);
    assert.deepEqual(readDevice(), { ...updatedFields, specs: "Operator edit" });

    const atomicUpdate = await proposeUpdates([
      { deviceId, changes: { cpuCores: 13 } },
      { deviceId: peerId, changes: { cpuCores: 2 } },
    ]);
    assert.equal(atomicUpdate.isError, undefined);
    const atomicUpdateId = JSON.parse(firstText(atomicUpdate.content)).id;
    db.exec(`CREATE TRIGGER mcp_test_update_failure BEFORE UPDATE OF cpuCores ON devices
      WHEN NEW.hostname = 'duplicate-mac-peer' BEGIN SELECT RAISE(ABORT, 'test update failure'); END;`);
    try {
      const rejected = await app.inject({ method: "POST", url: `/api/mcp-proposals/${atomicUpdateId}/apply`, headers });
      assert.equal(rejected.statusCode, 500, rejected.body);
      assert.deepEqual(readDevice(), { ...updatedFields, specs: "Operator edit" });
      assert.equal(db.prepare("SELECT cpuCores FROM devices WHERE id = ?").pluck().get(peerId), null);
      assert.equal(db.prepare("SELECT COUNT(*) FROM auditLog WHERE action = 'mcp.proposal.device.update'").pluck().get(), 1);
    } finally {
      db.exec("DROP TRIGGER mcp_test_update_failure");
    }

    const addressDraft = async (managementIp: string | null) => {
      const proposal = await proposeUpdates([{ deviceId, changes: { managementIp } }]);
      assert.equal(proposal.isError, undefined, firstText(proposal.content));
      return JSON.parse(firstText(proposal.content));
    };
    const applyDraft = (id: string) => app.inject({ method: "POST", url: `/api/mcp-proposals/${id}/apply`, headers });
    const beforeAllocation = await addressDraft("192.0.2.31");
    db.prepare("INSERT INTO subnets (id, labId, cidr, name) VALUES ('ipam-review', ?, '192.0.2.0/24', 'Review')").run(labId);
    db.prepare(`INSERT INTO ipAssignments (id, subnetId, ipAddress, assignmentType, deviceId)
      VALUES ('primary', 'ipam-review', '192.0.2.21', 'device', ?), ('peer', 'ipam-review', '192.0.2.31', 'device', ?)`)
      .run(deviceId, peerId);
    assert.equal((await applyDraft(beforeAllocation.id)).statusCode, 409);
    assert.equal((await applyDraft(beforeAllocation.id)).statusCode, 404);
    assert.deepEqual(readDevice(), { ...updatedFields, specs: "Operator edit" });
    const clearing = await addressDraft(null);
    assert.deepEqual(clearing.summary.warnings, [ipamWarning]);
    assert.deepEqual(clearing.summary.existingIpamAddresses, ["192.0.2.21"]);
    const beforeGuest = await addressDraft("192.0.2.31");
    const sharedGuest = await app.inject({ method: "POST", url: "/api/devices", headers, payload: {
      labId, hostname: "host-shared-mcp-guest", deviceType: "container", placement: "virtual",
      parentDeviceId: deviceId, networkMode: "host-shared", managementIp: "192.0.2.21",
    } });
    assert.equal(sharedGuest.statusCode, 201, sharedGuest.body);
    const guestId = String(json(sharedGuest).id);
    assert.equal((await applyDraft(beforeGuest.id)).statusCode, 409);
    assert.equal(db.prepare("SELECT COUNT(*) FROM auditLog WHERE action = 'mcp.proposal.device.update'").pluck().get(), 1);
    assert.equal((await proposeUpdates([{ deviceId: guestId, changes: { managementIp: "192.0.2.55" } }])).isError, true);
    const inheritance = await proposeUpdates([
      { deviceId, changes: { managementIp: "192.0.2.31" } },
      { deviceId: guestId, changes: { cpuCores: 2 } },
    ]);
    assert.equal(inheritance.isError, undefined, firstText(inheritance.content));
    const inheritedDraft = JSON.parse(firstText(inheritance.content));
    assert.deepEqual(inheritedDraft.summary.warnings, [ipamWarning]);
    assert.deepEqual(inheritedDraft.summary.existingIpamAddresses, ["192.0.2.21", "192.0.2.31"]);
    assert.deepEqual(inheritedDraft.summary.deviceUpdates, [
      { id: deviceId, hostname: "proposed-device", changes: [
        { field: "managementIp", before: "192.0.2.21", after: "192.0.2.31" },
      ] },
      { id: guestId, hostname: "host-shared-mcp-guest", changes: [
        { field: "cpuCores", before: null, after: 2 },
        { field: "managementIp", before: "192.0.2.21", after: "192.0.2.31" },
      ] },
    ]);
    const guestAddress = db.prepare("SELECT managementIp, cpuCores FROM devices WHERE id = ?");
    assert.deepEqual(guestAddress.get(guestId), { managementIp: "192.0.2.21", cpuCores: null });
    const inheritedApply = await app.inject({ method: "POST", url: `/api/mcp-proposals/${inheritedDraft.id}/apply`, headers });
    assert.equal(inheritedApply.statusCode, 200, inheritedApply.body);
    assert.deepEqual(guestAddress.get(guestId), { managementIp: "192.0.2.31", cpuCores: 2 });
    assert.deepEqual(guestAddress.get(deviceId), { managementIp: "192.0.2.31", cpuCores: 12 });
    assert.deepEqual(db.prepare("SELECT ipAddress, deviceId FROM ipAssignments WHERE subnetId = 'ipam-review' ORDER BY ipAddress").all(),
      [{ ipAddress: "192.0.2.21", deviceId }, { ipAddress: "192.0.2.31", deviceId: peerId }]);
    assert.equal(db.prepare("SELECT COUNT(*) FROM auditLog WHERE action = 'mcp.proposal.device.update' AND entityId = ?")
      .pluck().get(guestId), 1);

    const badBatch = { labId, racks: [{ key: "rollback", name: "Rollback Rack" }], devices: [], ports: [],
      connections: [{ from: { id: "missing" }, to: { id: "also-missing" } }] };
    const rejected = await client.callTool({ name: "propose_inventory", arguments: badBatch });
    assert.equal(rejected.isError, true);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM racks WHERE name = 'Rollback Rack'").get() as { n: number }).n, 0);
    const duplicate = await client.callTool({ name: "propose_inventory", arguments: {
      labId, racks: [{ key: "duplicate", name: "First" }, { key: "duplicate", name: "Second" }],
      devices: [], ports: [], connections: [],
    } });
    assert.equal(duplicate.isError, true);
    const existingHostname = await client.callTool({ name: "propose_inventory", arguments: {
      labId, racks: [], devices: [{ key: "duplicate-device", hostname: "proposed-device", deviceType: "server" }],
      ports: [], connections: [],
    } });
    assert.equal(existingHostname.isError, true);

    const macEdit = await proposeUpdates([{ deviceId, changes: { macAddress: "020000000044" } }]);
    assert.equal(macEdit.isError, undefined);
    const macDraft = JSON.parse(firstText(macEdit.content));
    assert.deepEqual(macDraft.summary.warnings, []);
    db.prepare("UPDATE devices SET macAddress = '02:00:00:00:00:44' WHERE id = ?").run(peerId);
    assert.equal((await applyDraft(macDraft.id)).statusCode, 409);
    assert.equal(db.prepare("SELECT macAddress FROM devices WHERE id = ?").pluck().get(deviceId), "02:00:00:00:00:22");

    const polled = await client.callTool({ name: "propose_inventory", arguments: {
      labId, racks: [{ key: "poll", name: "Monitoring Rack" }], devices: [], ports: [], connections: [],
    } });
    assert.equal(polled.isError, undefined);
    db.prepare("UPDATE devices SET lastSeen = NULL, status = 'offline' WHERE id = ?").run(peerId);
    db.prepare("UPDATE ports SET linkState = 'down' WHERE deviceId = ?").run(deviceId);
    assert.equal((await applyDraft(JSON.parse(firstText(polled.content)).id)).statusCode, 200);

    const stale = await client.callTool({ name: "propose_inventory", arguments: {
      labId, racks: [{ key: "stale", name: "Stale Rack" }], devices: [], ports: [], connections: [],
    } });
    assert.equal(stale.isError, undefined);
    const staleId = (JSON.parse(firstText(stale.content)) as { id: string }).id;
    const wrongUserApply = await app.inject({ method: "POST", url: `/api/mcp-proposals/${staleId}/apply`, headers: viewerHeaders });
    assert.equal(wrongUserApply.statusCode, 404);
    const draftOwnerId = (db.prepare("SELECT userId FROM mcpTokens WHERE id = ?").get(issued.id) as { userId: string }).userId;
    db.prepare("UPDATE users SET role = 'viewer' WHERE id = ?").run(draftOwnerId);
    try {
      const hidden = await app.inject({ method: "GET", url: `/api/mcp-proposals/${staleId}`, headers });
      assert.equal(hidden.statusCode, 404);
      const denied = await app.inject({ method: "POST", url: `/api/mcp-proposals/${staleId}/apply`, headers });
      assert.equal(denied.statusCode, 403);
    } finally {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(draftOwnerId);
    }
    const changed = await app.inject({ method: "POST", url: "/api/racks", headers,
      payload: { labId, name: "Concurrent Rack" } });
    assert.equal(changed.statusCode, 201, changed.body);
    const staleApply = await app.inject({ method: "POST", url: `/api/mcp-proposals/${staleId}/apply`, headers });
    assert.equal(staleApply.statusCode, 409);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM racks WHERE name = 'Stale Rack'").get() as { n: number }).n, 0);

    const rollbackDraftResponse = await client.callTool({ name: "propose_inventory", arguments: {
      labId, racks: [{ key: "atomic", name: "Atomic Rack" }],
      devices: [{ key: "failure", hostname: "forced-failure", deviceType: "server" }],
      ports: [], connections: [],
    } });
    assert.equal(rollbackDraftResponse.isError, undefined);
    const rollbackDraftId = (JSON.parse(firstText(rollbackDraftResponse.content)) as { id: string }).id;
    const rackAudits = db.prepare("SELECT COUNT(*) FROM auditLog WHERE action = 'mcp.proposal.rack.create'").pluck();
    assert.equal(rackAudits.get(), 2);
    db.exec(`CREATE TRIGGER mcp_test_failure BEFORE INSERT ON devices
      WHEN NEW.hostname = 'forced-failure' BEGIN SELECT RAISE(ABORT, 'test apply failure'); END;`);
    try {
      const failedApply = await app.inject({ method: "POST", url: `/api/mcp-proposals/${rollbackDraftId}/apply`, headers });
      assert.equal(failedApply.statusCode, 500);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM racks WHERE name = 'Atomic Rack'").get() as { n: number }).n, 0);
      assert.equal(rackAudits.get(), 2);
    } finally { db.exec("DROP TRIGGER mcp_test_failure"); }

    const expiringDraftResponse = await client.callTool({ name: "propose_inventory", arguments: {
      labId, racks: [{ key: "expires", name: "Expired Draft Rack" }], devices: [], ports: [], connections: [],
    } });
    assert.equal(expiringDraftResponse.isError, undefined);
    const expiringDraftId = (JSON.parse(firstText(expiringDraftResponse.content)) as { id: string }).id;
    const realNow = Date.now;
    Date.now = () => realNow() + 60 * 60 * 1000 + 1;
    try {
      const expiredApply = await app.inject({ method: "POST", url: `/api/mcp-proposals/${expiringDraftId}/apply`, headers });
      assert.equal(expiredApply.statusCode, 404);
    } finally { Date.now = realNow; }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM racks WHERE name = 'Expired Draft Rack'").get() as { n: number }).n, 0);

    const expiryResponse = await app.inject({ method: "POST", url: "/api/mcp-tokens", headers,
      payload: { name: "Expired", capability: "read", labIds: [labId], expiresInDays: 1 } });
    assert.equal(expiryResponse.statusCode, 201);
    const expiryToken = json(expiryResponse) as { id: string; token: string };
    db.prepare("UPDATE mcpTokens SET expiresAt = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", expiryToken.id);
    const expiredClient=new Client({name:"expired-sdk",version:"1.0.0"},{versionNegotiation:{mode:{pin:"2026-07-28"}}});
    try {await assert.rejects(()=>expiredClient.connect(new StreamableHTTPClientTransport(new URL("/api/mcp",address),{requestInit:{headers:{authorization:`Bearer ${expiryToken.token}`}}})),/401|expired or invalid/i);} finally {await expiredClient.close();}
    const expired = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: `Bearer ${expiryToken.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(expired.status, 401);

    const ownerId = (db.prepare("SELECT userId FROM mcpTokens WHERE id = ?").get(issued.id) as { userId: string }).userId;
    db.prepare("UPDATE users SET role = 'viewer' WHERE id = ?").run(ownerId);
    const roleDenied = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(roleDenied.status, 401);
    await assert.rejects(()=>client.listTools(),/401|expired or invalid/i);
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ownerId);
    process.env.MCP_ENABLED = "0";
    const disabled = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(disabled.status, 404);
    process.env.MCP_ENABLED = "1";
    const revoked = await app.inject({ method: "DELETE", url: `/api/mcp-tokens/${issued.id}`, headers });
    assert.equal(revoked.statusCode, 204);
    const denied = await fetch(new URL("/api/mcp", address), { method: "POST",
      headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    assert.equal(denied.status, 401);
    await assert.rejects(()=>client.listTools(),/401|expired or invalid/i);
  } finally {
    await client.close();
  }
});
