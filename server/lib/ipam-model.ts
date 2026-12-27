import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import ipaddr from "ipaddr.js";
import { z } from "zod/v4";
import { ValidationError } from "./validation.js";

const id = z.string().trim().min(1).max(120).refine(value => !/\p{Cc}/u.test(value));
const domain = z.string().trim().max(254).transform(value => value.toLowerCase().replace(/\.$/, ""))
  .refine(name => name.length <= 253 && name.split(".").every(part => /^[a-z0-9_][a-z0-9_-]{0,62}$/.test(part)));
const timestamp = z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString()).pipe(z.iso.datetime({ precision: 3 }));
export const sourceName = z.string().trim().min(1).max(200).refine(value => !/\p{Cc}/u.test(value));
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function ipv6Address(value: string) {
  if (!isIPv6(value) || value.includes("%")) throw new ValidationError("Invalid IPv6 address.", 422);
  const addr = ipaddr.IPv6.parse(value);
  if (addr.isIPv4MappedAddress() || ["unspecified", "multicast"].includes(addr.range())) {
    throw new ValidationError("Expected a unicast IPv6 address.", 422);
  }
  return addr.toRFC5952String();
}

export function ipv6Prefix(value: string) {
  const [address, prefix, ...extra] = value.split("/");
  if (!isIPv6(address) || address.includes("%") || extra.length || !/^(0|[1-9]\d{0,2})$/.test(prefix) ||
      Number(prefix) > 128 || ipaddr.IPv6.parse(address).isIPv4MappedAddress()) {
    throw new ValidationError("Invalid IPv6 prefix.", 422);
  }
  const network = ipaddr.IPv6.networkAddressFromCIDR(value);
  if (network.range() === "multicast") throw new ValidationError("Expected a unicast IPv6 prefix.", 422);
  return network.toRFC5952String() + "/" + prefix;
}

export function ipv6Scope(value: string) {
  const address = ipaddr.IPv6.parse(value);
  switch (address.range()) {
    case "linkLocal": return "link-local";
    case "uniqueLocal": return "unique-local";
    case "loopback": return "loopback";
    default: return "global";
  }
}

export function overlapsV6(left: string, right: string) {
  const [a, bits] = ipaddr.IPv6.parseCIDR(left);
  const [b, otherBits] = ipaddr.IPv6.parseCIDR(right);
  return a.match(b, Math.min(bits, otherBits));
}

export function containsV6(prefix: string, address: string) {
  return isIPv6(address) && ipaddr.IPv6.parse(address).match(ipaddr.IPv6.parseCIDR(prefix));
}

export const prefixInput = z.strictObject({
  id: id.optional(), labId: id, name: sourceName, cidr: z.string().trim().max(64), vlanId: id.nullable().default(null),
});
export const addressInput = z.strictObject({
  id: id.optional(), labId: id, prefixId: id, deviceId: id, ipAddress: z.string().trim().max(64),
  hostname: domain.nullable().default(null),
});

const dhcp = z.strictObject({
  kind: z.enum(["dhcp.lease", "dhcp.reservation"]), subjectId: id,
  value: z.strictObject({
    ipAddress: z.string().trim().max(64),
    macAddress: z.string().trim().toLowerCase().transform(value => value.replaceAll("-", ":"))
      .refine(value => /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(value) &&
        value !== "00:00:00:00:00:00" && !(parseInt(value.slice(0, 2), 16) & 1)),
    hostname: domain.nullish(),
    vlanNumber: z.int().min(1).max(4094).optional(),
    ssid: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}]+$/u).optional(),
    expiresAt: timestamp.nullish(),
    state: z.enum(["active","bound","offered","expired","released","declined","reserved"]).optional(),
  }),
});
const dns = z.strictObject({
  kind: z.literal("dns.record"),
  value: z.strictObject({ type: z.enum(["A", "AAAA", "CNAME", "PTR"]), name: domain, value: z.string().trim().min(1).max(254) }),
});
export const evidence = z.union([dhcp, dns]);
export type Evidence = z.output<typeof evidence>;
export const importInput = z.strictObject({
  labId: id, source: sourceName, observedAt: timestamp,
  records: z.array(evidence).max(2000), authoritativeSubnetIds: z.array(id).max(100).optional(),
  completeDns: z.boolean().optional(),
});

export function ptrAddress(owner: string) {
  if (isIPv4(owner) || isIPv6(owner)) return owner;
  const parts = owner.split(".");
  const suffix = parts.splice(-2).join(".");
  if (suffix === "in-addr.arpa" && parts.length === 4) {
    const value = parts.reverse().join(".");
    if (isIPv4(value)) return value;
  }
  if (suffix === "ip6.arpa" && parts.length === 32 && parts.every(n => /^[0-9a-f]$/.test(n))) {
    return ipv6Address(parts.reverse().join("").match(/.{4}/g)!.join(":"));
  }
  throw new ValidationError("Invalid reverse DNS owner.", 422);
}

export function normalizeEvidence(record: Evidence): Evidence {
  if (record.kind !== "dns.record") {
    const ip = record.value.ipAddress;
    return { ...record, value: { ...record.value, ipAddress: isIPv4(ip) ? ip : ipv6Address(ip) } };
  }
  const { type, name, value } = record.value;
  if (type === "A" && !isIPv4(value)) throw new ValidationError("Invalid DNS A record.", 422);
  if (type === "PTR") ptrAddress(name);
  const target = type === "A" ? value : type === "AAAA" ? ipv6Address(value) : domain.safeParse(value).data;
  if (!target) throw new ValidationError("Invalid DNS target.", 422);
  return { kind: record.kind, value: { type, name, value: target } };
}

export function identityOf(record: Evidence) {
  return record.kind === "dns.record" ? digest(record) :
    digest([record.kind, record.subjectId, record.value.ipAddress]);
}
