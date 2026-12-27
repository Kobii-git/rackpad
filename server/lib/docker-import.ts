import http from "node:http";
import { createHash } from "node:crypto";
import { loadIntegrationConnectionSecrets } from "./integrations/connections.js";
import { dockhandSnapshot } from "./integrations/providers/dockhand.js";
import {
  includedContainer, readContainerNetwork, storedInventoryOptions, storedNetwork,
  type InventoryOptions, type NetworkObservations,
} from "./docker-observations.js";
import { isDeepStrictEqual } from "node:util";
import { ValidationError } from "./validation.js";
import { db } from "../db.js";
import { createId } from "./ids.js";
import { parseDockerStack, type DockerStack } from "./docker-stack.js";
import { ensureRoutableHost, requestPinnedUrlWithBody } from "./net-guard.js";
import {
  canEncryptSecrets,
  decryptSecret,
  encryptSecret,
} from "./secret-crypto.js";

export interface DockerContainerPreview {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  stack?: DockerStack;
  network?: NetworkObservations;
}

export interface DockerImportSource {
  id: string;
  labId: string;
  name: string;
  endpoint: string;
  hasToken: boolean;
  enabled: boolean;
  verifyTls: boolean;
  autoImportHostDeviceId: string | null;
  inventoryOptions: InventoryOptions;
  lastSyncAt?: string | null;
  lastSyncStatus?: string | null;
  lastSyncMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DockerImportSourceRow extends Omit<DockerImportSource, "verifyTls" | "inventoryOptions"> {
  inventoryOptions: string | null;
  tokenEnc?: string | null;
  verifyTls?: number | null;
}

const DOCKER_ENDPOINT_RESERVED_MESSAGE =
  "Docker endpoint must be a routable public/LAN host outside reserved ranges.";
const DOCKER_UNIX_PROTOCOL = "unix:";
const DOCKER_SOCKET_PREFIX = "unix://";
const DOCKER_HTTP_TIMEOUT_MS = 10_000;
const DOCKER_HTTP_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DOCKER_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;
const DOCKER_STATES = new Set(["created", "running", "paused", "restarting", "removing", "exited", "dead"]);

export interface DockerContainerLink {
  deviceId: string;
  sourceId: string;
  containerId: string;
  containerName: string;
  image: string;
  state: string;
  status: string;
  lastSyncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DockerStatusSyncResult {
  sources: number;
  updated: number;
  created: number;
  recreated: number;
  skipped: number;
  missing: number;
  failed: number;
  devices: Array<Record<string, unknown>>;
  errors: string[];
}

type DockerHttpJsonFetcher = (
  url: URL,
  headers: Record<string, string>,
  options?: { verifyTls?: boolean },
) => Promise<unknown>;

let dockerHttpJsonFetcher: DockerHttpJsonFetcher = fetchDockerHttpJson;

export function setDockerHttpJsonFetcherForTests(
  fetcher: DockerHttpJsonFetcher | null,
) {
  dockerHttpJsonFetcher = fetcher ?? fetchDockerHttpJson;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function parseDockerHttpEndpoint(endpoint: string) {
  const trimmed = trimTrailingSlashes(endpoint.trim());
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ValidationError(
      "Docker endpoint must be a valid http(s) URL or unix socket endpoint.",
    );
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new ValidationError("Docker endpoint must use http or https.");
  }
  return url;
}

function trimTrailingSlashes(value: string) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function trimLeadingSlashes(value: string) {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 47) start += 1;
  return value.slice(start);
}

function normalizeDockerPath(pathname: string, label: string) {
  const parts = trimLeadingSlashes(pathname)
    .split("/")
    .filter((part) => part.length > 0);
  const normalized: string[] = [];
  for (const part of parts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw new ValidationError(`${label} contains an invalid path segment.`);
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("\0") ||
      decoded.includes("/")
    ) {
      throw new ValidationError(`${label} contains an invalid path segment.`);
    }
    normalized.push(part);
  }
  return normalized.length > 0 ? `/${normalized.join("/")}` : "";
}

function joinDockerApiPath(basePath: string, apiPath: string) {
  const base = normalizeDockerPath(basePath, "Docker endpoint path");
  const next = normalizeDockerPath(apiPath, "Docker API path");
  return `${base}${next}` || "/";
}

