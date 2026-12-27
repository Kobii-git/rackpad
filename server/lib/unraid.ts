import { requestPinnedUrlWithBody } from "./net-guard.js";
import { storageEndpoint, storageSnapshot, type StorageSnapshot } from "./storage-observation-model.js";
import { ValidationError } from "./validation.js";
import { z } from "zod";

const arrayDisk = z.object({
  id: z.string().min(1), name: z.string().nullish(), device: z.string().nullish(),
  size: z.union([z.string().regex(/^\d+$/), z.number().nonnegative()]).nullish(),
  temp: z.number().nullish(), status: z.string().nullish(),
});
const inventory = z.object({
  info: z.object({ os: z.object({ hostname: z.string() }), versions: z.object({ core: z.object({ unraid: z.string() }) }) }),
  array: z.object({
    state: z.string(), disks: z.array(arrayDisk), parities: z.array(arrayDisk), caches: z.array(arrayDisk),
    parityCheckStatus: z.object({ date: z.string().nullable(), status: z.string(), errors: z.number().nullable() }),
  }),
  disks: z.array(z.object({ device: z.string(), name: z.string(), size: z.number(), serialNum: z.string(),
    smartStatus: z.string(), temperature: z.number().nullable() })),
});

const query = `query RackpadStorage {
  info { os { hostname } versions { core { unraid } } }
  array {
    state parityCheckStatus { date status errors }
    disks { ...Bay } parities { ...Bay } caches { ...Bay }
  }
  disks { device name size serialNum smartStatus temperature }
}
fragment Bay on ArrayDisk { id name device size temp status }`;

const deviceName = (path?: string | null) => path?.replace(/^\/dev\//, "") || null;
type Health = StorageSnapshot["health"];
function combined(states: Health[]): Health {
  if (states.includes("failed")) return "failed";
  if (states.includes("degraded")) return "degraded";
  return !states.length || states.includes("unknown") ? "unknown" : "healthy";
}

export function mapUnraid(value: unknown): StorageSnapshot {
  const { info, array, disks: hardware } = inventory.parse(value);
  const disks: StorageSnapshot["disks"] = [];
  const pools = new Map<string, typeof disks>();
  for (const [role, rows] of [["data", array.disks], ["parity", array.parities], ["cache", array.caches]] as const) {
    for (const row of rows) {
      if (row.status === "DISK_NP" && !row.device) continue;
      const device = deviceName(row.device);
      const matches = device ? hardware.filter(entry => deviceName(entry.device) === device) : [];
      if (matches.length !== (device ? 1 : 0) && row.status === "DISK_OK") throw new Error("Incomplete disk list.");
      const disk = matches.length === 1 ? matches[0] : undefined;
      const serial = disk?.serialNum.trim() || null;
      const smart = disk?.smartStatus || "UNKNOWN";
      const failed = /FAILED|FAILING|BAD/.test(smart) || /MISSING|DSBL|INVALID|WRONG/.test(row.status ?? "");
      const health: Health = failed ? "failed" : row.status !== "DISK_OK" ? "degraded" : smart === "OK" ? "healthy" : "unknown";
      const bay = row.name || row.id;
      const record = {
        key: serial && hardware.filter(h => h.serialNum.trim() === serial).length === 1 ? "serial:" + serial : "bay:" + bay,
        bay, role, device, health, model: disk?.name.trim() || null, serial,
        capacityBytes: disk?.size ?? (row.size == null ? null : Number(row.size) * 1024),
        smart, state: row.status ?? "UNKNOWN", temperatureC: row.temp ?? disk?.temperature ?? null,
      };
      disks.push(record);
      const group = role === "cache" ? bay.replace(/\d+$/, "") || bay : "Array";
      const entries = pools.get(group) ?? [];
      entries.push(record);
      pools.set(group, entries);
    }
  }
  const parity = array.parityCheckStatus;
  const problem = parity.status === "FAILED" || !!parity.errors;
  const groups = [...pools].map(([name, members]) => ({
    name, disks: members.map(d => d.key), datasets: [], health: combined(members.map(d => d.health)),
  }));
  return storageSnapshot.parse({
    host: info.os.hostname, version: info.versions.core.unraid, state: array.state,
    health: combined([problem || array.state !== "STARTED" ? "degraded" : "healthy", ...groups.map(g => g.health)]),
    parity: { checkedAt: parity.date, state: parity.status, errors: parity.errors }, disks, pools: groups,
  });
}

export async function readUnraid(endpoint: string, key: string) {
  try {
    const response = await requestPinnedUrlWithBody(new URL(storageEndpoint(endpoint)), {
      method: "POST", body: JSON.stringify({ query }), headers: { "content-type": "application/json", "x-api-key": key },
      timeoutMs: 15000, deadlineMs: Date.now() + 15000, maxResponseBytes: 2 * 1024 * 1024,
      rejectUnauthorized: true, maxRedirects: 0,
    });
    if (response.statusCode !== 200) throw new Error();
    const payload = JSON.parse(response.bodyText);
    if (payload.errors?.length || !payload.data) throw new Error();
    const snapshot = mapUnraid(payload.data);
    if (JSON.stringify(snapshot).includes(key)) throw new Error();
    return snapshot;
  } catch {
    throw new ValidationError("Unraid inventory unavailable or incomplete. Check access, TLS and array status.", 502);
  }
}
