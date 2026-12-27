import { normalizeOid, snmpGetNext, type SnmpSession } from "./snmp.js";

// Fixed columns of LLDP-MIB, CISCO-CDP-MIB, BRIDGE-MIB and Q-BRIDGE-MIB.
// Walk only the explicitly selected switch. Never follow a neighbor address.
export const TOPOLOGY_COLUMNS = {
  localName: "1.0.8802.1.1.2.1.3.7.1.3",
  lldpName: "1.0.8802.1.1.2.1.4.1.1.9",
  lldpPort: "1.0.8802.1.1.2.1.4.1.1.7",
  cdpDevice: "1.3.6.1.4.1.9.9.23.1.2.1.1.6",
  cdpPort: "1.3.6.1.4.1.9.9.23.1.2.1.1.7",
  bridgeIfIndex: "1.3.6.1.2.1.17.1.4.1.2",
  fdbPort: "1.3.6.1.2.1.17.4.3.1.2",
  fdbStatus: "1.3.6.1.2.1.17.4.3.1.3",
  vlanFdbPort: "1.3.6.1.2.1.17.7.1.2.2.1.2",
  vlanFdbStatus: "1.3.6.1.2.1.17.7.1.2.2.1.3",
} as const;

type Column = keyof typeof TOPOLOGY_COLUMNS;
export type Tables = Partial<Record<Column, Map<string, string>>>;
export type Source = "LLDP" | "CDP" | "FDB";

export async function readSwitchTables(session: SnmpSession, next = snmpGetNext): Promise<Tables> {
  const deadline = Date.now() + 12_000;
  async function column(key: Column) {
    const root = TOPOLOGY_COLUMNS[key];
    let cursor: string = root;
    const rows = new Map<string, string>();
    while (Date.now() < deadline && rows.size <= 512) {
      const response = await next(session, cursor);
      if (response.kind !== "value") return rows;
      const oid = normalizeOid(response.oid);
      if (!oid.startsWith(root + ".")) return rows;
      const suffix = oid.slice(root.length + 1);
      if (rows.has(suffix) || !/^\d+(?:\.\d+)*$/.test(suffix) || suffix.length > 160 || response.value.length > 255) break;
      rows.set(suffix, response.value.trim());
      cursor = oid;
    }
    // A truncated forwarding table can make a shared interface look unique.
    throw new Error("Incomplete switch inventory");
  }

  const result: Tables = {};
  const keys = Object.keys(TOPOLOGY_COLUMNS) as Column[];
  for (let i = 0; i < keys.length; i += 3) {
    await Promise.all(keys.slice(i, i + 3).map(async key => {
      try { result[key] = await column(key); }
      catch { /* A missing column marks this protocol unavailable. */ }
    }));
  }
  return result;
}

export type InventoryPort = {
  id: string; deviceId: string; name: string; snmpIfIndex: number | null;
  macAddress: string | null; eligible: number;
};
export type InventoryDevice = {
  id: string; hostname: string; macAddress: string | null; wireless: number; virtual: number;
};
export type Evidence = {
  fromPortId: string; peerDeviceId: string; peerPortId: string | null; source: Source;
};

function normalized(value?: string) {
  return value?.trim().toLowerCase() || null;
}

function mac(value: string | null) {
  const key = value?.replace(/[:.-]/g, "").toLowerCase();
  if (!key || !/^[0-9a-f]{12}$/.test(key) || key === "000000000000" || (parseInt(key.slice(0, 2), 16) & 1)) return null;
  return key;
}

function uniqueIndex<T>(rows: T[], key: (row: T) => string | null) {
  const result = new Map<string, T | null>();
  for (const row of rows) {
    const name = key(row);
    if (name) result.set(name, result.has(name) ? null : row);
  }
  return result;
}

