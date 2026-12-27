import { pruneIpam } from "./ipam-schema.js";
import { resolveRuntimeConfig } from "./runtime-config.js";
import { db } from "../db.js";
import { suppressionSql } from "./availability-schema.js";
import { createId } from "./ids.js";
import type { DeviceMonitor, MonitorResult } from "./monitoring.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const bucket = (ms: number) => iso(Math.floor(ms / HOUR) * HOUR);

export function inMaintenance(deviceId: string, at = new Date().toISOString()) {
  return Boolean(db.prepare(`SELECT 1 FROM devices d WHERE d.id=? AND
    ${suppressionSql("d.id", "d.labId", "?")}`).get(deviceId, at, at));
}

type Check = { lastCheckedAt: string; lastResult: string; hour: string };

// Include only the observed part of a prior outage. Long gaps are unknown,
// not continuous downtime. A check can span at most two hourly buckets.
function recordRollup(subject: "monitor" | "device", id: string, labId: string, checkedAt: string,
  result: string, state: string, intervalMs: number, previousEffectiveResult?: string | null) {
  const table = subject + "Availability";
  const key = subject + "Id";
  const previous = db.prepare(`SELECT lastCheckedAt,lastResult,hour FROM ${table}
    WHERE ${key}=? AND labId=? ORDER BY hour DESC LIMIT 1`).get(id, labId) as Check | undefined;
  if (previous && previous.lastCheckedAt > checkedAt) return null;
  const now = Date.parse(checkedAt);
  const hour = bucket(now);
  let downMs = 0;
  if (previous && (previous.lastResult === "offline" ||
    (previous.lastResult === "degraded" && previousEffectiveResult === "offline"))) {
    const start = Date.parse(previous.lastCheckedAt);
    const end = Math.min(now, start + Math.min(HOUR, intervalMs * 2));
    if (previous.hour !== hour) {
      const boundary = Date.parse(previous.hour) + HOUR;
      db.prepare(`UPDATE ${table} SET downMs=min(3600000, downMs+?)
        WHERE ${key}=? AND labId=? AND hour=?`).run(Math.min(boundary, end) - start, id, labId, previous.hour);
      const spill = Math.max(0, end - boundary);
      if (spill > 0 && bucket(boundary) !== hour) {
        // A long collection gap can put recovery much later than the bounded
        // outage. Attribute the remainder to the adjacent hour without
        // inventing a sample or charging downtime to the recovery window.
        db.prepare(`INSERT INTO ${table} (labId,${key},hour,upCount,downCount,unknownCount,downMs,lastCheckedAt,lastResult)
          VALUES (?,?,?,0,0,0,?,?,'unknown')`).run(labId, id, iso(boundary), spill, iso(boundary));
      } else downMs = spill;
    } else downMs = end - start;
  }
  db.prepare(`INSERT INTO ${table} (labId,${key},hour,upCount,downCount,unknownCount,downMs,lastCheckedAt,lastResult)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(${key},hour) DO UPDATE SET
    upCount=upCount+excluded.upCount, downCount=downCount+excluded.downCount,
    unknownCount=unknownCount+excluded.unknownCount, downMs=min(3600000,downMs+excluded.downMs),
    lastCheckedAt=excluded.lastCheckedAt,lastResult=excluded.lastResult`)
    .run(labId, id, hour, Number(result === "online"), Number(result === "offline"),
      Number(result === "unknown"), downMs, checkedAt, state);
  return previous;
}