export function normalizeDockerSocketEndpoint(endpoint: string) {
  const trimmed = endpoint.trim();
  if (!trimmed.startsWith(DOCKER_SOCKET_PREFIX)) {
    throw new ValidationError(
      "Docker socket endpoint must use unix:///absolute/path.sock.",
    );
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ValidationError(
      "Docker socket endpoint must use unix:///absolute/path.sock.",
    );
  }

  if (
    url.protocol !== DOCKER_UNIX_PROTOCOL ||
    url.host ||
    url.search ||
    url.hash
  ) {
    throw new ValidationError(
      "Docker socket endpoint must use unix:///absolute/path.sock.",
    );
  }

  const socketPath = decodeURIComponent(url.pathname);
  if (
    !socketPath.startsWith("/") ||
    socketPath.includes("\0") ||
    socketPath === "/"
  ) {
    throw new ValidationError(
      "Docker socket endpoint must use an absolute socket path.",
    );
  }

  return {
    endpoint: `${DOCKER_SOCKET_PREFIX}${socketPath}`,
    socketPath,
  };
}

function isDockerSocketEndpoint(endpoint: string) {
  return endpoint.trim().startsWith(DOCKER_SOCKET_PREFIX);
}

async function normalizeDockerEndpointForRequest(endpoint: string) {
  if (isDockerSocketEndpoint(endpoint)) {
    return {
      kind: "socket" as const,
      ...normalizeDockerSocketEndpoint(endpoint),
    };
  }

  const url = parseDockerHttpEndpoint(endpoint);
  await ensureRoutableHost(url, DOCKER_ENDPOINT_RESERVED_MESSAGE);
  return {
    kind: "http" as const,
    url,
  };
}

export async function normalizeDockerEndpoint(endpoint: string) {
  const url = parseDockerHttpEndpoint(endpoint);
  await ensureRoutableHost(url, DOCKER_ENDPOINT_RESERVED_MESSAGE);
  return url;
}

export async function normalizeDockerEndpointText(endpoint: string) {
  const normalized = await normalizeDockerEndpointForRequest(endpoint);
  if (normalized.kind === "socket") return normalized.endpoint;

  const url = normalized.url;
  url.hash = "";
  url.search = "";
  return trimTrailingSlashes(url.toString());
}

function normalizeDockerEndpointTextForStorage(endpoint: string) {
  if (isDockerSocketEndpoint(endpoint)) {
    return normalizeDockerSocketEndpoint(endpoint).endpoint;
  }

  const url = parseDockerHttpEndpoint(endpoint);
  url.hash = "";
  url.search = "";
  return trimTrailingSlashes(url.toString());
}

export async function buildDockerApiUrl(endpoint: string, apiPath: string) {
  const url = await normalizeDockerEndpoint(endpoint);
  url.pathname = joinDockerApiPath(url.pathname, apiPath);
  url.search = "";
  url.hash = "";
  return url;
}

export function parseDockerContainersJson(
  data: unknown,
  observeNetwork = false,
): DockerContainerPreview[] {
  if (!Array.isArray(data)) {
    throw new ValidationError("Docker API response must be a JSON array.");
  }

  const seenIds = new Set<string>();
  return data.map((entry, index) => {
    const row = asRecord(entry, `containers[${index}]`);
    const rawId = row.Id ?? row.ID ?? row.id;
    const id = typeof rawId === "string" ? rawId.trim() : "";
    const names = Array.isArray(row.Names) ? row.Names : [];
    const reportedName = row.Name ?? row.name;
    const canonicalNames = new Set([...names, reportedName].flatMap(name => {
      const label = typeof name === "string" ? name.trim().replace(/^\//, "") : "";
      return DOCKER_CONTAINER_NAME.test(label) ? [label] : [];
    }));
    const name = canonicalNames.size === 1 ? [...canonicalNames][0] : id;
    const rawImage = row.Image ?? row.image;
    const image = typeof rawImage === "string" ? rawImage.trim() : "";
    const rawState = row.State ?? row.state;
    const state = typeof rawState === "string" ? rawState.trim().toLowerCase() : "";
    const rawStatus = row.Status ?? row.status ?? state;

    if (!id || id.length > 120 || seenIds.has(id)) {
      throw new ValidationError(`containers[${index}] has a missing, invalid, or duplicate id.`);
    }
    seenIds.add(id);
    // Reconciliation interprets absent IDs as missing. Never filter invalid
    // rows or substitute placeholder observations in an incomplete snapshot.
    if (!image || !DOCKER_STATES.has(state) || typeof rawStatus !== "string" ||
        ![...names, reportedName].some(value => typeof value === "string" && value.trim().replace(/^\//, ""))) {
      throw new ValidationError(`Docker inventory is incomplete at containers[${index}].`);
    }
    const status = rawStatus.trim() || state;

    const rawLabels = row.Labels ?? row.labels;
    const labels = rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)
      ? rawLabels as Record<string, unknown>
      : {};
    const stack = parseDockerStack("swarm", labels["com.docker.stack.namespace"]) ??
      parseDockerStack("compose", labels["com.docker.compose.project"]);
    return { id, name, image, state, status, ...(stack ? { stack } : {}),
      ...(observeNetwork ? { network: readContainerNetwork(row) } : {}) };
  });
}

function fetchDockerSocketJson(
  socketPath: string,
  path: string,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path,
        method: "GET",
        headers: { Accept: "application/json" },
      },
      (response) => {
        let settled = false;
        let body = "";
        let bytes = 0;
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          if (settled) return;
          bytes += Buffer.byteLength(chunk);
          if (bytes > DOCKER_HTTP_MAX_RESPONSE_BYTES) {
            const error = new Error("Response exceeded the allowed size.");
            fail(error);
            response.destroy(error);
            return;
          }
          body += chunk;
        });
        response.on("aborted", () => fail(new Error("Response was aborted.")));
        response.on("error", fail);
        response.on("end", () => {
          if (settled) return;
          settled = true;
          const statusCode = response.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            reject(
              new ValidationError(`Docker socket returned HTTP ${statusCode}.`),
            );
            return;
          }

          try {
            resolve(JSON.parse(body) as unknown);
          } catch {
            reject(new ValidationError("Docker socket returned invalid JSON."));
          }
        });
      },
    );

    request.setTimeout(10_000, () => {
      request.destroy(new Error("Request timed out."));
    });
    request.on("error", reject);
    request.end();
  });
}

