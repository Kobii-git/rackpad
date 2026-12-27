import { isIP } from "node:net";
import { asObject, ValidationError } from "./validation.js";

export interface InventoryOptions {
  allow: string[];
  ignore: string[];
  observeNetwork: boolean;
}
export interface NetworkObservations {
  addresses: string[];
  ports: string[];
}

function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : {};
}

export function readContainerNetwork(row: Record<string, unknown>): NetworkObservations {
  const addresses = new Set<string>();
  const ports = new Set<string>();
  const networks = record(record(row.NetworkSettings).Networks ?? row.networks);
  for (const entry of Object.values(networks)) {
    const net = record(entry);
    for (const address of [net.IPAddress, net.ipAddress, net.GlobalIPv6Address, net.globalIPv6Address]) {
      if (addresses.size < 64 && typeof address === "string" && address.length <= 45 && isIP(address)) addresses.add(address);
    }
  }
  const mappings = row.Ports ?? row.ports;
  if (Array.isArray(mappings)) {
    for (const mapping of mappings) {
      const { PrivatePort: inside, PublicPort: outside, Type: protocol } = record(mapping);
      if (!validPort(inside) || !validPort(outside) || typeof protocol !== "string" ||
          !["tcp", "udp", "sctp"].includes(protocol)) continue;
      ports.add(outside + ":" + inside + "/" + protocol);
      if (ports.size === 64) break;
    }
  }
  return { addresses: [...addresses], ports: [...ports] };
}

function stringList(value: unknown, valid: (entry: string) => boolean): string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some(item => typeof item !== "string" || !valid(item))) {
    throw new ValidationError("Invalid Docker inventory list. Use at most 64 valid entries.");
  }
  return [...new Set<string>(value)];
}

export function parseInventoryOptions(value: unknown): InventoryOptions {
  const row = asObject(value);
  if (typeof row.observeNetwork !== "boolean" || Object.keys(row).some(k => !["allow", "ignore", "observeNetwork"].includes(k))) {
    throw new ValidationError("Expected Docker allow, ignore and observeNetwork options.");
  }
  const valid = (entry: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\*?$/.test(entry);
  return { allow: stringList(row.allow, valid), ignore: stringList(row.ignore, valid), observeNetwork: row.observeNetwork };
}

function decode(value: unknown) {
  if (typeof value === "string" && value.length <= 20000) {
    try { return JSON.parse(value) as unknown; } catch { /* invalid stored data */ }
  }
  throw new ValidationError("Invalid Docker inventory data.");
}

export function storedInventoryOptions(value: unknown): InventoryOptions {
  return value == null ? { allow: [], ignore: [], observeNetwork: false } : parseInventoryOptions(decode(value));
}

export function storedNetwork(value: unknown): NetworkObservations {
  const row = asObject(decode(value));
  if (Object.keys(row).some(k => !["addresses", "ports"].includes(k))) throw new ValidationError("Invalid Docker observations.");
  return {
    addresses: stringList(row.addresses, entry => entry.length <= 45 && !!isIP(entry)),
    ports: stringList(row.ports, entry => {
      const pair = /^(\d{1,5}):(\d{1,5})\/(tcp|udp|sctp)$/.exec(entry);
      return !!pair && validPort(Number(pair[1])) && validPort(Number(pair[2]));
    }),
  };
}

export function includedContainer(options: InventoryOptions, name: string) {
  const matches = (entry: string) => entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : entry === name;
  return !options.ignore.some(matches) && (!options.allow.length || options.allow.some(matches));
}
