import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = mkdtempSync(
  path.join(os.tmpdir(), "rackpad-integrations-tests-"),
);
process.env.DATABASE_PATH = path.join(tempDir, "rackpad-integrations-test.db");
process.env.NODE_ENV = "test";
process.env.OIDC_ENABLED = "0";
process.env.RACKPAD_SECRET_KEY = "rackpad-integrations-test-secret";

const { createApp } = await import("../app.js");
const { db } = await import("../db.js");
const { setBootstrapState } = await import("../lib/auth.js");
const { loadIntegrationConnectionSecrets, normalizeIntegrationBaseUrl } =
  await import("../lib/integrations/connections.js");
const { setIntegrationClientOverrideForTests } = await import(
  "../lib/integrations/inventory.js"
);
const { buildIntegrationUrl, setIntegrationHttpTransportForTests } = await import("../lib/integrations/http.js");
const { buildIntegrationNetworkPreview, applyIntegrationNetworkPreview } =
  await import("../lib/integrations/network-sync.js");
const { syncIntegrationConnectionStatuses } = await import(
  "../lib/integrations/status-sync.js"
);
const { withIntegrationSyncLock } = await import(
  "../lib/integrations/auto-sync.js"
);
const {
  consumeIntegrationPreviewToken,
  INTEGRATION_PREVIEW_TOKEN_TTL_MS,
  issueIntegrationPreviewToken,
  resetIntegrationPreviewTokensForTests,
} = await import("../lib/integrations/preview-tokens.js");

type AppInstance = Awaited<ReturnType<typeof createApp>>;

interface ConnectionPublic {
  id: string;
  labId: string;
  provider: string;
  name: string;
  baseUrl: string;
  authKind: string;
  authId: string | null;
  hasSecret: boolean;
  siteRef: string | null;
  verifyTls: boolean;
  enabled: boolean;
  syncVlans: boolean;
  syncSubnets: boolean;
  syncDhcp: boolean;
  lastStatus: string;
}

let app: AppInstance;

beforeEach(async () => {
  resetDatabase();
  app = await createApp();
});

afterEach(async () => {
  await app.close();
});

after(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("integration providers are listed with their auth kinds", async () => {
  const token = await bootstrapAdmin();
  const response = await app.inject({
    method: "GET",
    url: "/api/integrations/providers",
    headers: authHeaders(token),
  });
  assert.equal(response.statusCode, 200);
  const providers = json(response) as Array<{
    id: string;
    authKinds: string[];
  }>;
  assert.deepEqual(
    providers.map((entry) => entry.id),
    ["proxmox", "unifi", "omada", "gwn", "opnsense", "dockhand", "uptime-kuma", "glances", "patchmon", "nut", "redfish", "home-assistant"],
  );
  assert.deepEqual(
    providers.find((entry) => entry.id === "unifi")?.authKinds,
    ["api-key", "username-password"],
  );
});

test("GWN inventory is scoped, signed and reviewable, with replaceable Wi-Fi observations", async t => {
  const { createHash } = await import("node:crypto");
  const { setNetworkHostLookupForTests, setPinnedRequestTransportForTests } = await import("../lib/net-guard.js");
  const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
  const { omitGwnCredentials } = await import("../lib/integrations/gwn-model.js");
  const { pruneAvailability } = await import("../lib/availability.js");
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const headers = authHeaders(token);
  const access = "synthetic-access";
  const secret = "synthetic-app-secret";
  const baseUrl = "https://gwn.example.test";
  const input = { labId, name: "Office", provider: "gwn", baseUrl, authId: "100",
    authSecret: secret, scopeRefs: ["12"], syncWifi: true, syncAccessPoints: true, syncVlans: true };
  const post = (url: string, payload: Record<string,unknown> = {}) =>
    app.inject({ method: "POST", url: "/api/integrations/" + url, headers, payload });
  for (const bad of [{ baseUrl: "http://gwn.example.test" }, { baseUrl: baseUrl + "/path" }, { verifyTls: false }]) {
    assert.equal((await post("connections", { ...input, ...bad })).statusCode, 400);
  }
  const connection = await createConnection(token, input);
  const endpoint = "connections/" + connection.id;
  const route = "/api/integrations/gwn/wireless?labId=" + labId;
  const current = async () => (await app.inject({ method: "GET", url: route, headers })).json().snapshots;
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const apMac = "02:11:22:33:44:55";
  let mode = "ok";
  let calls = 0;
  t.after(() => { setNetworkHostLookupForTests(null); setPinnedRequestTransportForTests(null); });
  setNetworkHostLookupForTests(async () => [{ address: "10.20.0.4", family: 4 }]);
  setPinnedRequestTransportForTests(async (url, resolved, options) => {
    calls++;
    assert.equal(url.origin, baseUrl);
    assert.equal(resolved.address, "10.20.0.4");
    assert.equal(options.rejectUnauthorized, true);
    const ok = (data: unknown) => ({ statusCode: 200, bodyText: JSON.stringify(data) });
    if (url.pathname === "/oauth/token") {
      assert.equal(options.method, "GET");
      assert.equal(url.searchParams.get("client_secret"), secret);
      if (mode === "redirect") return { statusCode: 307, location: baseUrl + "/elsewhere" };
      if (mode === "fail") throw new Error(url.toString());
      return ok({ access_token: access });
    }
    assert.equal(options.headers.Authorization, "Bearer " + access);
    assert.equal(options.method, "POST");
    assert.ok(!url.search.includes(secret) && !url.search.includes(access));
    const ts = url.searchParams.get("timestamp");
    assert.equal(url.searchParams.get("signature"),
      hash(`&appID=100&secretKey=${secret}&timestamp=${ts}&${hash(options.body!)}&`));
    const body = JSON.parse(options.body!);
    if (url.pathname === "/oapi/v1.0.0/network/list") {
      return ok({ retCode: 0, data: { result: [{ id: body.pageNum === 1 ? 12 : 11, networkName: "Network " + body.pageNum }],
        total: 2, pageNum: body.pageNum, pages: 2 } });
    }
    assert.equal(Number(body.networkId), 12);
    const result = (rows: unknown[]) => ok({ retCode: 0,
      data: { result: rows, total: rows.length, currentPage: 1, totalPage: 1 } });
    if (url.pathname === "/oapi/v1.0.0/ap/list")
      return result([{ networkId: 12, mac: apMac, ip: "10.10.1.2", name: "Office AP", versionFirmware: "1.2",
        apType: "GWN7672", status: 1, channel: 6, channel5g: 36 }]);
    if (mode === "large" && url.pathname === "/oapi/v1.0.0/ssid/list") {
      const rows = Array.from({ length: body.pageNum === 3 ? 1 : 100 }, (_, i) => ({
        id: body.pageNum * 100 + i, ssidName: "SSID " + body.pageNum + "-" + i, vlanId: "2891",
      }));
      return ok({ retCode: 0, data: { result: rows, total: 201, pageNum: body.pageNum, pages: 3 } });
    }
    if (url.pathname === "/oapi/v1.0.0/ssid/list")
      return result([{ id: 80, ssidName: "Office SSID", vlanId: "2891", securityMode: 3 }]);
    assert.equal(url.pathname, "/oapi/v1.0.0/client/list");
    assert.equal(body.untilNow, 0);
    if (mode === "stale") db.prepare("UPDATE integrationConnections SET scopeRefs='[]' WHERE id=?").run(connection.id);
    if (mode === "empty") return result([]);
    return result([{ networkId: mode === "wrong" ? 11 : 12, clientId: "020000000011", apId: apMac, ssidId: 80,
      ipv4: "10.10.1.9", ipv6: "2001:db8::1", name: "Client", channelClass: 5, channel: 36, vlanId: "2891" }]);
  });
  const changedId = await post("discover-scopes", { connectionId: connection.id, authId: "101" });
  assert.equal(changedId.statusCode, 400);
  assert.equal(calls, 0);
  const scopes = db.prepare("UPDATE integrationConnections SET scopeRefs=? WHERE id=?");
  scopes.run('["99"]', connection.id);
  assert.equal((await post(endpoint + "/inventory")).statusCode, 502);
  const recovered = await post("discover-scopes", { connectionId: connection.id });
  assert.equal(recovered.statusCode, 200, recovered.body);
  assert.equal(recovered.json().scopes[0].id, "12");
  assert.equal((await post(endpoint + "/test")).statusCode, 502);
  scopes.run('["12"]', connection.id);
  const checked = await post(endpoint + "/test");
  assert.equal(checked.statusCode, 200, checked.body);
  assert.equal(checked.json().result.version, "1.2");
  assert.equal(checked.json().result.summary.controller, "gwn.example.test");
  assert.deepEqual(await current(), []);
  const preview = await post(endpoint + "/inventory");
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().wifi.ssids[0].vlanNumber, 2891);
  assert.equal(preview.json().importableDevices[0].macAddress, apMac);
  assert.equal(preview.json().preview.summary.vlanCreates, 1);
  assert.ok(!preview.body.includes(secret) && !preview.body.includes(access));
  assert.equal(db.prepare("SELECT 1 FROM devices WHERE macAddress=?").get(apMac), undefined);
  const [snapshot] = await current();
  assert.equal(snapshot.radios[0].channel5g, 36);
  assert.equal(snapshot.clients[0].ssid, "Office SSID");
  assert.equal(snapshot.clients[0].mac, "02:00:00:00:00:11");
  assert.equal(snapshot.clients[0].band, "5 GHz");
  assert.ok(validateRackpadSqliteDatabase(db, "GWN"));
  db.exec("SAVEPOINT damaged; DROP TRIGGER gwn_source_change;");
  assert.throws(() => validateRackpadSqliteDatabase(db, "GWN"), /invalid wireless observations/);
  db.exec("ROLLBACK TO damaged; RELEASE damaged;");
  db.prepare("INSERT INTO labs(id,name) VALUES ('different','Different')").run();
  const other = await createUserAndLogin(token, { username: "other-reader", displayName: "Reader",
    password: "synthetic-reader-password", role: "viewer", labAccess: [{ labId: "different", role: "viewer" }] });
  assert.equal((await app.inject({ method: "GET", url: route, headers: authHeaders(other) })).statusCode, 403);
  for (mode of ["wrong", "redirect", "fail"]) {
    calls = 0;
    const failed = await post(endpoint + "/inventory");
    assert.equal(failed.statusCode, 502);
    assert.ok(!failed.body.includes(secret) && !failed.body.includes(access));
    if (mode === "redirect") assert.equal(calls, 1);
    assert.deepEqual(await current(), [snapshot]);
  }
  const schedule = await post("schedules", { connectionId: connection.id, name: "Daily", cron: "0 2 * * *", labIds: [labId] });
  assert.equal(schedule.statusCode, 201, schedule.body);
  const run = () => post("schedules/" + schedule.json().id + "/run");
  mode = "large";
  const tooMany = await post(endpoint + "/inventory");
  assert.equal(tooMany.statusCode, 502);
  assert.match(tooMany.json().error, /200 SSIDs/);
  const skipped = await run();
  assert.equal(skipped.json().result.status, "error");
  assert.match(skipped.json().result.message, /200 SSIDs/);
  assert.deepEqual(await current(), [snapshot]);
  assert.equal(db.prepare("SELECT 1 FROM devices WHERE macAddress=?").get(apMac), undefined);
  mode = "empty";
  for (let i = 0; i < 2; i++) {
    const sync = await run();
    assert.equal(sync.json().result.status, "ok", sync.body);
  }
  assert.equal(db.prepare("SELECT count(*) FROM devices WHERE macAddress=?").pluck().get(apMac), 1);
  const rename = db.prepare("UPDATE vlans SET name='Operator name' WHERE labId=? AND vlanId=2891").run(labId);
  assert.equal(rename.changes, 1);
  const recheck = await post(endpoint + "/inventory", { mode: "skip" });
  assert.equal(recheck.statusCode, 200, recheck.body);
  assert.equal(recheck.json().preview.summary.vlanUpdates, 0);
  assert.equal((await current()).length, 1);
  assert.deepEqual((await current())[0].clients, []);
  const backup = await app.inject({ method: "GET", url: "/api/admin/export", headers });
  assert.equal(backup.statusCode, 200);
  assert.equal(backup.json().data.integrationConnections[0].authSecretEnc, null);
  assert.ok(!backup.body.includes(access) && !backup.body.includes(secret));
  mode = "fail";
  const failure = await run();
  assert.equal(failure.json().result.status, "error");
  assert.ok(!failure.body.includes(secret));
  pruneAvailability(labId, Date.now() + 91 * 86400000);
  assert.deepEqual(await current(), []);
  mode = "stale";
  assert.equal((await run()).json().result.status, "drift");
  assert.deepEqual(await current(), []);
  omitGwnCredentials(db);
  assert.equal(db.prepare("SELECT authSecretEnc FROM integrationConnections WHERE id=?").pluck().get(connection.id), null);
});

