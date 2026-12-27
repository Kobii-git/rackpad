import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { z } from "zod";
import { requestPinnedUrlWithBody } from "../../net-guard.js";
import { normalizeIntegrationBaseUrl } from "../connection-endpoint.js";
import { canonicalMacAddress } from "../device-sync.js";
import { GWN_LIMITS, GwnInventoryLimitError, gwnWireless, type GwnWireless } from "../gwn-model.js";
import { connectionScopeRefs, type IntegrationClient, type IntegrationInventory,
  type IntegrationScope, type IntegrationImportableDevice, type IntegrationWifiSsid } from "../inventory.js";
import type { IntegrationConnectionSecrets } from "../types.js";

// GWN OpenAPI v1.0.0 has POST-based list operations. Keep the outbound
// operation set closed. Never follow redirects, including on the OAuth GET.
type List = "network" | "ap" | "ssid" | "client";
type Row = Record<string, unknown>;
const page = z.object({
  retCode: z.literal(0),
  data: z.object({
    result: z.array(z.record(z.string(), z.unknown())).max(100),
    total: z.int().min(0).max(5000),
    currentPage: z.int().optional(), pageNum: z.int().optional(),
    totalPage: z.int().optional(), pages: z.int().optional(),
  }),
});
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");
const label = (input: unknown) => typeof input === "string" && input.trim() &&
  input.trim().length <= 128 && !/\p{Cc}/u.test(input) ? input.trim() : null;
const mac = (input: unknown) => typeof input === "string" && /^[\da-f:.-]{12,17}$/i.test(input)
  ? canonicalMacAddress(input) : null;
const positive = (input: unknown, max: number) => (typeof input === "number" ||
  (typeof input === "string" && /^\d+$/.test(input))) && Number.isSafeInteger(Number(input)) &&
  Number(input) > 0 && Number(input) <= max ? Number(input) : null;
const vlan = (input: unknown) => positive(input, 4094);
const channel = (input: unknown) => positive(input, 255);
const ipv4 = (input: unknown) => typeof input === "string" && isIPv4(input) ? input : null;
function incomplete(): never { throw new Error("Incomplete GWN inventory."); }

async function session(connection: IntegrationConnectionSecrets) {
  const { authId: appID, authSecret: secretKey } = connection;
  if (!connection.verifyTls || !appID || !secretKey || connection.authKind !== "client-credentials") incomplete();
  const origin = normalizeIntegrationBaseUrl(connection.baseUrl, "gwn");
  const deadlineMs = Date.now() + 30000;
  let remainingBytes = 16 * 1024 * 1024;
  let remainingRequests = 100;
  async function request(url: URL, body?: string, token?: string): Promise<unknown> {
    if (--remainingRequests < 0 || remainingBytes <= 0 || Date.now() >= deadlineMs) incomplete();
    const result = await requestPinnedUrlWithBody(url, {
      deadlineMs, timeoutMs: 8000, maxRedirects: 0, rejectUnauthorized: true,
      maxResponseBytes: Math.min(remainingBytes, 2 * 1024 * 1024),
      method: body ? "POST" : "GET", body,
      headers: token ? { Authorization: "Bearer " + token, "Content-Type": "application/json" } : {},
    });
    remainingBytes -= Buffer.byteLength(result.bodyText);
    if (result.statusCode !== 200 || remainingBytes < 0) incomplete();
    return JSON.parse(result.bodyText);
  }
  const oauth = new URL("/oauth/token", origin);
  oauth.search = new URLSearchParams({ grant_type: "client_credentials", client_id: appID, client_secret: secretKey }).toString();
  const { access_token: token } = z.object({ access_token: z.string().min(1).max(4096) }).parse(await request(oauth));

  const list = async (kind: List, network?: IntegrationScope) => {
    const all: Row[] = [];
    let count: number | undefined;
    for (let pageNum = 1; pageNum <= 50; pageNum++) {
      const body = JSON.stringify({ pageNum, pageSize: 100,
        ...(network ? { networkId: kind === "ap" ? network.id : Number(network.id) } : {}),
        ...(kind === "client" ? { untilNow: 0 } : {}),
      });
      // The vendor excludes the bearer header from the signature. Hash the
      // exact JSON bytes sent and never put the secret in a list URL.
      const timestamp = String(Date.now());
      const signature = sha256(`&appID=${appID}&secretKey=${secretKey}&timestamp=${timestamp}&${sha256(body)}&`);
      const url = new URL(`/oapi/v1.0.0/${kind}/list`, origin);
      url.search = new URLSearchParams({ appID, timestamp, signature }).toString();
      const { data } = page.parse(await request(url, body, token));
      const last = data.totalPage ?? data.pages;
      if ((data.pageNum ?? data.currentPage) !== pageNum || last == null || last > 50 ||
          (count !== undefined && count !== data.total)) incomplete();
      count = data.total;
      for (const row of data.result) {
        if (network && row.networkId != null && String(row.networkId) !== network.id) incomplete();
        for (const field of Object.values(row)) {
          if (typeof field === "string" && (field.includes(token) || field.includes(secretKey))) incomplete();
        }
        all.push(row);
      }
      if (pageNum === last || (pageNum === 1 && !last && !count)) {
        if (all.length !== count) incomplete();
        return all;
      }
      if (!data.result.length || all.length >= count) incomplete();
    }
    return incomplete();
  };

  const networks = (await list("network")).map(row => ({
    id: String(positive(row.id, Number.MAX_SAFE_INTEGER) ?? incomplete()),
    label: label(row.networkName) ?? incomplete(),
  }));
  if (new Set(networks.map(n => n.id)).size !== networks.length) incomplete();
  function selected() {
    const refs = [...new Set(connectionScopeRefs(connection))];
    const result = refs.length ? refs.map(id => networks.find(n => n.id === id) ?? incomplete()) : networks.slice(0, 1);
    if (!result.length || result.length > 25) incomplete();
    return result;
  }
  return { list, networks, selected, controller: new URL(origin).host };
}