async function fetchDockerHttpJson(
  url: URL,
  headers: Record<string, string>,
  options?: { verifyTls?: boolean },
): Promise<unknown> {
  const response = await requestPinnedUrlWithBody(url, {
    timeoutMs: DOCKER_HTTP_TIMEOUT_MS,
    maxRedirects: 3,
    maxResponseBytes: DOCKER_HTTP_MAX_RESPONSE_BYTES,
    headers,
    rejectUnauthorized: options?.verifyTls !== false,
    reservedHostMessage: DOCKER_ENDPOINT_RESERVED_MESSAGE,
    sameOriginRedirects: true,
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new ValidationError(
      `Docker endpoint returned HTTP ${response.statusCode}.`,
    );
  }
  try {
    return JSON.parse(response.bodyText) as unknown;
  } catch {
    throw new ValidationError("Docker endpoint returned invalid JSON.");
  }
}

export async function fetchDockerContainersPreview(
  endpoint: string,
  token?: string,
  options?: { verifyTls?: boolean; observeNetwork?: boolean },
): Promise<DockerContainerPreview[]> {
  if (isDockerSocketEndpoint(endpoint)) {
    const { socketPath } = normalizeDockerSocketEndpoint(endpoint);
    let payload: unknown;
    try {
      payload = await fetchDockerSocketJson(
        socketPath,
        "/containers/json?all=1",
      );
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      const message =
        error instanceof Error ? error.message : "Request failed.";
      throw new ValidationError(`Could not reach Docker socket: ${message}`);
    }
    return parseDockerContainersJson(payload, options?.observeNetwork);
  }

  const url = await buildDockerApiUrl(endpoint, "/containers/json");
  url.searchParams.set("all", "1");
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  let payload: unknown;
  try {
    payload = await dockerHttpJsonFetcher(url, headers, {
      verifyTls: options?.verifyTls !== false,
    });
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    const message = error instanceof Error ? error.message : "Request failed.";
    throw new ValidationError(`Could not reach Docker endpoint: ${message}`);
  }
  return parseDockerContainersJson(payload, options?.observeNetwork);
}

export function buildDockerContainerNotes(
  container: DockerContainerPreview,
  endpoint: string,
) {
  return `docker-import | image: ${container.image} | status: ${container.status} | source: ${endpoint}`;
}

export function buildDockerContainerSpecs(container: Pick<DockerContainerPreview, "image">) {
  return `docker-image: ${container.image}`;
}

export function dockerStateToDeviceStatus(state: string) {
  const normalized = state.trim().toLowerCase();
  if (normalized === "running") return "online";
  if (!normalized || normalized === "unknown") return "unknown";
  return "offline";
}

function parseSource(row: Record<string, unknown>): DockerImportSource {
  return {
    id: String(row.id),
    labId: String(row.labId),
    name: String(row.name),
    endpoint: String(row.endpoint),
    hasToken: Boolean(row.tokenEnc),
    inventoryOptions: storedInventoryOptions(row.inventoryOptions),
    enabled: Number(row.enabled ?? 1) === 1,
    verifyTls: Number(row.verifyTls ?? 1) === 1,
    autoImportHostDeviceId: row.autoImportHostDeviceId ? String(row.autoImportHostDeviceId) : null,
    lastSyncAt: row.lastSyncAt ? String(row.lastSyncAt) : null,
    lastSyncStatus: row.lastSyncStatus ? String(row.lastSyncStatus) : null,
    lastSyncMessage: row.lastSyncMessage ? String(row.lastSyncMessage) : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  };
}

function sourceNameFromEndpoint(endpoint: string) {
  if (isDockerSocketEndpoint(endpoint)) {
    return `Docker socket ${normalizeDockerSocketEndpoint(endpoint).socketPath}`;
  }

  try {
    const url = new URL(endpoint);
    return url.pathname && url.pathname !== "/"
      ? trimTrailingSlashes(`${url.host}${url.pathname}`)
      : url.host;
  } catch {
    return endpoint;
  }
}

function encryptDockerToken(token: string | null | undefined) {
  const trimmed = token?.trim();
  if (!trimmed) return undefined;
  if (!canEncryptSecrets()) {
    throw new ValidationError(
      "RACKPAD_SECRET_KEY must be set before storing Docker API tokens.",
    );
  }
  return encryptSecret(trimmed);
}

function decryptDockerToken(source: DockerImportSourceRow) {
  if (!source.tokenEnc) return undefined;
  return decryptSecret(source.tokenEnc);
}

function getDockerImportSourceRow(sourceId: string) {
  return db
    .prepare("SELECT * FROM dockerImportSources WHERE id = ?")
    .get(sourceId) as DockerImportSourceRow | undefined;
}

export function listDockerImportSources(labId: string) {
  const rows = db
    .prepare(
      "SELECT * FROM dockerImportSources WHERE labId = ? ORDER BY name, id",
    )
    .all(labId) as Array<Record<string, unknown>>;
  const observations = db.prepare(`
    SELECT l.containerName, l.networkObservations, l.lastSyncedAt
    FROM dockerContainerLinks l JOIN devices d ON d.id = l.deviceId
    WHERE l.sourceId = ? AND d.labId = ? AND l.networkObservations IS NOT NULL ORDER BY l.containerName
  `);
  return rows.map(row => {
    const source = parseSource(row);
    const links = source.inventoryOptions.observeNetwork
      ? observations.all(source.id, labId) as Array<{containerName: string; networkObservations: string; lastSyncedAt: string}>
      : [];
    return { ...source, observations: links.map(link => ({
      name: link.containerName, lastSyncedAt: link.lastSyncedAt, ...storedNetwork(link.networkObservations),
    })) };
  });
}

export function listDockerStackMembers(labId: string) {
  return db.prepare(`
    SELECT link.deviceId, link.stackKind AS kind, link.stackName AS name,
           source.id AS sourceId, source.name AS sourceName
    FROM dockerContainerLinks AS link
    JOIN dockerImportSources AS source ON source.id = link.sourceId
    JOIN devices AS device ON device.id = link.deviceId AND device.labId = source.labId
    WHERE source.labId = ? AND link.stackName IS NOT NULL
  `).all(labId) as Array<DockerStack & {
    deviceId: string;
    sourceId: string;
    sourceName: string;
  }>;
}

function dockhandConnection(connectionId: string, labId: string) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(connectionId)) throw new ValidationError("Invalid integration reference.");
  const connection = loadIntegrationConnectionSecrets(connectionId, labId);
  if (connection.provider !== "dockhand" || !connection.enabled || !connection.authSecret) {
    throw new ValidationError("An enabled Dockhand connection with credentials is required.");
  }
  return connection;
}