test("integration preview tokens are scoped, expiring, and single-use", () => {
  resetIntegrationPreviewTokensForTests();
  const scope = {
    actorId: "user-1",
    connectionId: "connection-1",
    labId: "lab-1",
    connectionRevision: "revision-1",
  };
  const issued = issueIntegrationPreviewToken(
    "network-preview",
    scope,
    { value: 42 },
    1_000,
  );
  assert.throws(
    () =>
      consumeIntegrationPreviewToken(
        issued.token,
        "network-preview",
        { ...scope, labId: "lab-2" },
        2_000,
      ),
    /does not match/,
  );
  assert.deepEqual(
    consumeIntegrationPreviewToken(
      issued.token,
      "network-preview",
      scope,
      2_000,
    ),
    { value: 42 },
  );
  assert.throws(
    () =>
      consumeIntegrationPreviewToken(
        issued.token,
        "network-preview",
        scope,
        2_000,
      ),
    /expired or was already applied/,
  );

  const expiring = issueIntegrationPreviewToken(
    "device-snapshot",
    scope,
    { value: 43 },
    5_000,
  );
  assert.throws(
    () =>
      consumeIntegrationPreviewToken(
        expiring.token,
        "device-snapshot",
        scope,
        5_000 + INTEGRATION_PREVIEW_TOKEN_TTL_MS,
      ),
    /expired or was already applied/,
  );
  resetIntegrationPreviewTokensForTests();
});

test("integration connections round-trip without exposing secrets", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);

  const created = await createConnection(token, {
    labId,
    provider: "proxmox",
    name: "PVE cluster",
    baseUrl: "https://pve.lab.internal:8006/",
    authKind: "api-token",
    authId: "rackpad@pam!inventory",
    authSecret: "super-secret-token-uuid",
  });
  assert.equal(created.baseUrl, "https://pve.lab.internal:8006");
  assert.equal(created.hasSecret, true);
  assert.equal(created.lastStatus, "unknown");
  assert.ok(!("authSecret" in created));
  assert.ok(!("authSecretEnc" in created));

  const listed = await listConnections(token, labId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].authId, "rackpad@pam!inventory");

  const secrets = loadIntegrationConnectionSecrets(created.id, labId);
  assert.equal(secrets.authSecret, "super-secret-token-uuid");

  const storedRow = db
    .prepare("SELECT authSecretEnc FROM integrationConnections WHERE id = ?")
    .get(created.id) as { authSecretEnc: string };
  assert.ok(storedRow.authSecretEnc.startsWith("enc:v1:"));
  assert.ok(!storedRow.authSecretEnc.includes("super-secret-token-uuid"));
});

test("integration connection updates keep the stored secret unless replaced or cleared", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const created = await createConnection(token, {
    labId,
    provider: "opnsense",
    name: "Edge firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "api-key-value",
    authSecret: "api-secret-value",
  });

  const renamed = await patchConnection(token, created.id, {
    name: "Edge firewall (primary)",
  });
  assert.equal(renamed.name, "Edge firewall (primary)");
  assert.equal(renamed.verifyTls, true);
  assert.equal(renamed.hasSecret, true);
  assert.equal(
    loadIntegrationConnectionSecrets(created.id).authSecret,
    "api-secret-value",
  );

  const replaced = await patchConnection(token, created.id, {
    authSecret: "rotated-secret",
  });
  assert.equal(replaced.hasSecret, true);
  assert.equal(
    loadIntegrationConnectionSecrets(created.id).authSecret,
    "rotated-secret",
  );

  const cleared = await patchConnection(token, created.id, {
    clearSecret: true,
  });
  assert.equal(cleared.hasSecret, false);
  assert.equal(loadIntegrationConnectionSecrets(created.id).authSecret, null);
});

