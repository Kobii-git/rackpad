import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { DOWNGRADE_TO_77 } from "./helpers/legacy-schema.js";
import type { reconcileIpam } from "../lib/ipam-reconciliation.js";

const tempDir = mkdtempSync(path.join(os.tmpdir(), "rackpad-ipam-"));
process.env.DATABASE_PATH = path.join(tempDir, "fixture.db");
process.env.NODE_ENV = "test";
process.env.OIDC_ENABLED = "0";
const { createApp } = await import("../app.js");
const { db } = await import("../db.js");
const { IPAM_COLUMNS } = await import("../lib/ipam-schema.js");
const { pruneAvailability } = await import("../lib/availability.js");
const { ingestIpamObservations } = await import("../lib/ipam-observations.js");
const { validateRackpadSqliteDatabase } = await import("../lib/native-backup-validation.js");
const app = await createApp();
const labId = "lab_home";
const password = "fixture-password";
const macAddress = "02:00:00:00:00:01";
const ipAddress = "192.0.2.10";
const hostname = "gateway1.example";
let admin = "", outside = "", other = "", deviceId = "", subnetId = "", prefixId = "", foreignDevice = "";
const root = "/api/ipam/";
const review = root + "reconciliation";
const prefixes = root + "ipv6/prefixes";
const addresses = root + "ipv6/addresses";
const ingest = review + "/import";
const expected = review + "/expected";
const time = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const start = Date.now() - 300_000;
const dns = (type: string, name: string, value: string) => ({ kind: "dns.record", value: { type, name, value } });
const lease = (ip = ipAddress, mac = macAddress) => ({ kind: "dhcp.lease" as const, subjectId: subnetId,
  value: { ipAddress: ip, macAddress: mac, hostname, state: "bound" as const, expiresAt: time(3800) } });
const batch = (records: unknown[], seconds = 0, source = "fixture") => ({ labId, source, observedAt: time(seconds), records });
async function request(url: string, payload?: Record<string, unknown>, status = 200, actor = admin, method?: "DELETE") {
  const res = await app.inject({
    method: method ?? (payload ? "POST" : "GET"), url, payload,
    headers: actor ? { authorization: "Bearer " + actor } : {},
  });
  assert.equal(res.statusCode, status, res.body.slice(0,500));
  return JSON.parse(res.body);
}
const state = (): Promise<ReturnType<typeof reconcileIpam>> => request(review + "?labId=" + labId);

before(async () => {
  admin = (await request("/api/auth/bootstrap", { username: "admin", displayName: "Admin", password },201)).token;
  other = (await request("/api/labs", { name: "Other lab" },201)).id;
  const device = { labId, hostname, deviceType: "server", macAddress };
  deviceId = (await request("/api/devices",device,201)).id;
  foreignDevice = (await request("/api/devices",{ ...device, hostname: "outside.example", labId: other },201)).id;
  subnetId = (await request("/api/subnets",{ labId, name: "Lab", cidr: "192.0.2.0/24", gateway: "192.0.2.1" },201)).id;
  await request("/api/ip-assignments",{ subnetId,ipAddress,deviceId,assignmentType:"device" },201);
  await request("/api/ip-assignments",{ subnetId,ipAddress:"192.0.2.2",assignmentType:"reserved",skipDiscovery:true },201);
  prefixId = (await request(prefixes,{ labId, name:"Lab",cidr:"2001:0DB8::a/64" })).id;
});
after(async () => {
  await app.close();
  db.close();
  rmSync(tempDir, { recursive:true,force:true });
});

