import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "rackpad-docs-"));
process.env.DATABASE_PATH = path.join(tempDir, "fixture.db");
process.env.NODE_ENV = "test";
process.env.OIDC_ENABLED = "0";
const { createApp } = await import("../app.js");
const { db } = await import("../db.js");
const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
const { setNetworkHostLookupForTests, setPinnedRequestTransportForTests } = await import("../lib/net-guard.js");
const app = await createApp();
let admin = "";
let secondaryId = "";
const password = "fixture-password";
const docs = "/api/documentation";
const labId = "lab_home";
const config = { labId, repository: "fixture/manuals", root: "docs", branch: "main", token: "fixture_credential" };
const preview = docs + "/git/preview";
const apply = docs + "/git/apply";
const sources = docs + "/git/sources?labId=" + labId;

before(async () => {
  admin = (await request("/api/auth/bootstrap", { username: "admin", displayName: "Admin", password }, 201)).token;
  secondaryId = (await request("/api/labs", { name: "Other lab" }, 201)).id;
});

after(async () => {
  setNetworkHostLookupForTests(null);
  setPinnedRequestTransportForTests(null);
  await app.close();
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

async function request(url: string, payload?: Record<string, unknown>, status = 200, actor = admin, patch = false) {
  const res = await app.inject({
    method: patch ? "PATCH" : payload ? "POST" : "GET", url, payload,
    headers: actor ? { authorization: "Bearer " + actor } : {},
  });
  assert.equal(res.statusCode, status, res.body.slice(0, 500));
  assert.equal(res.body.includes(config.token), false);
  return JSON.parse(res.body);
}

function git(files: Record<string, string>) {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
  const tree = Object.entries(files).map(([path, content]) => ({
    path: "docs/" + path, type: "blob", mode: "100644", sha: hash(content), size: Buffer.byteLength(content),
  }));
  const blobs = new Map(Object.values(files).map(content => [hash(content), Buffer.from(content)]));
  const stats = { blobs: 0 };
  setNetworkHostLookupForTests(async () => [{ address: "10.10.10.1", family: 4 }]);
  setPinnedRequestTransportForTests(async (url, resolved, options) => {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(resolved.address, "10.10.10.1");
    assert.equal(options.method, "GET");
    assert.ok(options.maxResponseBytes && options.maxResponseBytes <= 8 * 1024 * 1024);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.headers.Authorization, "Bearer " + config.token);
    if (url.pathname === "/repos/fixture/manuals/git/trees/main") {
      assert.equal(url.search, "?recursive=1");
      return { statusCode: 200, bodyText: JSON.stringify({
        tree: [...tree, { type: "blob", mode: "100644", path: "elsewhere/file.md" },
          { type: "blob", mode: "120000", path: "docs/symlink.md" }],
        sha: hash(JSON.stringify(tree)), truncated: false,
      }) };
    }
    assert.match(url.pathname, /^\/repos\/fixture\/manuals\/git\/blobs\//);
    const sha = url.pathname.split("/").at(-1)!;
    const bytes = blobs.get(sha)!;
    stats.blobs++;
    return { statusCode: 200, bodyText: JSON.stringify({
      sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64"),
    }) };
  });
  return stats;
}

test("Git Docs previews are lab scoped, read only, bounded and fail closed", async () => {
  const outside = await request(docs, { labId: secondaryId, title: "Outside" }, 201);
  const signIn = async (username: string, role: "viewer" | "editor", scope: string) => {
    await request("/api/users", { username, displayName: username, role, password, labAccess: [{ labId: scope, role }] }, 201);
    return (await request("/api/auth/login", { username, password })).token as string;
  };
  const viewer = await signIn("docs-reader", "viewer", labId);
  const otherEditor = await signIn("docs-outside", "editor", secondaryId);
  const editor = await signIn("docs-editor", "editor", labId);
  const files = { "a.md": "# Page" };
  const stats = git(files);
  await request(preview, config, 401, "");
  await request(sources, undefined, 403, otherEditor);
  for (const denied of [viewer, otherEditor]) {
    await request(preview, config, 403, denied);
    await request(apply, { labId, previewId: "a" }, 403, denied);
  }
  for (const bad of [{ repository: "https://invalid.test/" }, { branch: "../main" }, { root: "foo/.." }]) {
    await request(preview, { ...config, ...bad }, 422);
  }
  assert.equal(stats.blobs, 0);
  await request(preview, { ...config, mapping: { "a.md": outside.id } }, 422);
  const { previewId } = await request(preview, config);
  await request(apply, { labId, previewId }, 404, editor);
  await request(apply, { labId: secondaryId, previewId }, 404);
  const local = await request(docs, { labId, title: "Local" }, 201);
  await request(apply, { labId, previewId }, 409);
  await request(docs + "/" + local.id, { folder: "../escape" }, 422, admin, true);
  assert.deepEqual(await request(sources, undefined, 200, viewer), []);

  for (const invalid of ["---\ntitle: [bad]\n---\n", "x".repeat(512 * 1024 + 1)]) {
    git({ "manual.md": invalid });
    await request(preview, config, 422);
  }
  setPinnedRequestTransportForTests(async () => ({ statusCode: 200,
    bodyText: JSON.stringify({ truncated: true, sha: "a".repeat(40), tree: [] }) }));
  await request(preview, config, 422);
  setPinnedRequestTransportForTests(async () => ({ statusCode: 302, location: "https://other.test" }));
  await request(preview, config, 502);
  setNetworkHostLookupForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
  await request(preview, config, 502);
  assert.deepEqual(await request(sources), []);
});

test("178 existing IDs, backlinks, device links, derived pages and PDFs survive moves, sync and restore", async () => {
  const pages = Array.from({ length: 178 }, (_, index) => ({
    path: "device/" + index + ".md", id: "manual_" + index, title: "Manual " + index,
  }));
  const mapping = Object.fromEntries(pages.map(p => [p.path, p.id]));
  const files = Object.fromEntries(pages.map(p => [p.path, "---\ntitle: " + p.title +
    "\ntype: device\ntags: [network, core]\nposition: 5\n---\nFixture " + p.id]));
  files["map.md"] = "---\ntitle: '[IDX] Switches'\n---\n[Core](device/0.md)";
  files["readme.markdown"] = "# Manuals\n\n[Core](device/0.md#rack)";
  files["notes.pdf"] = "excluded";
  const insert = db.prepare("INSERT INTO documentationPages(id, labId, title, content, createdAt, updatedAt) VALUES (?, ?, ?, 'before', '2026-01-01', '2026-01-01')");
  for (const page of pages) insert.run(page.id, labId, page.title);
  const device = await request("/api/devices", { labId, hostname: "switch", deviceType: "switch" }, 201);
  const target = docs + "/manual_0";
  await request(target + "/device-links", { deviceId: device.id }, 201);
  await request(target + "/attachments", { fileName: "network.pdf", dataBase64: Buffer.from("%PDF-1.4\n%%EOF").toString("base64") }, 201);
  const first = git(files);
  const tentative = await request(preview, config);
  assert.equal(tentative.entries.filter((item: { action: string }) => item.action === "conflict").length, 178);
  assert.deepEqual(await request(sources), []);
  assert.equal((await request(apply, { labId, previewId: tentative.previewId })).changed, 2);
  // Mapping a conflict should also repair links in an already cached index.
  await request(preview, { ...config, mapping: { "device/0.md": "manual_0", "device/1.md": "manual_0" } }, 422);
  const plan = await request(preview, { ...config, mapping });
  assert.equal(plan.entries.length, 180);
  assert.equal(plan.entries.filter((item: { action: string }) => item.action === "adopt").length, 178);
  assert.equal(first.blobs, 358);
  assert.equal((await request(target)).content, "before");
  assert.equal((await request(apply, { labId, previewId: plan.previewId })).changed, 180);
  await request(apply, { labId, previewId: plan.previewId }, 404);
  const synced = await request(target);
  assert.equal(synced.sourcePath, "device/0.md");
  assert.equal(synced.folder, "device");
  assert.equal(synced.pageType, "device");
  assert.deepEqual(synced.tags, ["network", "core"]);
  assert.equal(synced.position, 5);
  const before = await request(sources);
  const repeated = await request(preview, config);
  assert.equal((await request(apply, { labId, previewId: repeated.previewId })).changed, 0);
  assert.deepEqual(await request(sources), before);
  assert.deepEqual(await request(target), synced);
  assert.equal(first.blobs, 358);
  assert.equal(db.prepare("SELECT count(*) FROM documentationPages WHERE labId=? AND id LIKE 'manual_%'").pluck().get(labId), 178);

  files["network/closet/core.md"] = files["device/0.md"];
  for (const key of ["map.md", "device/0.md", "device/1.md"]) delete files[key];
  files["device/2.md"] = "# Revised";
  await request(docs + "/manual_2", { content: "Local change" }, 200, admin, true);
  git(files);
  const moved = await request(preview, config);
  const byAction = (action: string) => moved.entries.filter((item: { action: string }) => item.action === action);
  assert.equal(byAction("move")[0].previousPath, "device/0.md");
  assert.equal(byAction("conflict")[0].pageId, "manual_2");
  assert.equal(byAction("missing").length, 1);
  assert.equal(byAction("missing")[0].pageId, "manual_1");
  assert.equal((await request(apply, { labId, previewId: moved.previewId })).changed, 1);
  assert.equal((await request(target)).folder, "network/closet");
  assert.equal((await request(docs + "/manual_2")).content, "Local change");
  assert.equal((await request(docs + "/manual_1")).title, "Manual 1");
  const items = await request(docs + "?labId=" + labId);
  assert.equal(items.find((p: { title: string }) => p.title === "[IDX] Switches").derived, true);
  assert.match(items.find((p: { title: string }) => p.title === "Manuals").content, /\/documentation\?pageId=manual_0#rack/);
  const resolved = await request(preview, { ...config, mapping: { "device/2.md": "manual_2" } });
  assert.equal((await request(apply, { labId, previewId: resolved.previewId })).changed, 1);
  assert.equal((await request(docs + "/manual_2")).title, "Revised");
  assert.equal((await request(docs + "/links?pageId=manual_0"))[0].deviceId, device.id);
  assert.equal((await request(target + "/attachments")).length, 1);
  const snapshot = await request("/api/admin/export");
  assert.equal(snapshot.data.documentationSources.length, 1);
  for (const field of ["documentationSources", "documentationPageMetadata", "availabilityEvents"]) {
    const missing = structuredClone(snapshot);
    delete missing.data[field];
    await request("/api/admin/restore", missing, 400);
    missing.data[field] = null;
    await request("/api/admin/restore", missing, 400);
    assert.equal((await request(target)).folder, "network/closet");
  }
  const bad = structuredClone(snapshot);
  bad.data.documentationSources[0].labId = bad.data.labs.find((l: { id: string }) => l.id !== labId).id;
  await request("/api/admin/restore", bad, 422);
  assert.equal((await request(target)).folder, "network/closet");
  await request("/api/admin/restore", snapshot);
  assert.deepEqual(db.prepare("SELECT folder,sourcePath FROM documentationPageMetadata WHERE pageId='manual_0'").get(),
    { folder: "network/closet", sourcePath: "network/closet/core.md" });
  assert.equal(db.prepare("SELECT deviceId FROM documentationDeviceLinks WHERE documentationPageId='manual_0'").pluck().get(), device.id);
  assert.equal(db.prepare("SELECT fileName FROM documentationAttachments WHERE documentationPageId='manual_0'").pluck().get(), "network.pdf");
  validateRackpadSqliteDatabase(db, "fixture");
  db.prepare("UPDATE documentationPageMetadata SET tags='{}' WHERE pageId='manual_0'").run();
  assert.throws(() => validateRackpadSqliteDatabase(db, "fixture"), /invalid documentation metadata/);
});