async function loadDockhand(connectionId: string, environmentId: number, labId: string, observeNetwork: boolean) {
  const connection = dockhandConnection(connectionId, labId);
  const { environment, rows } = await dockhandSnapshot(connection, environmentId);
  if (!isDeepStrictEqual(dockhandConnection(connectionId, labId), connection)) {
    throw new ValidationError("Dockhand connection changed during refresh.", 409);
  }
  const fingerprint = createHash("sha256").update(JSON.stringify([
    connection.baseUrl, environment.connectionType, environment.host,
  ])).digest("hex");
  return {
    endpoint: ["dockhand", connectionId, environmentId, fingerprint].join(":"),
    name: connection.name + " / " + environment.name.slice(0, 100),
    containers: parseDockerContainersJson(rows, observeNetwork),
  };
}

export async function addDockhandSource(labId: string, connectionId: string, environmentId: number, hostId: string,
  options: InventoryOptions) {
  const { endpoint, name } = await loadDockhand(connectionId, environmentId, labId, options.observeNetwork);
  if (!isDockerHostInLab(hostId, labId)) throw new ValidationError("Host device not found in lab.", 404);
  if (db.prepare("SELECT 1 FROM dockerImportSources WHERE labId = ? AND endpoint = ?").get(labId, endpoint)) {
    throw new ValidationError("This Dockhand environment is already configured.", 409);
  }
  const id = createId("docksrc");
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO dockerImportSources (id, labId, name, endpoint, createdAt, updatedAt, enabled, verifyTls,
                                     autoImportHostDeviceId, inventoryOptions)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).run(id, labId, name, endpoint, now, now, hostId, JSON.stringify(options));
  return parseSource(db.prepare("SELECT * FROM dockerImportSources WHERE id = ?").get(id) as Record<string, unknown>);
}

