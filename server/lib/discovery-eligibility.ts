import { db } from "../db.js";
import { cidrBounds } from "./ip-cidr.js";

type TechnicalAddress = {
  role: string;
  reason: string;
};

export type TechnicalAddressContext = {
  byIp: Map<string, TechnicalAddress>;
  ranges: Array<TechnicalAddress & { start: number; end: number }>;
};

function ipToInt(ipAddress: string) {
  return (
    ipAddress
      .split(".")
      .reduce((acc, octet) => (acc << 8) + Number.parseInt(octet, 10), 0) >>> 0
  );
}

// Resolve reservations at execution time for manual and scheduled jobs.
// Range-wide tools cannot guarantee exclusion, even at a chunk boundary.
export function discoveryTargets(labId: string, cidr: string, hosts: string[]) {
  const exclusions = db.prepare(`
    SELECT a.ipAddress FROM ipAssignments a JOIN subnets s ON s.id = a.subnetId
    WHERE s.labId = ? AND a.skipDiscovery = 1
  `).all(labId) as Array<{ ipAddress: string }>;
  const { network, broadcast } = cidrBounds(cidr);
  const skipped = new Set(exclusions.map(row => ipToInt(row.ipAddress))
    .filter(address => address >= network && address <= broadcast));
  return {
    allowed: hosts.filter(host => !skipped.has(ipToInt(host))),
    allowRange: skipped.size === 0,
  };
}

function parseStringArray(value: unknown) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
}

function setTechnicalAddress(
  byIp: Map<string, TechnicalAddress>,
  ipAddress: string | null | undefined,
  address: TechnicalAddress,
) {
  const normalizedIp = ipAddress?.trim();
  if (!normalizedIp || byIp.has(normalizedIp)) return;
  byIp.set(normalizedIp, address);
}

export function collectTechnicalAddresses(labId: string): TechnicalAddressContext {
  const byIp = new Map<string, TechnicalAddress>();
  const ranges: TechnicalAddressContext["ranges"] = [];

  const subnets = db
    .prepare(
      `
      SELECT name, gateway, dnsServers
      FROM subnets
      WHERE labId = ?
    `,
    )
    .all(labId) as Array<{
    name: string;
    gateway: string | null;
    dnsServers: string | null;
  }>;

  for (const subnet of subnets) {
    setTechnicalAddress(byIp, subnet.gateway, {
      role: "gateway",
      reason: `${subnet.name} gateway`,
    });
    for (const dnsServer of parseStringArray(subnet.dnsServers)) {
      setTechnicalAddress(byIp, dnsServer, {
        role: "dns",
        reason: `${subnet.name} DNS server`,
      });
    }
  }

  const scopes = db
    .prepare(
      `
      SELECT
        dhcpScopes.name,
        dhcpScopes.gateway,
        dhcpScopes.dnsServers,
        subnets.name AS subnetName
      FROM dhcpScopes
      JOIN subnets ON subnets.id = dhcpScopes.subnetId
      WHERE subnets.labId = ?
    `,
    )
    .all(labId) as Array<{
    name: string;
    gateway: string | null;
    dnsServers: string | null;
    subnetName: string;
  }>;

  for (const scope of scopes) {
    setTechnicalAddress(byIp, scope.gateway, {
      role: "gateway",
      reason: `${scope.subnetName} DHCP gateway`,
    });
    for (const dnsServer of parseStringArray(scope.dnsServers)) {
      setTechnicalAddress(byIp, dnsServer, {
        role: "dns",
        reason: `${scope.subnetName} DNS server`,
      });
    }
  }

  const assignments = db
    .prepare(
      `
      SELECT
        ipAssignments.ipAddress,
        ipAssignments.assignmentType,
        ipAssignments.hostname,
        ipAssignments.description,
        subnets.name AS subnetName
      FROM ipAssignments
      JOIN subnets ON subnets.id = ipAssignments.subnetId
      WHERE subnets.labId = ?
        AND ipAssignments.assignmentType IN ('reserved', 'infrastructure')
    `,
    )
    .all(labId) as Array<{
    ipAddress: string;
    assignmentType: string;
    hostname: string | null;
    description: string | null;
    subnetName: string;
  }>;

  for (const assignment of assignments) {
    setTechnicalAddress(byIp, assignment.ipAddress, {
      role: assignment.assignmentType,
      reason:
        assignment.description ??
        assignment.hostname ??
        `${assignment.subnetName} ${assignment.assignmentType} IP`,
    });
  }

  const zones = db
    .prepare(
      `
      SELECT
        ipZones.kind,
        ipZones.startIp,
        ipZones.endIp,
        ipZones.description,
        subnets.name AS subnetName
      FROM ipZones
      JOIN subnets ON subnets.id = ipZones.subnetId
      WHERE subnets.labId = ?
        AND ipZones.kind IN ('reserved', 'infrastructure')
    `,
    )
    .all(labId) as Array<{
    kind: string;
    startIp: string;
    endIp: string;
    description: string | null;
    subnetName: string;
  }>;

  for (const zone of zones) {
    ranges.push({
      start: ipToInt(zone.startIp),
      end: ipToInt(zone.endIp),
      role: zone.kind,
      reason: zone.description ?? `${zone.subnetName} ${zone.kind} range`,
    });
  }

  return { byIp, ranges };
}

export function technicalAddressForIp(
  ipAddress: string,
  context: TechnicalAddressContext,
) {
  const normalizedIp = ipAddress.trim();
  const direct = context.byIp.get(normalizedIp);
  if (direct) return direct;
  const value = ipToInt(normalizedIp);
  return context.ranges.find(
    (range) => value >= range.start && value <= range.end,
  );
}
