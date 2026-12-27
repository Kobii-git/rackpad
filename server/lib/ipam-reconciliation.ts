import { db } from "../db.js";
import { availabilityPolicy } from "./availability.js";
import { digest, ipv6Scope, ptrAddress, type Evidence } from "./ipam-model.js";

type Plan = {
  id: string; subnetId: string; ipAddress: string; deviceId: string | null;
  hostname: string | null; macAddress: string | null; allocationMode: string;
};
type Seen = {
  source: string; record: Evidence; firstSeen: string; lastSeen: string; retiredAt: string | null;
};
type Status = "matched" | "missing" | "conflict" | "unplanned" | "stale";
type Difference = {
  status: Status; issueKey: string; expected: string | null; ipAddress: string | null;
  plan: Plan | null; observation: Seen | null; kind: Evidence["kind"] | "assignment";
};
type Prefix = { id: string; labId: string; name: string; cidr: string; vlanId: string | null };
type Address = { id: string; labId: string; deviceId: string; prefixId: string; ipAddress: string; hostname: string | null };

export function deviceAddresses(labId: string, deviceId: string | null = null) {
  const addresses = db.prepare(`SELECT a.* FROM ipv6Addresses a
    JOIN devices d ON d.id=a.deviceId AND d.labId=a.labId
    JOIN ipv6Prefixes p ON p.id=a.prefixId AND p.labId=a.labId
    WHERE a.labId=? AND (? IS NULL OR a.deviceId=?) ORDER BY a.ipAddress`).all(labId,deviceId,deviceId) as Address[];
  return addresses.map(row => ({ ...row, scope: ipv6Scope(row.ipAddress) }));
}

function planned(labId: string) {
  return db.prepare(`SELECT a.id,a.subnetId,a.ipAddress,d.id AS deviceId,
        coalesce(nullif(a.hostname,''),d.hostname) AS hostname,
        coalesce(CASE WHEN p.deviceId=d.id THEN p.macAddress END,d.macAddress) AS macAddress,
        coalesce(a.allocationMode,'static') AS allocationMode
      FROM ipAssignments a JOIN subnets s ON a.subnetId=s.id
      LEFT JOIN ports p ON p.id=a.portId
      LEFT JOIN devices d ON d.id=coalesce(a.deviceId,a.vmId,a.containerId,p.deviceId) AND d.labId=s.labId
      WHERE s.labId=?
    UNION ALL
      SELECT a.id,a.prefixId,a.ipAddress,d.id,coalesce(a.hostname,d.hostname),d.macAddress,'static'
      FROM ipv6Addresses a JOIN devices d ON d.id=a.deviceId AND d.labId=a.labId
      JOIN ipv6Prefixes p ON p.id=a.prefixId AND p.labId=a.labId WHERE a.labId=?
    ORDER BY 3,1`).all(labId,labId) as Plan[];
}

function normalizeName(value: string) {
  return value.trim().toLowerCase().replace(/\.$/, "");
}
function sameName(left: string, right: string) {
  const a = normalizeName(left);
  const b = normalizeName(right);
  return a === b || (!a.includes(".") && b.startsWith(a + ".")) || (!b.includes(".") && a.startsWith(b + "."));
}
function normalizeMac(mac: string) { return mac.toLowerCase().replace(/[^0-9a-f]/g, ""); }

function stale(seen: Seen, now: string) {
  const item = seen.record;
  if (item.kind !== "dns.record" && item.value.expiresAt && item.value.expiresAt <= now) return true;
  if (item.kind === "dhcp.lease" && ["expired","released","declined"].includes(item.value.state ?? "")) return true;
  return Date.parse(now) - Date.parse(seen.lastSeen) > 86_400_000;
}