export function upsertDockerImportSource(input: {
  labId: string;
  endpoint: string;
  token?: string | null;
  verifyTls?: boolean;
}) {
  const endpoint = normalizeDockerEndpointTextForStorage(input.endpoint);
  const tokenEnc = isDockerSocketEndpoint(endpoint)
    ? undefined
    : encryptDockerToken(input.token);
  const nextVerifyTls =
    input.verifyTls === undefined ? null : input.verifyTls ? 1 : 0;
  const now = new Date().toISOString();
  const existing = db
    .prepare(
      "SELECT * FROM dockerImportSources WHERE labId = ? AND endpoint = ?",
    )
    .get(input.labId, endpoint) as DockerImportSourceRow | undefined;

  if (existing) {
    db.prepare(
      `
      UPDATE dockerImportSources
      SET name = ?, tokenEnc = COALESCE(?, tokenEnc),
          verifyTls = COALESCE(?, verifyTls), updatedAt = ?
      WHERE id = ?
    `,
    ).run(
      sourceNameFromEndpoint(endpoint),
      tokenEnc ?? null,
      nextVerifyTls,
      now,
      existing.id,
    );
    return parseSource(
      db
        .prepare("SELECT * FROM dockerImportSources WHERE id = ?")
        .get(existing.id) as Record<string, unknown>,
    );
  }

  const id = createId("docksrc");
  db.prepare(
    `
    INSERT INTO dockerImportSources (
      id, labId, name, endpoint, tokenEnc,
      lastSyncAt, lastSyncStatus, lastSyncMessage, createdAt, updatedAt,
      enabled, verifyTls
    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1, ?)
  `,
  ).run(
    id,
    input.labId,
    sourceNameFromEndpoint(endpoint),
    endpoint,
    tokenEnc ?? null,
    now,
    now,
    nextVerifyTls ?? 1,
  );

  return parseSource(
    db
      .prepare("SELECT * FROM dockerImportSources WHERE id = ?")
      .get(id) as Record<string, unknown>,
  );
}

export function linkDockerContainerDevice(input: {
  deviceId: string;
  sourceId: string;
  container: DockerContainerPreview;
  syncedAt?: string;
}) {
  const now = input.syncedAt ?? new Date().toISOString();
  db.prepare(
    `
    INSERT INTO dockerContainerLinks (
      deviceId, sourceId, containerId, containerName, image,
      state, status, lastSyncedAt, createdAt, updatedAt, stackKind, stackName, networkObservations
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(deviceId) DO UPDATE SET
      sourceId = excluded.sourceId,
      containerId = excluded.containerId,
      containerName = excluded.containerName,
      image = excluded.image,
      state = excluded.state,
      status = excluded.status,
      stackKind = excluded.stackKind,
      stackName = excluded.stackName,
      networkObservations = excluded.networkObservations,
      lastSyncedAt = excluded.lastSyncedAt,
      updatedAt = excluded.updatedAt
  `,
  ).run(
    input.deviceId,
    input.sourceId,
    input.container.id,
    input.container.name,
    input.container.image,
    input.container.state,
    input.container.status,
    now,
    now,
    now,
    input.container.stack?.kind ?? null,
    input.container.stack?.name ?? null,
    input.container.network ? JSON.stringify(input.container.network) : null,
  );
}