test("integration connections validate provider, auth kind, and URL shape", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);

  const badProvider = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(token),
    payload: {
      labId,
      provider: "vmware",
      name: "Bad provider",
      baseUrl: "https://example.lab",
      authSecret: "secret",
    },
  });
  assert.equal(badProvider.statusCode, 400);

  const badAuthKind = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(token),
    payload: {
      labId,
      provider: "proxmox",
      name: "Bad auth kind",
      baseUrl: "https://pve.lab.internal:8006",
      authKind: "client-credentials",
      authId: "rackpad@pam!inventory",
      authSecret: "secret",
    },
  });
  assert.equal(badAuthKind.statusCode, 400);

  const badUrl = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(token),
    payload: {
      labId,
      provider: "unifi",
      name: "Bad URL",
      baseUrl: "ftp://unifi.lab.internal",
      authSecret: "secret",
    },
  });
  assert.equal(badUrl.statusCode, 400);

  const missingAuthId = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(token),
    payload: {
      labId,
      provider: "omada",
      name: "Missing client id",
      baseUrl: "https://omada.lab.internal:8043",
      authSecret: "client-secret",
    },
  });
  assert.equal(missingAuthId.statusCode, 400);

  const unifiApiKey = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(token),
    payload: {
      labId,
      provider: "unifi",
      name: "UniFi console",
      baseUrl: "https://unifi.lab.internal",
      authKind: "api-key",
      authSecret: "unifi-api-key",
    },
  });
  assert.equal(unifiApiKey.statusCode, 201, unifiApiKey.body);
});

test("integration connection writes require lab write access", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const viewerToken = await createUserAndLogin(adminToken, {
    username: "integration-viewer",
    displayName: "Integration Viewer",
    password: "integration-viewer-1",
    role: "viewer",
  });

  const forbidden = await app.inject({
    method: "POST",
    url: "/api/integrations/connections",
    headers: authHeaders(viewerToken),
    payload: {
      labId,
      provider: "omada",
      name: "Viewer attempt",
      baseUrl: "https://omada.lab.internal:8043",
      authId: "client-id",
      authSecret: "client-secret",
    },
  });
  assert.equal(forbidden.statusCode, 403);

  const created = await createConnection(adminToken, {
    labId,
    provider: "omada",
    name: "Omada controller",
    baseUrl: "https://omada.lab.internal:8043",
    authKind: "client-credentials",
    authId: "client-id",
    authSecret: "client-secret",
  });

  const viewerList = await listConnections(viewerToken, labId);
  assert.equal(viewerList.length, 1);

  const viewerPatch = await app.inject({
    method: "PATCH",
    url: `/api/integrations/connections/${created.id}`,
    headers: authHeaders(viewerToken),
    payload: { name: "Viewer rename" },
  });
  assert.equal(viewerPatch.statusCode, 403);

  const viewerDelete = await app.inject({
    method: "DELETE",
    url: `/api/integrations/connections/${created.id}`,
    headers: authHeaders(viewerToken),
  });
  assert.equal(viewerDelete.statusCode, 403);

  const adminDelete = await app.inject({
    method: "DELETE",
    url: `/api/integrations/connections/${created.id}`,
    headers: authHeaders(adminToken),
  });
  assert.equal(adminDelete.statusCode, 204);
});

test("integration routes do not expose or mutate another lab", async () => {
  const adminToken = await bootstrapAdmin();
  const protectedLabId = await firstLabId(adminToken);
  const secondLabResponse = await app.inject({
    method: "POST",
    url: "/api/labs",
    headers: authHeaders(adminToken),
    payload: { id: "lab_integration_allowed", name: "Allowed lab" },
  });
  assert.equal(secondLabResponse.statusCode, 201, secondLabResponse.body);
  const limitedToken = await createUserAndLogin(adminToken, {
    username: "integration-limited",
    displayName: "Integration Limited",
    password: "integration-limited-1",
    role: "editor",
    labAccess: [{ labId: "lab_integration_allowed", role: "editor" }],
  });
  const created = await createConnection(adminToken, {
    labId: protectedLabId,
    provider: "opnsense",
    name: "Protected firewall",
    baseUrl: "https://protected-fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const scheduleResponse = await app.inject({
    method: "POST",
    url: "/api/integrations/schedules",
    headers: authHeaders(adminToken),
    payload: {
      connectionId: created.id,
      name: "Protected schedule",
      cron: "0 2 * * *",
      labIds: [protectedLabId],
    },
  });
  assert.equal(scheduleResponse.statusCode, 201, scheduleResponse.body);
  const scheduleId = (json(scheduleResponse) as { id: string }).id;

  const globalList = await app.inject({
    method: "GET",
    url: "/api/integrations/connections",
    headers: authHeaders(limitedToken),
  });
  assert.equal(globalList.statusCode, 200);
  assert.deepEqual(json(globalList), []);

  const attempts: Array<{
    method: "GET" | "POST" | "PATCH" | "DELETE";
    url: string;
    payload?: Record<string, unknown>;
  }> = [
    {
      method: "GET",
      url: `/api/integrations/connections?labId=${protectedLabId}`,
    },
    {
      method: "POST",
      url: "/api/integrations/connections",
      payload: {
        labId: protectedLabId,
        provider: "opnsense",
        name: "Cross-lab create",
        baseUrl: "https://other-fw.lab.internal",
        authKind: "key-secret",
        authId: "key",
        authSecret: "secret",
      },
    },
    {
      method: "PATCH",
      url: `/api/integrations/connections/${created.id}`,
      payload: { name: "Cross-lab rename" },
    },
    {
      method: "DELETE",
      url: `/api/integrations/connections/${created.id}`,
    },
    {
      method: "POST",
      url: `/api/integrations/connections/${created.id}/test`,
    },
    {
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      payload: {},
    },
    {
      method: "POST",
      url: "/api/integrations/discover-scopes",
      payload: { connectionId: created.id },
    },
    {
      method: "POST",
      url: `/api/integrations/connections/${created.id}/apply`,
      payload: { previewToken: "cross-lab-token" },
    },
    {
      method: "POST",
      url: `/api/integrations/connections/${created.id}/apply-devices`,
      payload: {
        snapshotToken: "cross-lab-token",
        selectedProviderRecordIds: ["device:cross-lab"],
      },
    },
    {
      method: "GET",
      url: `/api/integrations/schedules?connectionId=${created.id}`,
    },
    {
      method: "POST",
      url: "/api/integrations/schedules",
      payload: {
        connectionId: created.id,
        name: "Cross-lab schedule",
        cron: "0 3 * * *",
      },
    },
    {
      method: "PATCH",
      url: `/api/integrations/schedules/${scheduleId}`,
      payload: { name: "Cross-lab schedule rename" },
    },
    {
      method: "DELETE",
      url: `/api/integrations/schedules/${scheduleId}`,
    },
    {
      method: "POST",
      url: `/api/integrations/schedules/${scheduleId}/run`,
    },
  ];
  for (const attempt of attempts) {
    const response = await app.inject({
      method: attempt.method,
      url: attempt.url,
      headers: authHeaders(limitedToken),
      payload: attempt.payload,
    });
    assert.equal(
      response.statusCode,
      403,
      `${attempt.method} ${attempt.url}: ${response.body}`,
    );
  }

  const schedules = await app.inject({
    method: "GET",
    url: "/api/integrations/schedules",
    headers: authHeaders(limitedToken),
  });
  assert.equal(schedules.statusCode, 200);
  assert.deepEqual(json(schedules), []);
});