function learnedMacs(tables: Tables) {
  const byIndex = new Map<string, Set<string>>();
  const owners = new Map<string, Set<string>>();
  for (const [ports, states, length] of [
    [tables.fdbPort, tables.fdbStatus, 6],
    [tables.vlanFdbPort, tables.vlanFdbStatus, 7],
  ] as const) {
    if (!ports || !states || states.size !== ports.size) return [];
    for (const [key, bridgePort] of ports) {
      const parts = key.split(".").map(Number);
      const state = states.get(key);
      if (!state || parts.length !== length || parts.slice(-6).some(n => !Number.isInteger(n) || n < 0 || n > 255)) return [];
      if (state !== "3" || bridgePort === "0") continue; // learned(3), never self or management records
      const index = tables.bridgeIfIndex?.get(bridgePort);
      const address = mac(parts.slice(-6).map(n => n.toString(16).padStart(2, "0")).join(""));
      if (!address || !index) continue;
      const addresses = byIndex.get(index) ?? new Set();
      addresses.add(address);
      byIndex.set(index, addresses);
      const portsSeen = owners.get(address) ?? new Set();
      portsSeen.add(index);
      owners.set(address, portsSeen);
    }
  }
  return [...byIndex].flatMap(([index, set]) => {
    const [address] = set;
    return set.size === 1 && owners.get(address)?.size === 1 ? [{ index, address }] : [];
  });
}

export function matchSwitchEvidence(
  deviceId: string, tables: Tables, devices: InventoryDevice[], ports: InventoryPort[],
) {
  const hosts = uniqueIndex(devices, d => normalized(d.hostname));
  const deviceIds = new Map(devices.map(d => [d.id, d]));
  const local = ports.filter(p => p.deviceId === deviceId);
  const ifIndexes = uniqueIndex(local, p => p.snmpIfIndex && p.snmpIfIndex > 0 ? String(p.snmpIfIndex) : null);
  const names = uniqueIndex(ports, p => JSON.stringify([p.deviceId, normalized(p.name)]));
  const named = (id: string, value?: string) => names.get(JSON.stringify([id, normalized(value)]));
  const matches = new Map<string, Evidence>();

  function add(source: Source, from: InventoryPort | null | undefined, peer?: InventoryDevice | null,
    port?: InventoryPort | null) {
    if (!from?.eligible || !peer || peer.virtual || peer.id === from.deviceId || (port && !port.eligible) ||
        (!port && source !== "FDB") || (source === "FDB" && peer.wireless)) return;
    const entry = { source, fromPortId: from.id, peerDeviceId: peer.id, peerPortId: port?.id ?? null };
    matches.set(JSON.stringify(entry), entry);
  }

  // LLDP's local port number is not necessarily an IF-MIB ifIndex. Resolve
  // it through lldpLocPortId. CDP's first cache index is the local ifIndex.
  for (const [key, name] of tables.lldpName ?? []) {
    const parts = key.split(".");
    const peer = hosts.get(normalized(name) ?? "");
    if (parts.length !== 3 || !peer) continue;
    add("LLDP", named(deviceId, tables.localName?.get(parts[1])), peer, named(peer.id, tables.lldpPort?.get(key)));
  }
  for (const [key, name] of tables.cdpDevice ?? []) {
    const parts = key.split(".");
    const peer = hosts.get(normalized(name) ?? "");
    if (parts.length !== 2 || !peer) continue;
    add("CDP", ifIndexes.get(parts[0]), peer, named(peer.id, tables.cdpPort?.get(key)));
  }

  const portByMac = uniqueIndex(ports, p => mac(p.macAddress));
  const deviceByMac = uniqueIndex(devices, d => mac(d.macAddress));
  for (const { index, address } of learnedMacs(tables)) {
    const localPort = ifIndexes.get(index);
    if (!localPort || [...matches.values()].some(m => m.fromPortId === localPort.id)) continue;
    const port = portByMac.get(address), device = deviceByMac.get(address);
    if (port === null || device === null || (port && device && port.deviceId !== device.id)) continue;
    // A device MAC does not identify its physical port. The operator must
    // supply the missing endpoint before confirming a cable.
    add("FDB", localPort, port ? deviceIds.get(port.deviceId) : device, port);
  }
  return [...matches.values()];
}