export function isDockerHostInLab(deviceId: string, labId: string) {
  return Boolean(db.prepare("SELECT 1 FROM devices WHERE id = ? AND labId = ?").get(deviceId, labId));
}

// Accept an engine-level container name. A fallback ID or a path from legacy links
// cannot identify a replacement, and Rackpad hostnames are editable.
function hasStableContainerName(container: DockerContainerPreview) {
  return container.name !== container.id && DOCKER_CONTAINER_NAME.test(container.name);
}

export function createDockerInventoryDevice(input: {
  source: Pick<DockerImportSource, "id" | "labId" | "endpoint">;
  hostDeviceId: string;
  hostname: string;
  container: DockerContainerPreview;
  importedAt: string;
}) {
  const { source, hostDeviceId, hostname, container, importedAt } = input;
  if (!isDockerHostInLab(hostDeviceId, source.labId)) {
    throw new ValidationError("Host device not found in lab.", 404);
  }
  if (db.prepare(
    "SELECT 1 FROM devices WHERE labId = ? AND hostname = ? AND parentDeviceId = ?",
  ).get(source.labId, hostname, hostDeviceId)) {
    throw new ValidationError(`Hostname ${hostname} is already used on this host.`, 409);
  }
  if (db.prepare(`
    SELECT 1 FROM dockerContainerLinks
    WHERE sourceId = ? AND (containerId = ? OR containerName = ?)
  `).get(source.id, container.id, container.name)) {
    throw new ValidationError("This Docker container is already tracked by the source. Refresh Docker statuses to update it.", 409);
  }

  const deviceId = createId("d");
  db.prepare(`
    INSERT INTO devices (
      id, labId, hostname, displayName, deviceType, status, placement, parentDeviceId,
      networkMode, specs, heightU, notes, lastSeen
    ) VALUES (?, ?, ?, ?, 'container', ?, 'virtual', ?, 'normal', ?, 1, ?, ?)
  `).run(
    deviceId, source.labId, hostname, container.name,
    container.state === "running" ? "online" : "offline", hostDeviceId,
    buildDockerContainerSpecs(container), buildDockerContainerNotes(container, source.endpoint), importedAt,
  );
  linkDockerContainerDevice({ deviceId, sourceId: source.id, container, syncedAt: importedAt });
  return deviceId;
}

function emptySyncResult(): DockerStatusSyncResult {
  return {
    sources: 0,
    updated: 0,
    created: 0,
    recreated: 0,
    skipped: 0,
    missing: 0,
    failed: 0,
    devices: [],
    errors: [],
  };
}

function mergeSyncResult(
  target: DockerStatusSyncResult,
  source: DockerStatusSyncResult,
) {
  target.sources += source.sources;
  target.updated += source.updated;
  target.created += source.created;
  target.recreated += source.recreated;
  target.skipped += source.skipped;
  target.missing += source.missing;
  target.failed += source.failed;
  target.devices.push(...source.devices);
  target.errors.push(...source.errors);
  return target;
}

function updateSourceSyncStatus(
  sourceId: string,
  status: "ok" | "error",
  message: string,
  syncedAt: string,
) {
  db.prepare(
    `
    UPDATE dockerImportSources
    SET lastSyncAt = ?, lastSyncStatus = ?, lastSyncMessage = ?, updatedAt = ?
    WHERE id = ?
  `,
  ).run(syncedAt, status, message, syncedAt, sourceId);
}

function updateLinkedDeviceFromContainer(
  link: DockerContainerLink,
  container: DockerContainerPreview,
  syncedAt: string,
) {
  const status = dockerStateToDeviceStatus(container.state);
  db.prepare(`
    UPDATE devices
    SET status = CASE WHEN status IN ('maintenance', 'unmanaged') THEN status ELSE @status END,
        lastSeen = CASE WHEN @status = 'online' AND (lastSeen IS NULL OR lastSeen < @syncedAt) THEN @syncedAt ELSE lastSeen END,
        specs = CASE WHEN specs IS NULL OR specs = @previousSpecs THEN @specs ELSE specs END
    WHERE id = @deviceId
  `).run({
    status, syncedAt, previousSpecs: buildDockerContainerSpecs(link),
    specs: buildDockerContainerSpecs(container), deviceId: link.deviceId,
  });
  linkDockerContainerDevice({
    deviceId: link.deviceId,
    sourceId: link.sourceId,
    container: hasStableContainerName(container) ? container : { ...container, name: link.containerName },
    syncedAt,
  });
}