test("storing integration credentials requires RACKPAD_SECRET_KEY", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const savedKey = process.env.RACKPAD_SECRET_KEY;
  delete process.env.RACKPAD_SECRET_KEY;

  try {
    const blocked = await app.inject({
      method: "POST",
      url: "/api/integrations/connections",
      headers: authHeaders(token),
      payload: {
        labId,
        provider: "unifi",
        name: "No secret key",
        baseUrl: "https://unifi.lab.internal",
        authKind: "api-key",
        authSecret: "unifi-api-key",
      },
    });
    assert.equal(blocked.statusCode, 503);
  } finally {
    process.env.RACKPAD_SECRET_KEY = savedKey;
  }
});

test("integration test endpoint records success and failure status", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const created = await createConnection(token, {
    labId,
    provider: "proxmox",
    name: "PVE test target",
    baseUrl: "https://pve.lab.internal:8006",
    authKind: "api-token",
    authId: "rackpad@pam!inventory",
    authSecret: "token-secret",
  });

  setIntegrationClientOverrideForTests("proxmox", {
    provider: "proxmox",
    test: async () => ({
      product: "Proxmox VE",
      version: "8.4.1",
      summary: { nodes: 2 },
    }),
    fetchInventory: async () => {
      throw new Error("not used");
    },
  });
  try {
    const okResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/test`,
      headers: authHeaders(token),
    });
    assert.equal(okResponse.statusCode, 200, okResponse.body);
    const okBody = json(okResponse) as {
      connection: ConnectionPublic & {
        lastSummary: Record<string, unknown> | null;
        lastError: string | null;
      };
      result: { product: string; version: string };
    };
    assert.equal(okBody.result.product, "Proxmox VE");
    assert.equal(okBody.connection.lastStatus, "ok");
    assert.equal(okBody.connection.lastError, null);
    assert.equal(okBody.connection.lastSummary?.version, "8.4.1");
    assert.equal(okBody.connection.lastSummary?.nodes, 2);

    setIntegrationClientOverrideForTests("proxmox", {
      provider: "proxmox",
      test: async () => {
        throw new Error("Could not reach Proxmox VE: connection refused.");
      },
      fetchInventory: async () => {
        throw new Error("not used");
      },
    });
    const failResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/test`,
      headers: authHeaders(token),
    });
    assert.equal(failResponse.statusCode, 502);
    const failBody = json(failResponse) as {
      error: string;
      connection: { lastStatus: string; lastError: string | null };
    };
    assert.match(failBody.error, /connection refused/);
    assert.equal(failBody.connection.lastStatus, "error");
    assert.match(failBody.connection.lastError ?? "", /connection refused/);
  } finally {
    setIntegrationClientOverrideForTests("proxmox", null);
  }
});