// Follow aliases only within their own zone export. Keep several address
// records for dual-stack names, reject cycles and bound traversal and fan-out.
function dnsIndex(observations: Seen[]) {
  const names = new Map<string, Set<string>>();
  const aliases = new Map<string, Set<string>>();
  const key = (source: string, name: string) => JSON.stringify([source,name]);
  for (const { source, record } of observations) {
    if (record.kind !== "dns.record" || record.value.type === "PTR") continue;
    const index = record.value.type === "CNAME" ? aliases : names;
    const owner = key(source, record.value.name);
    if (!index.has(owner)) index.set(owner, new Set());
    index.get(owner)!.add(record.value.value);
  }
  return (source: string, name: string) => {
    const visited = new Set<string>();
    while (visited.size < 16) {
      const owner = key(source, name);
      const targets = aliases.get(owner);
      const ips = names.get(owner);
      if (!targets) return { ips, name, invalid: false };
      if (visited.has(owner) || ips || targets.size !== 1) break;
      visited.add(owner);
      name = targets.values().next().value!;
    }
    return { ips: undefined, name, invalid: true };
  };
}

export function reconcileIpam(labId: string) {
  const now = new Date().toISOString();
  const policy = availabilityPolicy(labId);
  const cutoff = new Date(Date.parse(now) - policy.retentionDays * 86_400_000).toISOString();
  const entries = db.prepare(`SELECT source,record,firstSeen,lastSeen,retiredAt FROM ipamObservations
    WHERE labId=? AND lastSeen>=? ORDER BY lastSeen DESC,id`).all(labId,cutoff) as (Omit<Seen,"record"> & { record: string })[];
  const all = entries.map(row => ({ ...row, record: JSON.parse(row.record) as Evidence }));
  const observations = all.filter(row => !row.retiredAt);
  const resolve = dnsIndex(observations);
  const plans = planned(labId);
  const byAddress = new Map<string, Plan[]>();
  const byName = new Set<string>();
  const byMac = new Set<string>();
  for (const plan of plans) {
    if (!byAddress.has(plan.ipAddress)) byAddress.set(plan.ipAddress, []);
    byAddress.get(plan.ipAddress)!.push(plan);
    if (plan.hostname) byName.add(normalizeName(plan.hostname));
    if (plan.macAddress) byMac.add(normalizeMac(plan.macAddress));
  }
  const exceptions = db.prepare("SELECT issueKey,reason,createdAt FROM ipamExceptions WHERE labId=? ORDER BY createdAt DESC")
    .all(labId) as { issueKey: string; reason: string; createdAt: string }[];
  const reasons = new Map(exceptions.map(row => [row.issueKey, row.reason]));
  const seenKinds = new Map<Plan, Set<string>>();
  const rows: Difference[] = [];
  function add(plan: Plan | null, ipAddress: string | null, kind: Difference["kind"], status: Status, observation: Seen | null) {
    const issueKey = digest([plan, ipAddress, kind, status, observation?.source, observation?.record]);
    rows.push({ plan, ipAddress, kind, status, observation, issueKey, expected: reasons.get(issueKey) ?? null });
    if (plan && observation) {
      if (!seenKinds.has(plan)) seenKinds.set(plan, new Set());
      seenKinds.get(plan)!.add(kind);
    }
  }
  const macs = new Map<string, Set<string>>();
  const pairs = new Map<string, Set<string>>();
  const addressKey = (item: Exclude<Evidence, { kind: "dns.record" }>) =>
    JSON.stringify([item.subjectId, item.value.ipAddress, normalizeMac(item.value.macAddress)]);
  // A shared target can have thousands of aliases and addresses. Account
  // for all its direct A/AAAA records once without a Cartesian expansion.
  const sharedTargets = new Map<Set<string>, Status>();
  for (const obs of observations) {
    const item = obs.record;
    if (item.kind === "dns.record" || stale(obs, now)) continue;
    const key = addressKey(item);
    if (!pairs.has(key)) pairs.set(key, new Set());
    if (item.kind === "dhcp.reservation" || ["bound", "active"].includes(item.value.state ?? "active")) {
      pairs.get(key)!.add(item.kind);
    }
    if (!macs.has(item.value.ipAddress)) macs.set(item.value.ipAddress, new Set());
    macs.get(item.value.ipAddress)!.add(normalizeMac(item.value.macAddress));
  }

  for (const obs of observations) {
    const item = obs.record;
    let ips: string[];
    const names: string[] = [];
    let mac: string | null = null;
    if (item.kind === "dns.record") {
      const { name, value, type } = item.value;
      if (type === "CNAME") {
        const result = resolve(obs.source, name);
        if (!result.ips?.size) {
          add(null,null,item.kind,result.invalid ? "conflict" : "missing",obs);
          continue;
        }
        if (result.ips.size > 4) {
          let status = sharedTargets.get(result.ips);
          if (!status) {
            status = "unplanned";
            for (const ip of result.ips) {
              const targets = byAddress.get(ip);
              if (!targets?.length) continue;
              if (targets.length > 1 || (targets[0].hostname && !sameName(targets[0].hostname,result.name))) {
                status = "conflict";
                break;
              }
              status = "matched";
            }
            sharedTargets.set(result.ips,status);
          }
          add(null,null,item.kind,stale(obs,now) ? "stale" : status,obs);
          continue;
        }
        names.push(name,result.name);
        ips = [...result.ips];
      } else if (type === "PTR") {
        names.push(value);
        ips = [ptrAddress(name)];
      } else {
        names.push(name);
        ips = [value];
      }
    } else {
      mac = normalizeMac(item.value.macAddress);
      if (item.value.hostname) names.push(item.value.hostname);
      ips = [item.value.ipAddress];
    }
    for (const ip of ips) {
      const matches = byAddress.get(ip) ?? [];
      const plan = (item.kind === "dns.record" ? matches[0] : matches.find(row => row.subnetId === item.subjectId)) ?? null;
      const nameMismatch = plan?.hostname && names.length && !names.some(name => sameName(plan.hostname!,name));
      const macMismatch = plan?.macAddress && mac && normalizeMac(plan.macAddress) !== mac;
      const unexpectedIp = !plan && ((mac && byMac.has(mac)) ||
        names.some(name => byName.has(name) || byName.has(name.split(".")[0])));
      const conflict = matches.length > 1 || nameMismatch || macMismatch || unexpectedIp ||
        (mac && (macs.get(ip)?.size ?? 0) > 1);
      const status = stale(obs,now) ? "stale" : conflict ? "conflict" : plan ? "matched" : "unplanned";
      add(plan,ip,item.kind,status,obs);
      if (item.kind !== "dns.record" && status !== "stale") {
        const records = pairs.get(addressKey(item));
        const other = item.kind === "dhcp.lease" ? "dhcp.reservation" : "dhcp.lease";
        if (records?.has(item.kind) && !records.has(other)) add(plan, ip, other, "missing", obs);
      }
    }
  }
  for (const plan of plans) {
    const seen = seenKinds.get(plan);
    const reservation = plan.allocationMode === "dhcp-reservation";
    if (reservation && !seen?.has("dhcp.reservation")) add(plan,plan.ipAddress,"dhcp.reservation","missing",null);
    if (plan.hostname && !seen?.has("dns.record")) add(plan,plan.ipAddress,"dns.record","missing",null);
    if (!seen && !reservation && !plan.hostname) add(plan,plan.ipAddress,"assignment","missing",null);
  }
  const prefixes = db.prepare("SELECT * FROM ipv6Prefixes WHERE labId=? ORDER BY name,id").all(labId) as Prefix[];
  const visible = new Set(rows.map(row => row.issueKey));
  return { prefixes, addresses: deviceAddresses(labId), rows, history: all.filter(row => row.retiredAt),
    inactiveExceptions: exceptions.filter(row => !visible.has(row.issueKey)),
    retentionDays: policy.retentionDays };
}