function updateMissingLinkedDevice(deviceId: string, syncedAt: string) {
  db.prepare("UPDATE devices SET status = 'offline' WHERE id = ? AND status NOT IN ('maintenance', 'unmanaged')").run(deviceId);
  db.prepare(`
    UPDATE dockerContainerLinks SET state = 'missing', status = 'not found', networkObservations = NULL,
        lastSyncedAt = ?, updatedAt = ? WHERE deviceId = ?
  `).run(syncedAt, syncedAt, deviceId);
}

function reconcileDockerInventory(source: DockerImportSourceRow, containers: DockerContainerPreview[], syncedAt: string) {
  const result = emptySyncResult();
  result.sources = 1;
  const links = db.prepare(`
    SELECT dockerContainerLinks.*, devices.labId AS deviceLabId
    FROM dockerContainerLinks JOIN devices ON devices.id = dockerContainerLinks.deviceId
    WHERE dockerContainerLinks.sourceId = ?
  `).all(source.id) as Array<DockerContainerLink & { deviceLabId: string }>;
  const options = storedInventoryOptions(source.inventoryOptions);
  const byId = new Map(containers.map(container => [container.id, container]));
  const byName = new Map<string, DockerContainerPreview[]>();
  for (const container of containers.filter(hasStableContainerName)) {
    const named = byName.get(container.name) ?? [];
    named.push(container);
    byName.set(container.name, named);
  }

  const linkedIds = new Set(links.map(link => link.containerId));
  const previousNames = new Map<string, number>();
  for (const link of links) {
    previousNames.set(link.containerName, (previousNames.get(link.containerName) ?? 0) + 1);
  }

  for (const link of links) {
    if (link.deviceLabId !== source.labId || !includedContainer(options, link.containerName)) {
      result.skipped++;
      continue;
    }
    let container = byId.get(link.containerId);
    if (container && !includedContainer(options, container.name)) {
      result.skipped++;
      continue;
    }
    if (!container) {
      const sameName = link.containerName === link.containerId ? [] : byName.get(link.containerName) ?? [];
      if (sameName.length && (sameName.length !== 1 || previousNames.get(link.containerName) !== 1 ||
          linkedIds.has(sameName[0].id))) {
        // A name must identify exactly one old link and one unclaimed current container.
        result.skipped++;
        continue;
      }
      container = sameName[0];
    }
    if (!container) {
      updateMissingLinkedDevice(link.deviceId, syncedAt);
      result.missing++;
      continue;
    }
    if (container.id !== link.containerId) {
      linkedIds.add(container.id);
      result.recreated++;
    }
    updateLinkedDeviceFromContainer(link, container, syncedAt);
    result.updated++;
  }

  const hostDeviceId = source.autoImportHostDeviceId;
  if (hostDeviceId && isDockerHostInLab(hostDeviceId, source.labId)) {
    const occupied = new Set((db.prepare(
      "SELECT hostname FROM devices WHERE labId = ? AND parentDeviceId = ?",
    ).all(source.labId, hostDeviceId) as Array<{ hostname: string }>).map(row => row.hostname));
    for (const container of containers) {
      if (linkedIds.has(container.id)) continue;
      if (!includedContainer(options, container.name) || byName.get(container.name)?.length !== 1 || previousNames.has(container.name) ||
          occupied.has(container.name)) {
        result.skipped++;
        continue;
      }
      createDockerInventoryDevice({ source, hostDeviceId, container, hostname: container.name, importedAt: syncedAt });
      occupied.add(container.name);
      result.created++;
    }
  } else if (hostDeviceId) {
    result.failed = 1;
    result.errors.push("The Docker auto-import host is no longer in this lab.");
  }
  return result;
}