test("integration inventory builds a preview, honors sync toggles, and apply writes IPAM", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const created = await createConnection(token, {
    labId,
    provider: "opnsense",
    name: "Edge firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });

  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => ({ product: "OPNsense", version: "25.7", summary: {} }),
    fetchInventory: async () => ({
      collection: {
        vlans: [
          { vlanNumber: 10, name: "Servers" },
          { vlanNumber: 20, name: "IoT" },
        ],
        subnets: [
          { cidr: "10.0.10.0/24", name: "Servers", vlanNumber: 10 },
          { cidr: "10.0.20.0/24", name: "IoT", vlanNumber: 20 },
        ],
        dhcpScopes: [
          {
            name: "Servers pool",
            startIp: "10.0.10.100",
            endIp: "10.0.10.199",
            subnetCidr: "10.0.10.0/24",
          },
        ],
      },
      devices: [
        {
          name: "igc0",
          kind: "interface" as const,
          model: null,
          macAddress: "00:11:22:33:44:55",
          ipAddress: "10.0.10.1",
          status: "up",
          detail: "LAN",
        },
      ],
      warnings: ["ISC DHCP ranges are not exposed by the OPNsense API."],
    }),
  });
  try {
    const mirrorResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(token),
      payload: { mode: "mirror" },
    });
    assert.equal(mirrorResponse.statusCode, 400);
    assert.match(mirrorResponse.body, /Mirror mode is disabled/);

    const pullResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(token),
      payload: {},
    });
    assert.equal(pullResponse.statusCode, 200, pullResponse.body);
    const pullBody = json(pullResponse) as {
      networkPreviewToken: string;
      preview: {
        labId: string;
        deviceId: string;
        policy: string;
        summary: { vlanCreates: number; subnetCreates: number };
        dhcp: { scopes: unknown[] };
      };
      devices: Array<{ name: string }>;
      warnings: string[];
    };
    assert.equal(pullBody.preview.policy, "merge");
    assert.equal(pullBody.preview.summary.vlanCreates, 2);
    assert.equal(pullBody.preview.summary.subnetCreates, 2);
    assert.equal(pullBody.preview.dhcp.scopes.length, 1);
    assert.equal(pullBody.devices[0]?.name, "igc0");
    assert.match(pullBody.warnings[0] ?? "", /ISC DHCP/);

    const applyResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/apply`,
      headers: authHeaders(token),
      payload: { previewToken: pullBody.networkPreviewToken },
    });
    assert.equal(applyResponse.statusCode, 200, applyResponse.body);
    const applyBody = json(applyResponse) as {
      createdVlanIds: string[];
      createdSubnetIds: string[];
    };
    assert.equal(applyBody.createdVlanIds.length, 2);
    assert.equal(applyBody.createdSubnetIds.length, 2);

    const vlanRows = db
      .prepare("SELECT vlanId, name FROM vlans WHERE labId = ? ORDER BY vlanId")
      .all(labId) as Array<{ vlanId: number; name: string }>;
    assert.deepEqual(
      vlanRows.map((row) => [row.vlanId, row.name]),
      [
        [10, "Servers"],
        [20, "IoT"],
      ],
    );
    const subnetRows = db
      .prepare("SELECT cidr FROM subnets WHERE labId = ? ORDER BY cidr")
      .all(labId) as Array<{ cidr: string }>;
    assert.deepEqual(
      subnetRows.map((row) => row.cidr),
      ["10.0.10.0/24", "10.0.20.0/24"],
    );
    assert.equal(
      (
        db.prepare("SELECT COUNT(*) AS count FROM dhcpScopes").get() as {
          count: number;
        }
      ).count,
      0,
    );
    const auditRow = db
      .prepare(
        "SELECT entityType, action FROM auditLog WHERE action = 'integration.sync.apply'",
      )
      .get() as { entityType: string } | undefined;
    assert.equal(auditRow?.entityType, "IntegrationSync");

    db.prepare(
      "INSERT INTO vlans (id, labId, vlanId, name) VALUES ('manual-vlan', ?, 999, 'Manual')",
    ).run(labId);
    const skipResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(token),
      payload: { mode: "skip" },
    });
    assert.equal(skipResponse.statusCode, 200, skipResponse.body);
    const skipBody = json(skipResponse) as {
      mode: string;
      preview: {
        vlans: Array<{ action: string }>;
        subnets: Array<{ action: string }>;
        summary: { vlanDeletes: number; subnetDeletes: number };
        warnings: string[];
      };
    };
    assert.equal(skipBody.mode, "skip");
    assert.equal(skipBody.preview.summary.vlanDeletes, 0);
    assert.equal(skipBody.preview.summary.subnetDeletes, 0);
    assert.equal(
      [...skipBody.preview.vlans, ...skipBody.preview.subnets].some(
        (entry) => entry.action === "delete",
      ),
      false,
    );
    assert.match(skipBody.preview.warnings.join(" "), /no deletions were proposed/);

    const disabledVlans = await patchConnection(token, created.id, {
      syncVlans: false,
    });
    assert.equal(disabledVlans.syncVlans, false);
    const filteredResponse = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(token),
      payload: {},
    });
    assert.equal(filteredResponse.statusCode, 200);
    const filteredBody = json(filteredResponse) as {
      preview: {
        vlans: unknown[];
        summary: { vlanCreates: number };
        warnings: string[];
      };
    };
    assert.equal(filteredBody.preview.vlans.length, 0);
    assert.equal(filteredBody.preview.summary.vlanCreates, 0);
    assert.match(
      filteredBody.preview.warnings.join(" "),
      /skipped 2 VLAN\(s\)/,
    );
  } finally {
    setIntegrationClientOverrideForTests("opnsense", null);
  }
});

test("link-only network previews count as changes and roll back atomically", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const created = await createConnection(token, {
    labId,
    provider: "opnsense",
    name: "Atomic firewall",
    baseUrl: "https://atomic-fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const connection = loadIntegrationConnectionSecrets(created.id);
  db.prepare(
    "INSERT INTO vlans (id, labId, vlanId, name) VALUES ('v_link', ?, 10, 'Servers')",
  ).run(labId);
  db.prepare(
    "INSERT INTO subnets (id, labId, cidr, name, vlanId) VALUES ('s_link', ?, '10.0.10.0/24', 'Servers', NULL)",
  ).run(labId);

  const linkPreview = buildIntegrationNetworkPreview({
    connection,
    policy: "merge",
    collection: {
      vlans: [{ vlanNumber: 10, name: "Servers" }],
      subnets: [
        { cidr: "10.0.10.0/24", name: "Servers", vlanNumber: 10 },
      ],
      dhcpScopes: [],
    },
  });
  assert.equal(linkPreview.summary.subnetUpdates, 1);
  assert.equal(linkPreview.subnets[0]?.linkOnly, true);
  const linkResult = applyIntegrationNetworkPreview({
    preview: linkPreview,
    allowDeletes: false,
    actor: "admin",
  });
  assert.deepEqual(linkResult.updatedSubnetIds, ["s_link"]);
  assert.equal(
    (
      db.prepare("SELECT vlanId FROM subnets WHERE id = 's_link'").get() as {
        vlanId: string | null;
      }
    ).vlanId,
    "v_link",
  );

  db.prepare("UPDATE subnets SET vlanId = NULL WHERE id = 's_link'").run();
  const rollbackPreview = buildIntegrationNetworkPreview({
    connection,
    policy: "merge",
    collection: {
      vlans: [
        { vlanNumber: 10, name: "Servers" },
        { vlanNumber: 99, name: "Must roll back" },
      ],
      subnets: [
        { cidr: "10.0.10.0/24", name: "Servers", vlanNumber: 10 },
      ],
      dhcpScopes: [],
    },
  });
  db.exec(`
    CREATE TRIGGER integration_test_block_link
    BEFORE UPDATE OF vlanId ON subnets
    WHEN OLD.id = 's_link'
    BEGIN
      SELECT RAISE(ABORT, 'blocked link for rollback test');
    END;
  `);
  try {
    assert.throws(
      () =>
        applyIntegrationNetworkPreview({
          preview: rollbackPreview,
          allowDeletes: false,
          actor: "admin",
        }),
      /blocked link for rollback test/,
    );
  } finally {
    db.exec("DROP TRIGGER IF EXISTS integration_test_block_link");
  }
  assert.equal(
    db
      .prepare("SELECT id FROM vlans WHERE labId = ? AND vlanId = 99")
      .get(labId),
    undefined,
  );
  assert.equal(
    (
      db.prepare("SELECT vlanId FROM subnets WHERE id = 's_link'").get() as {
        vlanId: string | null;
      }
    ).vlanId,
    null,
  );
});

test("integration apply requires admin and a matching preview", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const editorToken = await createUserAndLogin(adminToken, {
    username: "integration-editor",
    displayName: "Integration Editor",
    password: "integration-editor-1",
    role: "editor",
  });
  const created = await createConnection(adminToken, {
    labId,
    provider: "unifi",
    name: "UniFi console",
    baseUrl: "https://unifi.lab.internal",
    authKind: "api-key",
    authSecret: "api-key",
  });

  const other = await createConnection(adminToken, {
    labId,
    provider: "unifi",
    name: "Other UniFi console",
    baseUrl: "https://unifi-other.lab.internal",
    authKind: "api-key",
    authSecret: "api-key",
  });

  setIntegrationClientOverrideForTests("unifi", {
    provider: "unifi",
    test: async () => ({ product: "UniFi", version: null, summary: {} }),
    fetchInventory: async () => ({
      collection: {
        vlans: [{ vlanNumber: 30, name: "Cameras" }],
        subnets: [],
        dhcpScopes: [],
      },
      devices: [],
      warnings: [],
    }),
  });

  const inventory = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/inventory`,
    headers: authHeaders(adminToken),
    payload: {},
  });
  assert.equal(inventory.statusCode, 200, inventory.body);
  const previewToken = (
    json(inventory) as { networkPreviewToken: string }
  ).networkPreviewToken;

  const editorApply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/apply`,
    headers: authHeaders(editorToken),
    payload: { previewToken },
  });
  assert.equal(editorApply.statusCode, 403);

  const mismatched = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${other.id}/apply`,
    headers: authHeaders(adminToken),
    payload: { previewToken },
  });
  assert.equal(mismatched.statusCode, 400);

  let releaseLock!: () => void;
  const heldLock = withIntegrationSyncLock(
    created.id,
    () =>
      new Promise<void>((resolve) => {
        releaseLock = resolve;
      }),
  );
  const busyApply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/apply`,
    headers: authHeaders(adminToken),
    payload: { previewToken },
  });
  assert.equal(busyApply.statusCode, 409);
  assert.equal((json(busyApply) as { code: string }).code, "INTEGRATION_SYNC_BUSY");
  releaseLock();
  await heldLock;

  const adminApply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/apply`,
    headers: authHeaders(adminToken),
    payload: { previewToken },
  });
  assert.equal(adminApply.statusCode, 200, adminApply.body);

  const replay = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/apply`,
    headers: authHeaders(adminToken),
    payload: { previewToken },
  });
  assert.equal(replay.statusCode, 409);

  const staleInventory = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/inventory`,
    headers: authHeaders(adminToken),
    payload: {},
  });
  assert.equal(staleInventory.statusCode, 200, staleInventory.body);
  const staleToken = (
    json(staleInventory) as { networkPreviewToken: string }
  ).networkPreviewToken;
  await patchConnection(adminToken, created.id, { syncVlans: false });
  const staleApply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/apply`,
    headers: authHeaders(adminToken),
    payload: { previewToken: staleToken },
  });
  assert.equal(staleApply.statusCode, 400);
  assert.match(staleApply.body, /does not match/);

  await patchConnection(adminToken, created.id, { syncVlans: true });
  const disabledInventory = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/inventory`,
    headers: authHeaders(adminToken),
    payload: {},
  });
  assert.equal(disabledInventory.statusCode, 200, disabledInventory.body);
  const disabledToken = (
    json(disabledInventory) as { networkPreviewToken: string }
  ).networkPreviewToken;
  await patchConnection(adminToken, created.id, { enabled: false });
  const disabledApply = await app.inject({
    method: "POST",
    url: `/api/integrations/connections/${created.id}/apply`,
    headers: authHeaders(adminToken),
    payload: { previewToken: disabledToken },
  });
  assert.equal(disabledApply.statusCode, 409);
  assert.match(disabledApply.body, /connection is disabled/i);

  setIntegrationClientOverrideForTests("unifi", null);
});