async function inventory(connection: IntegrationConnectionSecrets): Promise<IntegrationInventory> {
  const { list, selected } = await session(connection);
  const importableDevices: IntegrationImportableDevice[] = [];
  const wireless: GwnWireless = { clients: [], radios: [] };
  const ssids: IntegrationWifiSsid[] = [];
  const vlans = new Set<number>();
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const scope of selected()) {
    const network = scope.label;
    const names = new Map<string, string>();
    for (const row of await list("ap", scope)) {
      if (importableDevices.length >= GWN_LIMITS.aps) throw new GwnInventoryLimitError();
      const apMac = mac(row.mac) ?? incomplete();
      if (seen.has(apMac)) incomplete();
      seen.add(apMac);
      const name = label(row.name) ?? apMac;
      importableDevices.push({
        providerRecordId: "gwn:ap:" + apMac, name, deviceType: "ap", macAddress: apMac,
        ipAddress: ipv4(row.ip), serial: null, model: label(row.apType), firmware: label(row.versionFirmware),
        online: row.status === 1 ? true : row.status === 0 ? false : null, ports: [],
      });
      wireless.radios.push({ network, apMac, name, channel: channel(row.channel), channel5g: channel(row.channel5g) });
    }
    for (const row of await list("ssid", scope)) {
      const id = String(positive(row.id, Number.MAX_SAFE_INTEGER) ?? incomplete());
      if (ssids.length >= GWN_LIMITS.ssids) throw new GwnInventoryLimitError();
      const name = label(row.ssidName) ?? incomplete();
      if (names.has(id)) incomplete();
      names.set(id, name);
      const vlanNumber = vlan(row.vlanId);
      if (vlanNumber) vlans.add(vlanNumber);
      const modes = ["WEP64", "WEP128", "WPA/WPA2", "WPA2", "Open"];
      ssids.push({ providerRecordId: "gwn:ssid:" + scope.id + ":" + id, name, vlanNumber,
        security: typeof row.securityMode === "number" ? modes[row.securityMode] ?? null : null, hidden: false });
    }
    if (!connection.syncWifi) continue;
    const clients = new Set<string>();
    for (const row of await list("client", scope)) {
      const client = mac(row.clientId);
      const apMac = mac(row.apId);
      const ssid = label(row.ssid) ?? names.get(String(row.ssidId));
      if (!client || !apMac || !ssid) {
        if (!warnings.length) warnings.push("Skipped clients without a usable wireless association.");
        continue;
      }
      const key = client + "/" + apMac + "/" + ssid;
      if (clients.has(key)) continue;
      if (wireless.clients.length >= GWN_LIMITS.clients) throw new GwnInventoryLimitError();
      clients.add(key);
      const vlanNumber = vlan(row.vlanId);
      if (vlanNumber) vlans.add(vlanNumber);
      wireless.clients.push({ network, mac: client, hostname: label(row.name), ipAddress: ipv4(row.ipv4),
        ipv6: typeof row.ipv6 === "string" && isIPv6(row.ipv6) ? row.ipv6 : null,
        ssid, apMac, vlanNumber, channel: channel(row.channel), lastSeen: label(row.lastSeen),
        band: row.channelClass === 2 ? "2.4 GHz" : row.channelClass === 5 ? "5 GHz" : row.channelClass === 6 ? "6 GHz" : null });
    }
  }
  return {
    collection: { vlans: [...vlans].map(vlanNumber => ({ vlanNumber, name: "VLAN " + vlanNumber })),
      subnets: [], dhcpScopes: [] },
    devices: importableDevices.map(({ name, model, macAddress, ipAddress, firmware, online }) =>
      ({ name, model, macAddress, ipAddress, kind: "access-point", detail: firmware,
        status: online === null ? null : online ? "online" : "offline" })),
    importableDevices, warnings,
    wifi: { controllerName: connection.name, vendor: "Grandstream", managementIp: null, ssids },
    gwnWireless: connection.syncWifi ? gwnWireless.parse(wireless) : undefined,
  };
}

async function collect<T>(read: () => Promise<T>) {
  try { return await read(); }
  catch (error) {
    if (error instanceof GwnInventoryLimitError) throw error;
    // Discard the original error. URLs, validation errors and response text
    // can contain credentials and must not be attached as a cause.
  }
  throw new Error("GWN collection failed. Check the HTTPS origin, credentials, selected networks and inventory limits.");
}

export const gwnIntegrationClient: IntegrationClient = {
  provider: "gwn",
  listScopes: connection => collect(async () => (await session(connection)).networks),
  test: connection => collect(async () => {
    const { list, selected, controller } = await session(connection);
    const scopes = selected();
    const aps = await list("ap", scopes[0]);
    return { product: "Grandstream GWN", version: aps.map(ap => label(ap.versionFirmware)).find(Boolean) ?? null,
      summary: { controller, network: scopes[0].label, networks: scopes.length, accessPoints: aps.length } };
  }),
  fetchInventory: connection => collect(() => inventory(connection)),
};