export function recordAvailability(monitor: DeviceMonitor, payload: MonitorResult & { checkedAt: string }) {
  const device = db.prepare("SELECT labId,hostname,managementIp,macAddress,status FROM devices WHERE id=?")
    .get(monitor.deviceId) as { labId: string; hostname: string; managementIp: string | null; macAddress: string | null; status: string };
  const state = payload.degraded ? "degraded" : payload.result;
  const interval = monitor.intervalMs ?? resolveRuntimeConfig().monitorIntervalMs;
  const previous = recordRollup("monitor", monitor.id, device.labId, payload.checkedAt, payload.result, state, interval, monitor.lastResult);
  if (monitor.enabled && monitor.type !== "none") {
    const result = ["online", "offline"].includes(device.status) ? device.status : "unknown";
    recordRollup("device", monitor.deviceId, device.labId, payload.checkedAt, result, result, interval);
  }
  const before = previous?.lastResult ?? monitor.lastResult ?? null;
  if (previous === null || before === state) return;
  db.prepare(`INSERT INTO availabilityEvents
    (id,labId,deviceId,monitorId,kind,source,label,beforeValue,afterValue,ipAddress,macAddress,occurredAt)
    VALUES (?,?,?,?,?,'monitor',?,?,?,?,?,?)`)
    .run(createId("ev"), device.labId, monitor.deviceId, monitor.id, "monitor." + state,
      device.hostname + " / " + monitor.name, before, state, device.managementIp, device.macAddress, payload.checkedAt);
}

export function availabilityPolicy(labId: string) {
  const policy = db.prepare("SELECT retentionDays,notifyInventory,lastPrunedAt,prunedCount FROM availabilityPolicy WHERE labId=?")
    .get(labId) as { retentionDays: number; notifyInventory: number; lastPrunedAt: string | null; prunedCount: number } | undefined;
  return { retentionDays: policy?.retentionDays ?? 30, notifyInventory: Boolean(policy?.notifyInventory),
    lastPrunedAt: policy?.lastPrunedAt ?? null, prunedCount: policy?.prunedCount ?? 0 };
}

export function pruneAvailability(labId: string, now = Date.now()) {
  return db.transaction(() => {
    const cutoff = now - availabilityPolicy(labId).retentionDays * DAY;
    let pruned = db.prepare("DELETE FROM availabilityEvents WHERE labId=? AND occurredAt<?").run(labId, iso(cutoff)).changes;
    pruned += db.prepare(`DELETE FROM availabilityEvents WHERE labId=? AND sequence <=
      (SELECT sequence FROM availabilityEvents WHERE labId=? ORDER BY sequence DESC LIMIT 1 OFFSET 50000)`)
      .run(labId, labId).changes;
    pruned += pruneIpam(db, labId, iso(cutoff));
    pruned += db.prepare("DELETE FROM discoveryPresence WHERE labId=? AND lastSeen<?").run(labId, iso(cutoff)).changes;
    pruned += db.prepare(`DELETE FROM discoveryPresence WHERE rowid IN
      (SELECT rowid FROM discoveryPresence WHERE labId=? ORDER BY lastSeen DESC LIMIT -1 OFFSET 20000)`).run(labId).changes;
    for (const table of ["monitorAvailability", "deviceAvailability"]) {
      pruned += db.prepare(`DELETE FROM ${table} WHERE labId=? AND hour<?`).run(labId, bucket(cutoff)).changes;
    }
    pruned += db.prepare("DELETE FROM storageSources WHERE labId=? AND endpoint IS NULL AND observedAt<?").run(labId, iso(cutoff)).changes;
    pruned += db.prepare(`DELETE FROM gwnWireless WHERE observedAt<? AND connectionId IN
      (SELECT id FROM integrationConnections WHERE labId=?)`).run(iso(cutoff), labId).changes;
    pruned += db.prepare("DELETE FROM machineObservations WHERE labId=? AND receivedAt<?").run(labId, iso(cutoff)).changes;
    pruned += db.prepare(`DELETE FROM machineObservations WHERE labId=? AND sequence <=
      (SELECT sequence FROM machineObservations WHERE labId=? ORDER BY sequence DESC LIMIT 1 OFFSET 50000)`)
      .run(labId, labId).changes;
    db.prepare("DELETE FROM machineProposals WHERE labId=? AND expiresAt<=?").run(labId, iso(now));
    db.prepare("DELETE FROM availabilityMaintenance WHERE labId=? AND endsAt<=?").run(labId, iso(now));
    db.prepare(`INSERT INTO availabilityPolicy (labId,lastPrunedAt,prunedCount) VALUES (?,?,?)
      ON CONFLICT(labId) DO UPDATE SET lastPrunedAt=excluded.lastPrunedAt,prunedCount=prunedCount+excluded.prunedCount`)
      .run(labId, iso(now), pruned);
    return pruned;
  })();
}