test("review is lab scoped, readers cannot mutate, and imported references must belong to the same lab", async () => {
  const signIn = async (username: string, role: "viewer" | "editor", scope: string) => {
    await request("/api/users",{ username,displayName:username,role,password,labAccess:[{ labId:scope,role }] },201);
    return (await request("/api/auth/login",{ username,password })).token as string;
  };
  const reader = await signIn("ipam-reader","viewer",labId);
  outside = await signIn("ipam-other","editor",other);
  await request(review + "?labId=" + labId,undefined,401,"");
  await request(review + "?labId=" + labId,undefined,403,outside);
  await request(review + "?labId=" + labId,undefined,200,reader);
  const address = { labId, deviceId, prefixId, ipAddress:"2001:db8::1" };
  for (const actor of [reader,outside]) {
    await request(addresses,address,403,actor);
    await request(prefixes,{ labId,name:"Other",cidr:"fd00::/64" },403,actor);
    await request(ingest,batch([lease()]),403,actor);
    await request(expected,{ labId,issueKey:"0".repeat(64),reason:"Different" },403,actor);
    await request(prefixes + "/" + prefixId + "?labId=" + labId,undefined,403,actor,"DELETE");
  }
  await request(addresses,{ ...address,deviceId:foreignDevice },422);
  await request(addresses,{ ...address,labId:other,deviceId:foreignDevice },422,outside);
  await request(ingest,{ ...batch([lease()]),labId:other },422,outside);
  await request(ingest,{ ...batch([]),labId:other,authoritativeSubnetIds:[subnetId] },422,outside);
  await request(prefixes,{ labId:other,name:"Foreign",id:prefixId,cidr:"fd00::/64" },404,outside);
  await request(prefixes,{ labId,name:"Bad",vlanId:"missing",cidr:"fd00::/64" },422);
});

test("IPv6 canonicalizes addresses, distinguishes scopes and protects existing assignments", async () => {
  assert.equal((await state()).prefixes[0].cidr,"2001:db8::/64");
  for (const cidr of ["2001:db8::/68","2001:db8::/48"]) await request(prefixes,{ labId,name:"Overlap",cidr },409);
  for (const cidr of ["bad","::ffff:192.0.2.1/128","fe80::%eth0/64","fd00::/129"]) {
    await request(prefixes,{ labId,name:"Invalid",cidr },422);
  }
  for (const ip of ["fd00::1","::","fe80::2%en0","ff02::1","192.0.2.10"]) {
    await request(addresses,{ labId,prefixId,deviceId,ipAddress:ip },422);
  }
  const first = await request(addresses,{ labId,prefixId,deviceId,ipAddress:"2001:0db8:0000::a" });
  assert.equal(first.ipAddress,"2001:db8::a");
  await request(addresses,{ labId,prefixId,deviceId,ipAddress:"2001:db8::A" },409);
  await request(prefixes,{ labId,id:prefixId,name:"Lab",cidr:"fd00::/64" },409);
  await request(prefixes + "/" + prefixId + "?labId=" + labId,undefined,409,admin,"DELETE");
  const link = await request(prefixes,{ labId,name:"Local",cidr:"fe80::/64" });
  const local = await request(addresses,{ labId,deviceId,prefixId:link.id,ipAddress:"fe80::1" });
  await request(addresses,{ ...local,ipAddress:"fe80::2" });
  const list = await request(addresses + "?labId=" + labId + "&deviceId=" + deviceId);
  assert.deepEqual(list.map((a: {scope:string}) => a.scope),["global","link-local"]);
  await request(addresses + "/" + local.id + "?labId=" + labId,undefined,200,admin,"DELETE");
  await request(prefixes + "/" + link.id + "?labId=" + labId,undefined,200,admin,"DELETE");
  assert.equal((await request("/api/ip-assignments?subnetId=" + subnetId)).length,2);
});