async function runDockerImportSourceSync(sourceId: string) {
  const source = getDockerImportSourceRow(sourceId);
  if (!source) {
    return { ...emptySyncResult(), failed: 1, errors: ["Docker import source not found."] };
  }
  if (!source.enabled) {
    throw new ValidationError("Docker import source is disabled.", 409);
  }

  let result: DockerStatusSyncResult;
  const syncedAt = new Date().toISOString();
  const sourceIsCurrent = () => isDeepStrictEqual(getDockerImportSourceRow(sourceId), source);
  try {
    const { observeNetwork } = storedInventoryOptions(source.inventoryOptions);
    let containers: DockerContainerPreview[];
    if (source.endpoint.startsWith("dockhand:")) {
      const [, connectionId, environmentId] = source.endpoint.split(":");
      const snapshot = await loadDockhand(connectionId, Number(environmentId), source.labId, observeNetwork);
      if (snapshot.endpoint !== source.endpoint) throw new ValidationError("Dockhand environment identity changed.");
      containers = snapshot.containers;
    } else {
      containers = await fetchDockerContainersPreview(source.endpoint, decryptDockerToken(source), {
        verifyTls: Number(source.verifyTls ?? 1) === 1, observeNetwork,
      });
    }

    result = db.transaction(() => {
      if (!sourceIsCurrent()) {
        throw new ValidationError("Docker import source changed during refresh. Run it again.", 409);
      }
      const result = reconcileDockerInventory(source, containers, syncedAt);
      const summary = `Synced ${result.updated} container(s), ${result.recreated} recreated, ${result.created} imported, ${result.missing} missing, ${result.skipped} skipped.`;
      updateSourceSyncStatus(sourceId, result.errors.length ? "error" : "ok", [summary, ...result.errors].join(" "), syncedAt);
      return result;
    })();
  } catch (error) {
    const message = error instanceof ValidationError ? error.message : "Docker status sync failed.";
    if (sourceIsCurrent()) updateSourceSyncStatus(sourceId, "error", message, syncedAt);
    result = { ...emptySyncResult(), sources: 1, failed: 1, errors: [message] };
  }

  result.devices = db.prepare(`
    SELECT devices.* FROM devices JOIN dockerContainerLinks ON dockerContainerLinks.deviceId = devices.id
    WHERE dockerContainerLinks.sourceId = ? AND devices.labId = ? ORDER BY devices.hostname, devices.id
  `).all(sourceId, source.labId) as Array<Record<string, unknown>>;
  return result;
}

const activeDockerSourceSyncs = new Map<string, Promise<DockerStatusSyncResult>>();

export function syncDockerImportSource(sourceId: string) {
  const active = activeDockerSourceSyncs.get(sourceId);
  if (active) return active;
  const run = runDockerImportSourceSync(sourceId).finally(() => activeDockerSourceSyncs.delete(sourceId));
  activeDockerSourceSyncs.set(sourceId, run);
  return run;
}

export async function syncDockerImportSourcesForLab(labId: string) {
  const rows = db
    .prepare(
      "SELECT id FROM dockerImportSources WHERE labId = ? AND enabled = 1 ORDER BY name, id",
    )
    .all(labId) as Array<{ id: string }>;
  const result = emptySyncResult();
  for (const row of rows) {
    if (getDockerImportSourceRow(row.id)?.enabled) {
      mergeSyncResult(result, await syncDockerImportSource(row.id));
    }
  }
  return result;
}

export async function syncDockerImportSources() {
  const rows = db
    .prepare(
      "SELECT id FROM dockerImportSources WHERE enabled = 1 ORDER BY labId, name, id",
    )
    .all() as Array<{ id: string }>;
  const result = emptySyncResult();
  for (const row of rows) {
    if (getDockerImportSourceRow(row.id)?.enabled) {
      mergeSyncResult(result, await syncDockerImportSource(row.id));
    }
  }
  return result;
}

let dockerSyncHandle: NodeJS.Timeout | null = null;
let dockerSyncRunning = false;

export function dockerSyncOperationalStatus() {
  const sources = db.prepare("SELECT COUNT(*) AS count FROM dockerImportSources WHERE enabled = 1").get() as { count: number };
  const failures = db.prepare("SELECT COUNT(*) AS count FROM dockerImportSources WHERE enabled = 1 AND lastSyncStatus = 'error'").get() as { count: number };
  return { loopActive: dockerSyncHandle != null, running: dockerSyncRunning, enabledSources: sources.count, failingSources: failures.count };
}

export function startDockerStatusSyncLoop(intervalMs: number) {
  if (intervalMs <= 0) return () => {};
  if (dockerSyncHandle) clearInterval(dockerSyncHandle);

  dockerSyncHandle = setInterval(() => {
    if (dockerSyncRunning) return;
    dockerSyncRunning = true;
    void syncDockerImportSources()
      .catch((error) => {
        console.error(
          "[rackpad] Docker status sync failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        dockerSyncRunning = false;
      });
  }, intervalMs);
  dockerSyncHandle.unref?.();

  return () => {
    if (dockerSyncHandle) clearInterval(dockerSyncHandle);
    dockerSyncHandle = null;
  };
}