test("integration endpoints handle missing clients and disabled connections", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const created = await createConnection(token, {
    labId,
    provider: "omada",
    name: "Omada controller",
    baseUrl: "https://omada.lab.internal:8043",
    authKind: "client-credentials",
    authId: "client-id",
    authSecret: "client-secret",
  });

  setIntegrationClientOverrideForTests("omada", "none");
  try {
    const noClient = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/test`,
      headers: authHeaders(token),
    });
    assert.equal(noClient.statusCode, 501);
  } finally {
    setIntegrationClientOverrideForTests("omada", null);
  }

  await patchConnection(token, created.id, { enabled: false });
  setIntegrationClientOverrideForTests("omada", {
    provider: "omada",
    test: async () => ({ product: "Omada", version: null, summary: {} }),
    fetchInventory: async () => ({
      collection: { vlans: [], subnets: [], dhcpScopes: [] },
      devices: [],
      warnings: [],
    }),
  });
  try {
    const disabled = await app.inject({
      method: "POST",
      url: `/api/integrations/connections/${created.id}/inventory`,
      headers: authHeaders(token),
      payload: {},
    });
    assert.equal(disabled.statusCode, 409);
  } finally {
    setIntegrationClientOverrideForTests("omada", null);
  }
});

test("integration status sync refreshes enabled connections and records failures", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const healthy = await createConnection(token, {
    labId,
    provider: "proxmox",
    name: "PVE status target",
    baseUrl: "https://pve.lab.internal:8006",
    authKind: "api-token",
    authId: "rackpad@pam!inventory",
    authSecret: "token-secret",
  });
  const failing = await createConnection(token, {
    labId,
    provider: "opnsense",
    name: "Unreachable firewall",
    baseUrl: "https://fw.lab.internal",
    authKind: "key-secret",
    authId: "key",
    authSecret: "secret",
  });
  const disabled = await createConnection(token, {
    labId,
    provider: "omada",
    name: "Disabled controller",
    baseUrl: "https://omada.lab.internal:8043",
    authKind: "client-credentials",
    authId: "client-id",
    authSecret: "client-secret",
    enabled: false,
  });

  setIntegrationClientOverrideForTests("proxmox", {
    provider: "proxmox",
    test: async () => ({
      product: "Proxmox VE",
      version: "8.4.1",
      summary: { nodes: 1 },
    }),
    fetchInventory: async () => {
      throw new Error("not used");
    },
  });
  setIntegrationClientOverrideForTests("opnsense", {
    provider: "opnsense",
    test: async () => {
      throw new Error("Could not reach OPNsense: connection refused.");
    },
    fetchInventory: async () => {
      throw new Error("not used");
    },
  });
  setIntegrationClientOverrideForTests("omada", {
    provider: "omada",
    test: async () => {
      throw new Error("disabled connections must be skipped");
    },
    fetchInventory: async () => {
      throw new Error("not used");
    },
  });
  try {
    const result = await syncIntegrationConnectionStatuses(labId);
    assert.equal(result.connections, 2);
    assert.equal(result.ok, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.skipped, 1);
    assert.match(result.errors.join(" "), /connection refused/);

    const rows = await listConnections(token, labId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.equal(byId.get(healthy.id)?.lastStatus, "ok");
    assert.equal(byId.get(failing.id)?.lastStatus, "error");
    assert.equal(byId.get(disabled.id)?.lastStatus, "unknown");
  } finally {
    setIntegrationClientOverrideForTests("proxmox", null);
    setIntegrationClientOverrideForTests("opnsense", null);
    setIntegrationClientOverrideForTests("omada", null);
  }
});

test("discover-scopes tests credentials and lists scopes inline or by connection", async () => {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);

  setIntegrationClientOverrideForTests("proxmox", {
    provider: "proxmox",
    test: async () => ({
      product: "Proxmox VE",
      version: "8.4.1",
      summary: { nodes: 2 },
    }),
    fetchInventory: async () => {
      throw new Error("not used");
    },
    listScopes: async () => [
      { id: "pve1", label: "pve1" },
      { id: "pve2", label: "pve2" },
    ],
  });
  try {
    const inline = await app.inject({
      method: "POST",
      url: "/api/integrations/discover-scopes",
      headers: authHeaders(token),
      payload: {
        labId,
        provider: "proxmox",
        baseUrl: "https://pve.lab.internal:8006",
        authKind: "api-token",
        authId: "rackpad@pam!inventory",
        authSecret: "token-secret",
      },
    });
    assert.equal(inline.statusCode, 200, inline.body);
    const inlineBody = json(inline) as {
      result: { product: string };
      scopeKind: string;
      scopes: Array<{ id: string }>;
    };
    assert.equal(inlineBody.result.product, "Proxmox VE");
    assert.equal(inlineBody.scopeKind, "nodes");
    assert.deepEqual(
      inlineBody.scopes.map((scope) => scope.id),
      ["pve1", "pve2"],
    );

    const created = await createConnection(token, {
      labId,
      provider: "proxmox",
      name: "PVE with scopes",
      baseUrl: "https://pve.lab.internal:8006",
      authKind: "api-token",
      authId: "rackpad@pam!inventory",
      authSecret: "token-secret",
      scopeRefs: ["pve1"],
    });
    assert.deepEqual(
      (created as unknown as { scopeRefs: string[] }).scopeRefs,
      ["pve1"],
    );

    const stored = await app.inject({
      method: "POST",
      url: "/api/integrations/discover-scopes",
      headers: authHeaders(token),
      payload: { connectionId: created.id },
    });
    assert.equal(stored.statusCode, 200, stored.body);
    assert.equal((json(stored) as { scopeKind: string }).scopeKind, "nodes");
  } finally {
    setIntegrationClientOverrideForTests("proxmox", null);
  }
});

test("saved integration credentials stay bound to their endpoint and transport security", async () => {
  const adminToken = await bootstrapAdmin();
  const labId = await firstLabId(adminToken);
  const created = await createConnection(adminToken, {
    labId,
    provider: "proxmox",
    name: "Controller fixture",
    baseUrl: "https://pve.lab.internal:8006/controller",
    authKind: "api-token",
    authId: "rackpad@pam!inventory",
    authSecret: "synthetic-saved-credential",
  });
  const token = await createUserAndLogin(adminToken, {
    username: "integration-editor",
    displayName: "Integration editor",
    password: "synthetic-editor-password",
    role: "editor",
    labAccess: [{ labId, role: "editor" }],
  });
  const discover = (payload: Record<string, unknown>) => app.inject({
    method: "POST",
    url: "/api/integrations/discover-scopes",
    headers: authHeaders(token),
    payload: { connectionId: created.id, ...payload },
  });
  const patch = (payload: Record<string, unknown>) => app.inject({
    method: "PATCH",
    url: `/api/integrations/connections/${created.id}`,
    headers: authHeaders(token),
    payload,
  });
  const testedCredentials: Array<string | null> = [];
  setIntegrationClientOverrideForTests("proxmox", {
    provider: "proxmox",
    test: async (connection) => {
      testedCredentials.push(connection.authSecret);
      return { product: "Fixture", version: null, summary: {} };
    },
    fetchInventory: async () => { throw new Error("not used"); },
  });
  try {
    for (const transport of [
      { baseUrl: "https://different.lab.internal:8006/controller" },
      { baseUrl: "https://pve.lab.internal:8006/another-controller" },
      { verifyTls: false },
    ]) {
      for (const response of [await discover(transport), await patch(transport)]) {
        assert.equal(response.statusCode, 400, response.body);
        assert.equal(json(response).code, "INTEGRATION_CREDENTIAL_REQUIRED");
      }
    }
    assert.equal(testedCredentials.length, 0);
    const [unchanged] = await listConnections(token, labId);
    assert.equal(unchanged.baseUrl, created.baseUrl);
    assert.equal(unchanged.verifyTls, true);

    const canonicalAlias = { baseUrl: "https://PVE.lab.internal:8006/controller/" };
    assert.equal((await discover(canonicalAlias)).statusCode, 200);
    assert.equal((await patch(canonicalAlias)).statusCode, 200);
    assert.deepEqual(testedCredentials, ["synthetic-saved-credential"]);

    const replacement = {
      baseUrl: "https://replacement.lab.internal:8006/controller",
      authSecret: "synthetic-replacement-credential",
    };
    db.prepare("UPDATE integrationConnections SET authSecretEnc = ? WHERE id = ?")
      .run("unreadable-fixture-ciphertext", created.id);
    assert.equal((await discover(replacement)).statusCode, 200);
    assert.deepEqual(testedCredentials, ["synthetic-saved-credential", replacement.authSecret]);
    assert.equal((await listConnections(token, labId))[0].baseUrl, created.baseUrl);
    const saved = await patchConnection(token, created.id, replacement);
    assert.equal(saved.baseUrl, replacement.baseUrl);
    assert.equal(loadIntegrationConnectionSecrets(created.id).authSecret, replacement.authSecret);

    const cleared = await patchConnection(token, created.id, {
      baseUrl: created.baseUrl,
      clearSecret: true,
    });
    assert.equal(cleared.baseUrl, created.baseUrl);
    assert.equal(cleared.hasSecret, false);
  } finally {
    setIntegrationClientOverrideForTests("proxmox", null);
  }
});

test("integration URLs join base paths and query params safely", () => {
  const plain = buildIntegrationUrl(
    "https://omada.lab.internal:8043",
    "/openapi/v1/omadac-1/sites",
    { page: 1, pageSize: 100 },
  );
  assert.equal(
    plain.toString(),
    "https://omada.lab.internal:8043/openapi/v1/omadac-1/sites?page=1&pageSize=100",
  );

  const withBasePath = buildIntegrationUrl(
    "https://unifi.lab.internal/proxy",
    "/network/integration/v1/sites",
  );
  assert.equal(
    withBasePath.toString(),
    "https://unifi.lab.internal/proxy/network/integration/v1/sites",
  );

  assert.throws(() =>
    buildIntegrationUrl("https://pve.lab.internal:8006", "no-slash"),
  );
});

test("integration base URLs are normalized and reject embedded credentials", () => {
  assert.equal(
    normalizeIntegrationBaseUrl(" https://pve.lab.internal:8006// "),
    "https://pve.lab.internal:8006",
  );
  assert.equal(
    normalizeIntegrationBaseUrl("https://omada.lab.internal:8043/controller?x=1#y"),
    "https://omada.lab.internal:8043/controller",
  );
  assert.throws(() =>
    normalizeIntegrationBaseUrl("https://user:pass@fw.lab.internal"),
  );
  assert.throws(() => normalizeIntegrationBaseUrl("not-a-url"));
});

const SOURCE_ID = "aaaaaaaaaaaaaaaaaaaa";
const GUEST_UID = "bbbbbbbbbbbbbbbbbbbb";
const REGISTRATION_TIME = 1_794_320_571_482;

function proxmoxObservationFixture(t: TestContext, standalone = false) {
  const fixture = {
    status: [
      ...(standalone ? [] : [{ type: "cluster", quorate: 1, "cluster-id": SOURCE_ID }]),
      { type: "node", name: "pve1", online: 1, ...(standalone ? { "cluster-id": SOURCE_ID } : {}) },
      ...(standalone ? [] : [{ type: "node", name: "pve2", online: 1 }]),
    ] as Record<string, unknown>[],
    guest: {
      type: "qemu", vmid: 101, uid: GUEST_UID, rtime: REGISTRATION_TIME,
      name: "provider-original", node: "pve1", template: 0,
    },
    inventory: undefined as undefined | (() => unknown),
    beforeInventory: undefined as undefined | (() => Promise<void>),
    calls: [] as string[],
  };
  setIntegrationHttpTransportForTests(async ({ url, method }) => {
    assert.equal(method, "GET");
    fixture.calls.push(url.pathname);
    if (url.pathname === "/api2/json/cluster/status") {
      return { status: 200, headers: {}, bodyText: JSON.stringify({ data: fixture.status }) };
    }
    assert.equal(url.pathname, "/api2/json/cluster/resources");
    assert.equal(url.searchParams.get("type"), "vm");
    await fixture.beforeInventory?.();
    const data = fixture.inventory ? fixture.inventory() : [fixture.guest];
    return { status: 200, headers: {}, bodyText: JSON.stringify({ data }) };
  });
  t.after(() => setIntegrationHttpTransportForTests(null));
  return fixture;
}

async function observationSetup() {
  const token = await bootstrapAdmin();
  const labId = await firstLabId(token);
  const headers = authHeaders(token);
  const connection = await createConnection(token, {
    labId, provider: "proxmox", name: "Proxmox observations",
    baseUrl: "https://pve.example.test:8006", authKind: "api-token",
    authId: "fixture@pve!reader", authSecret: "fixture-proxmox-token",
  });
  const url = `/api/integrations/connections/${connection.id}/proxmox-observations`;
  const addVm = async (hostname: string, targetLabId = labId) => {
    const created = await app.inject({
      method: "POST", url: "/api/devices", headers,
      payload: { hostname, labId: targetLabId, deviceType: "vm", notes: "Manual notes" },
    });
    assert.equal(created.statusCode, 201, created.body);
    return (json(created) as { id: string }).id;
  };
  const deviceId = await addVm("rackpad-manual");
  const preview = async () => {
    const response = await app.inject({ method: "POST", url: `${url}/preview`, headers, payload: { vmid: 101 } });
    assert.equal(response.statusCode, 200, response.body);
    return json(response) as Record<string, unknown>;
  };
  const link = async (expected: Record<string, unknown>, target = deviceId, targetUrl = url) =>
    app.inject({ method: "POST", url: targetUrl, headers, payload: { ...expected, deviceId: target } });
  const refresh = (id: string) => app.inject({ method: "POST", url: `${url}/${id}/refresh`, headers });
  return { token, labId, headers, connection, url, addVm, preview, link, refresh, deviceId };
}

test("manual Proxmox observations are idempotent and follow a rename and in-cluster move", async (t) => {
  const fixture = proxmoxObservationFixture(t);
  const { addVm, deviceId, url, headers, preview, link, refresh, token, labId } = await observationSetup();
  const candidate = await preview();
  assert.equal(candidate.sourceId, SOURCE_ID);
  assert.equal(candidate.guestUid, GUEST_UID);

  const created = await link(candidate);
  assert.equal(created.statusCode, 201, created.body);
  const observation = json(created);
  const replay = await link(candidate);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(json(replay), observation);

  const duplicateVm = await addVm("duplicate-candidate");
  const duplicateConnection = await createConnection(token, {
    labId, provider: "proxmox", name: "Second endpoint",
    baseUrl: "https://other-pve.example.test:8006", authKind: "api-token",
    authId: "fixture@pve!reader", authSecret: "fixture-second-proxmox-token",
  });
  const duplicate = await link(candidate, duplicateVm,
    `/api/integrations/connections/${duplicateConnection.id}/proxmox-observations`);
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  const canonical = await app.inject({ url: `/api/devices/${deviceId}`, headers });

  fixture.guest.node = "pve2";
  fixture.guest.name = "provider-renamed";
  const collected = await refresh(observation.id);
  assert.equal(collected.statusCode, 200, collected.body);
  assert.equal(json(collected).guestName, "provider-renamed");
  assert.equal(json(collected).node, "pve2");
  assert.equal(json(collected).reviewReason, null);
  const after = await app.inject({ url: `/api/devices/${deviceId}`, headers });
  assert.deepEqual(json(after), json(canonical));
  assert.equal(json(await app.inject({ url, headers })).length, 1);

  db.prepare("UPDATE devices SET deviceType = 'server' WHERE id = ?").run(deviceId);
  assert.deepEqual(json(await app.inject({ url, headers })), []);
});

test("ambiguous and incomplete Proxmox responses retain the last successful standalone observation", async (t) => {
  const fixture = proxmoxObservationFixture(t, true);
  const { preview, link, refresh, connection, headers, url } = await observationSetup();
  const candidate = await preview();

  fixture.guest.rtime += 1;
  const changedBeforeLink = await link(candidate);
  assert.equal(changedBeforeLink.statusCode, 409, changedBeforeLink.body);
  assert.deepEqual(json(await app.inject({ url, headers })), []);
  fixture.guest.rtime = REGISTRATION_TIME;

  const created = await link(candidate);
  assert.equal(created.statusCode, 201, created.body);
  const observation = json(created);
  const initialGuest = { ...fixture.guest };
  const scenarios: [string, () => unknown][] = [
    ["guest-changed", () => [{ ...initialGuest, uid: "cccccccccccccccccccc" }]],
    ["guest-changed", () => [{ ...initialGuest, rtime: REGISTRATION_TIME + 1 }]],
    ["guest-changed", () => [initialGuest, { ...initialGuest, vmid: 102 }]],
    ["guest-changed", () => [initialGuest, { ...initialGuest, uid: "cccccccccccccccccccc" }]],
    ["guest-changed", () => [{ ...initialGuest, type: "lxc" }]],
    ["guest-changed", () => [{ ...initialGuest, template: 1 }]],
    ["incomplete", () => [{ ...initialGuest, rtime: undefined }]],
    ["incomplete", () => [{ ...initialGuest, name: undefined }]],
    ["incomplete", () => null],
    ["guest-missing", () => []],
  ];
  for (const [reviewReason, inventory] of scenarios) {
    fixture.inventory = inventory;
    const response = await refresh(observation.id);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(json(response), { ...observation, reviewReason });
  }
  fixture.inventory = undefined;

  fixture.status[0]["cluster-id"] = "dddddddddddddddddddd";
  const callCount = fixture.calls.length;
  assert.deepEqual(json(await refresh(observation.id)), { ...observation, reviewReason: "source-changed" });
  assert.deepEqual(fixture.calls.slice(callCount), ["/api2/json/cluster/status"]);

  delete fixture.status[0]["cluster-id"];
  assert.deepEqual(json(await refresh(observation.id)), { ...observation, reviewReason: "incomplete" });
  fixture.status[0]["cluster-id"] = SOURCE_ID;
  await app.inject({
    method: "PATCH", url: `/api/integrations/connections/${connection.id}`,
    headers, payload: { scopeRefs: ["pve2"] },
  });
  assert.deepEqual(json(await refresh(observation.id)), { ...observation, reviewReason: "incomplete" });
  await app.inject({
    method: "PATCH", url: `/api/integrations/connections/${connection.id}`,
    headers, payload: { scopeRefs: ["pve1"] },
  });
  const recovered = json(await refresh(observation.id));
  assert.equal(recovered.reviewReason, null);
  assert.equal(recovered.id, observation.id);
  assert.equal(recovered.guestUid, observation.guestUid);
});

test("Proxmox observations enforce lab access, recheck grants after collection, and preserve an in-flight unlink", async (t) => {
  const fixture = proxmoxObservationFixture(t);
  const { token, headers, labId, preview, link, url, addVm, refresh } = await observationSetup();
  const otherLab = await app.inject({ method: "POST", url: "/api/labs", headers, payload: { name: "Independent lab" } });
  const otherLabId = json(otherLab).id;
  const outsideDevice = await addVm("outside-vm", otherLabId);
  const candidate = await preview();
  const otherLink = await link(candidate, outsideDevice);
  assert.equal(otherLink.statusCode, 422, otherLink.body);
  const observation = json(await link(candidate));

  const viewer = await createUserAndLogin(token, {
    username: "observation-viewer", displayName: "Observation viewer", password: "observation-viewer-1",
    role: "viewer", labAccess: [{ labId, role: "viewer" }],
  });
  const otherLabEditor = await createUserAndLogin(token, {
    username: "other-observation-editor", displayName: "Other editor", password: "other-editor-1",
    role: "editor", labAccess: [{ labId: otherLabId, role: "editor" }],
  });
  const editor = await createUserAndLogin(token, {
    username: "observation-editor", displayName: "Observation editor", password: "observation-editor-1",
    role: "editor", labAccess: [{ labId, role: "editor" }],
  });
  const refreshUrl = `${url}/${observation.id}/refresh`;
  const unlinkUrl = `${url}/${observation.id}`;
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: authHeaders(viewer) })).statusCode, 200);
  assert.equal((await app.inject({ url, headers: authHeaders(otherLabEditor) })).statusCode, 403);
  const callsBefore = fixture.calls.length;
  for (const actor of [viewer, otherLabEditor]) {
    const deniedHeaders = authHeaders(actor);
    assert.equal((await app.inject({ url: `${url}/preview`, method: "POST", headers: deniedHeaders, payload: { vmid: 101 } })).statusCode, 403);
    assert.equal((await app.inject({ url, method: "POST", headers: deniedHeaders, payload: candidate })).statusCode, 403);
    assert.equal((await app.inject({ url: refreshUrl, method: "POST", headers: deniedHeaders })).statusCode, 403);
    assert.equal((await app.inject({ url: unlinkUrl, method: "DELETE", headers: deniedHeaders })).statusCode, 403);
  }
  assert.equal(fixture.calls.length, callsBefore);

  let arrived!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => { arrived = resolve; });
  const release = new Promise<void>((resolve) => { resume = resolve; });
  fixture.beforeInventory = async () => { arrived(); await release; };
  fixture.guest.name = "must not be written";
  const pending = app.inject({ url: refreshUrl, method: "POST", headers: authHeaders(editor) });
  await entered;
  try {
    const concurrent = await refresh(observation.id);
    assert.equal(concurrent.statusCode, 409);
    db.prepare("DELETE FROM userLabAccess WHERE userId IN (SELECT id FROM users WHERE username = ?)").run("observation-editor");
  } finally {
    resume();
  }
  assert.equal((await pending).statusCode, 403);
  assert.deepEqual(json(await app.inject({ url, headers })), [observation]);

  let reachedInventory!: () => void;
  let resumeRefresh!: () => void;
  const refreshEntered = new Promise<void>((resolve) => { reachedInventory = resolve; });
  const refreshRelease = new Promise<void>((resolve) => { resumeRefresh = resolve; });
  fixture.beforeInventory = async () => { reachedInventory(); await refreshRelease; };
  const withUnlink = refresh(observation.id);
  await refreshEntered;
  try {
    assert.equal((await app.inject({ url: unlinkUrl, method: "DELETE", headers })).statusCode, 204);
  } finally {
    resumeRefresh();
  }
  assert.equal((await withUnlink).statusCode, 404);
  assert.deepEqual(json(await app.inject({ url, headers })), []);
});

test("logical recovery preserves Proxmox observations and rejects a cross-lab binding atomically", async (t) => {
  proxmoxObservationFixture(t);
  const { preview, link, headers, url } = await observationSetup();
  const observation = json(await link(await preview()));
  const exported = await app.inject({ url: "/api/admin/export", headers });
  const snapshot = json(exported);
  assert.deepEqual(snapshot.data.proxmoxObservations, [observation]);

  const invalid = structuredClone(snapshot);
  invalid.data.proxmoxObservations[0].labId = "other-lab";
  const rejected = await app.inject({ method: "POST", url: "/api/admin/restore", headers, payload: invalid });
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.deepEqual(json(await app.inject({ url, headers })), [observation]);

  const removed = await app.inject({ method: "DELETE", url: `${url}/${observation.id}`, headers });
  assert.equal(removed.statusCode, 204);
  const restored = await app.inject({ method: "POST", url: "/api/admin/restore", headers, payload: snapshot });
  assert.equal(restored.statusCode, 200, restored.body);
  const login = await app.inject({
    method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "super-secret-1" },
  });
  assert.equal(login.statusCode, 200, login.body);
  assert.deepEqual(json(await app.inject({ url, headers: authHeaders(json(login).token) })), [observation]);
});

function resetDatabase() {
  db.exec(`
    DELETE FROM userSessions;
    DELETE FROM oidcIdentities;
    DELETE FROM userLabAccess;
    DELETE FROM integrationConnections;
    DELETE FROM auditLog;
    DELETE FROM devices;
    DELETE FROM users;
    DELETE FROM labs;
  `);
  setBootstrapState(null);
}

async function bootstrapAdmin() {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/bootstrap",
    payload: {
      username: "admin",
      displayName: "Integrations Admin",
      password: "super-secret-1",
    },
  });
  assert.equal(response.statusCode, 201);
  return (json(response) as { token: string }).token;
}

async function firstLabId(token: string) {
  const response = await app.inject({
    method: "GET",
    url: "/api/labs",
    headers: authHeaders(token),
  });
  assert.equal(response.statusCode, 200);
  return (json(response) as Array<{ id: string }>)[0].id;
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
  return json(response) as ConnectionPublic;
}

async function listConnections(token: string, labId: string) {
  const response = await app.inject({
    method: "GET",
    url: `/api/integrations/connections?labId=${labId}`,
    headers: authHeaders(token),
  });
  assert.equal(response.statusCode, 200);
  return json(response) as ConnectionPublic[];
}

async function patchConnection(
  token: string,
  id: string,
  payload: Record<string, unknown>,
) {
  const response = await app.inject({
    method: "PATCH",
    url: `/api/integrations/connections/${id}`,
    headers: authHeaders(token),
    payload,
  });
  assert.equal(response.statusCode, 200, response.body);
  return json(response) as ConnectionPublic;
}

async function createUserAndLogin(
  adminToken: string,
  input: {
    username: string;
    displayName: string;
    password: string;
    role: "editor" | "viewer";
    labAccess?: Array<{ labId: string; role: "editor" | "viewer" }>;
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
  return (json(loginResponse) as { token: string }).token;
}

function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}

function json(response: { body: string }) {
  return JSON.parse(response.body);
}