test("DHCP and zone exports reconcile IPv4, IPv6, aliases and reverse DNS. Imports are atomic and idempotent", async () => {
  const reverse = "20010db800000000000000000000000a".split("").reverse().join(".") + ".ip6.arpa.";
  const records = [
    lease(), { ...lease(), kind:"dhcp.reservation" }, { ...lease("2001:db8::A"),subjectId:prefixId },
    dns("A",hostname,ipAddress),dns("AAAA",hostname,"2001:0db8::a"),
    dns("CNAME","alias.example.",hostname.toUpperCase()),dns("PTR","10.2.0.192.in-addr.arpa.",hostname),
    dns("PTR",reverse,hostname),dns("CNAME","missing.example","not-found.example"),
    dns("CNAME","loop.example","loop2.example"),dns("CNAME","loop2.example","loop.example"),
    dns("A","other.example",ipAddress),dns("A","unknown.example","192.0.2.42"),
  ];
  const snapshot = { ...batch(records),completeDns:true };
  assert.deepEqual(await request(ingest,snapshot),{ inserted:records.length,unchanged:0,retired:0 });
  assert.deepEqual(await request(ingest,snapshot),{ inserted:0,unchanged:records.length,retired:0 });
  const { rows } = await state();
  assert.equal(rows.filter(row => row.status === "matched").length,9);
  assert.equal(rows.filter(row => row.status === "conflict").length,3);
  assert.ok(rows.some(row => row.status === "missing" && row.kind === "dns.record"));
  assert.ok(rows.some(row => row.status === "unplanned" && row.ipAddress === "192.0.2.42"));
  assert.ok(rows.every(row => !row.observation || row.observation.source === "manual:fixture"));
  for (const invalid of [dns("A","bad","::1"),dns("PTR","bad","host"),dns("MX","example","test"),
    lease("203.0.113.1"),lease(ipAddress,"ff:ff:ff:ff:ff:ff")]) {
    await request(ingest,batch([dns("A","rollback","192.0.2.22"),invalid],1),422);
  }
  await request(ingest,batch([lease(),lease()],1),422);
  await request(ingest,{ ...snapshot,records:[] },409);
  await request(ingest,batch([lease()],-1),409);
  await request(ingest,batch([lease()],9000),422);
  await request(ingest,batch([lease()],-32 * 86400),422);
  assert.deepEqual((await state()).rows,rows);
  await request(ingest,batch([lease()],5));
  const active = (await state()).rows.find(row => row.kind === "dhcp.lease" && row.ipAddress === ipAddress)!;
  assert.equal(active.observation?.firstSeen,time(0));
  assert.equal(active.observation?.lastSeen,time(5));
  const change = batch([lease(ipAddress,"02:00:00:00:00:02")],10);
  assert.deepEqual(await request(ingest,change),{ inserted:1,unchanged:0,retired:1 });
  const conflict = (await state()).rows.find(row => row.kind === "dhcp.lease" && row.status === "conflict")!;
  assert.ok(conflict);
  await request(expected,{ labId,issueKey:conflict.issueKey,reason:"Temporary" });
  await request(expected,{ labId:other,issueKey:conflict.issueKey,reason:"Temporary" },409,outside);
  assert.equal((await state()).rows.find(row => row.issueKey === conflict.issueKey)?.expected,"Temporary");
  await request(expected,{ labId,issueKey:conflict.issueKey,reason:null });
  const expired = { ...lease(),value:{ ...lease().value,expiresAt:time(11) } };
  await request(ingest,batch([expired],15));
  const stale = (await state()).rows.find(row => row.status === "stale")!;
  assert.ok(stale && stale.issueKey !== conflict.issueKey && !stale.expected);
  assert.equal((await state()).history.length,2);
  await request(expected,{ labId,issueKey:stale.issueKey,reason:"Retired" });
  await request(ingest,{ ...batch([],20),completeDns:true });
  assert.equal((await state()).history.length,records.length - 3 + 2);
  assert.equal((await state()).rows.filter(row => row.kind === "dns.record" && row.status === "missing").length,2);
});

test("large shared DNS targets have a bounded alias summary and each individual address", async () => {
  const source = "multi-target";
  const records = [dns("CNAME","alias.example",hostname),dns("CNAME","alias2.example",hostname),
    ...Array.from({ length: 6 },(_,index) => dns("A",hostname,"192.0.2." + (index + 10)))];
  await request(ingest,batch(records,30,source));
  const results = (await state()).rows.filter(row => row.observation?.source === "manual:" + source);
  assert.equal(results.length,records.length);
  assert.equal(results.filter(row => !row.ipAddress && row.status === "matched").length,2);
});

test("compares active leases and reservations by subnet, address and hardware identity", async () => {
  const first = lease("192.0.2.72");
  const second = { ...lease("192.0.2.73"), kind: "dhcp.reservation" };
  const source = "office-controller";
  const missing = async () => (await state()).rows.filter(row =>
    row.status === "missing" && row.observation?.source === "manual:" + source);
  await request(ingest,batch([first,second],40,source));
  assert.deepEqual((await missing()).map(row => row.kind).sort(), ["dhcp.lease","dhcp.reservation"]);
  await request(ingest,batch([{ ...first,kind:"dhcp.reservation" },lease("192.0.2.73")],41,source));
  assert.deepEqual(await missing(), []);
});