export type HistoryFilter = { labId: string; deviceId: string | null; monitorId: string | null; before: number | null };

function totals(subject: "device" | "monitor", filter: HistoryFilter, now: number) {
  const monitor = subject === "monitor";
  const windows = [24, 168, 720];
  const measures = ["upCount", "downCount", "unknownCount", "downMs"];
  const expressions = windows.flatMap(hours => measures.map(name =>
    `COALESCE(SUM(CASE WHEN h.hour>=@start${hours} THEN h.${name} END),0) AS ${name}${hours}`));
  const rows = db.prepare(`SELECT d.id AS deviceId,d.hostname,
    ${monitor ? `m.id AS monitorId,m.name,m.enabled,
      COALESCE(MAX(CASE WHEN h.lastCheckedAt=m.lastCheckAt THEN h.lastResult END),m.lastResult) AS lastResult,m.lastCheckAt` :
      "d.status AS lastResult,MAX(h.lastCheckedAt) AS lastCheckAt"},
    ${expressions.join(",")}
    FROM devices d
    ${monitor ? "JOIN deviceMonitors m ON m.deviceId=d.id" : ""}
    LEFT JOIN ${subject}Availability h ON h.labId=d.labId AND h.${subject}Id=${monitor ? "m.id" : "d.id"}
      AND h.hour>=@start720
    WHERE d.labId=@labId AND (@deviceId IS NULL OR d.id=@deviceId)
      ${monitor ? "AND (@monitorId IS NULL OR m.id=@monitorId)" : ""}
    GROUP BY ${monitor ? "m.id" : "d.id"}
    ORDER BY d.hostname${monitor ? ",m.name" : ""}`)
    .all({ ...filter, ...Object.fromEntries(windows.map(hours => ["start" + hours, bucket(now - (hours - 1) * HOUR)])) }) as Record<string, number | string | null>[];
  return rows.map(row => {
    const stats = windows.map(hours => {
      const [up, down, unknown, downMs] = measures.map(key => Number(row[key + hours]));
      return { hours, uptime: up + down ? Math.round(up * 10000 / (up + down)) / 100 : null,
        up, down, unknown, downMs };
    });
    return { deviceId: row.deviceId, hostname: row.hostname, monitorId: row.monitorId, name: row.name,
      enabled: monitor ? Boolean(row.enabled) : undefined, lastCheckAt: row.lastCheckAt, lastResult: row.lastResult, stats };
  });
}

export function availabilityHistory(filter: HistoryFilter, now = Date.now()) {
  const events = db.prepare(`SELECT * FROM availabilityEvents WHERE labId=@labId
      AND (@before IS NULL OR sequence<@before)
      AND (@deviceId IS NULL OR deviceId=@deviceId) AND (@monitorId IS NULL OR monitorId=@monitorId)
      ORDER BY sequence DESC LIMIT 101`).all(filter) as { sequence: number }[];
  const presence = db.prepare(`SELECT * FROM discoveryPresence WHERE labId=@labId
    AND (@deviceId IS NULL OR deviceId=@deviceId) ORDER BY lastSeen DESC LIMIT 500`).all(filter);
  const maintenance = db.prepare(`SELECT deviceId,startsAt,endsAt FROM availabilityMaintenance WHERE labId=@labId
    AND (@deviceId IS NULL OR deviceId=@deviceId) AND endsAt>@now`).all({ ...filter, now: iso(now) });
  return { policy: availabilityPolicy(filter.labId), maintenance, events: events.slice(0,100),
    next: events.length > 100 ? events[99].sequence : null, presence,
    monitors: totals("monitor", filter, now), devices: totals("device", filter, now) };
}