test("only complete lease snapshots feed presence, with source, scope, technical address and replay checks", () => {
  const source = "controller:test";
  const submit = (seconds: number,records: ReturnType<typeof lease>[],full = true) => ingestIpamObservations({
    labId, source, observedAt:time(seconds), records, authoritativeSubnetIds: full ? [subnetId] : undefined,
  });
  const events = () => db.prepare("SELECT kind FROM availabilityEvents WHERE labId=? AND source=? ORDER BY sequence")
    .pluck().all(labId,"dhcp:" + source);
  submit(0,[lease()],false);
  assert.deepEqual(events(),[]);
  const leases = [lease(),lease("192.0.2.1"),lease("192.0.2.2")];
  submit(1,leases);
  submit(1,leases.slice().reverse());
  assert.deepEqual(events(),["presence.discovered"]);
  assert.throws(() => submit(1,[]),/out-of-order/);
  submit(2,[]);
  submit(2,[]);
  assert.deepEqual(events(),["presence.discovered"]);
  submit(3,[]);
  assert.throws(() => submit(2,[lease()],false),/out-of-order/);
  submit(4,[lease()]);
  assert.deepEqual(events(),["presence.discovered","presence.disappeared","presence.returned"]);
});

test("portable and native backups check lab ownership, retain revisions, and accept legacy snapshots", async () => {
  validateRackpadSqliteDatabase(db,"fixture");
  const snapshot = await request("/api/admin/export");
  assert.equal(snapshot.data.ipamExceptions.length,1);
  const bad = structuredClone(snapshot);
  bad.data.ipv6Addresses[0].deviceId = foreignDevice;
  await request("/api/admin/restore",bad,422);
  const missing = structuredClone(snapshot);
  delete missing.data.ipamObservations;
  await request("/api/admin/restore",missing,400);
  const invalid = structuredClone(snapshot);
  invalid.data.ipamObservations[0].identity = "x";
  await request("/api/admin/restore",invalid,422);
  const wrongScope = structuredClone(snapshot);
  wrongScope.data.ipamSnapshotMarks[0].scope = "lease:unknown";
  await request("/api/admin/restore",wrongScope,422);
  assert.equal((await state()).addresses[0].deviceId,deviceId);
  const legacy = structuredClone(snapshot);
  legacy.schemaVersion = 77;
  for (const key of Object.keys(IPAM_COLUMNS)) delete legacy.data[key];
  await request("/api/admin/restore",legacy);
  assert.equal(db.prepare("SELECT count(*) FROM ipv6Addresses").pluck().get(),0);
  admin = (await request("/api/auth/login",{ username:"admin",password })).token;
  await request("/api/admin/restore",snapshot);
  admin = (await request("/api/auth/login",{ username:"admin",password })).token;
  validateRackpadSqliteDatabase(db,"fixture");
  const restored = await request("/api/admin/export");
  for (const key of Object.keys(IPAM_COLUMNS)) assert.deepEqual(restored.data[key],snapshot.data[key]);
  db.prepare("UPDATE ipv6Addresses SET deviceId=?").run(foreignDevice);
  assert.throws(() => validateRackpadSqliteDatabase(db,"fixture"),/invalid IPAM/);
  db.prepare("UPDATE ipv6Addresses SET deviceId=?").run(deviceId);
  db.prepare("UPDATE devices SET labId=? WHERE id=?").run(other,deviceId);
  assert.equal(db.prepare("SELECT count(*) FROM ipv6Addresses").pluck().get(),0);
  db.prepare("DELETE FROM ipv6Prefixes WHERE id=?").run(prefixId);
  assert.equal(db.prepare("SELECT count(*) FROM ipamObservations WHERE subjectId=? AND retiredAt IS NULL").pluck().get(prefixId),0);
  pruneAvailability(labId,Date.now() + 31 * 86_400_000);
  for (const table of ["ipamObservations","ipamSnapshotMarks"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(),0);
  }
  db.exec(DOWNGRADE_TO_77 + "UPDATE schemaVersion SET version=77");
  validateRackpadSqliteDatabase(db,"legacy");
});
