import type { ExternalHealthView, StorageSource } from "./types";
import type { CanvasData, CanvasMove } from "../pages/visualizer/logical-model";
import type {
  AvailabilityHistoryData,
  AlertSettings,
  AdminIntegrityReport,
  AppUser,
  AuditEntry,
  AuditLogSummary,
  AuthSession,
  Device,
  DeviceStackMember,
  StackMemberLayoutPreview,
  DeviceImage,
  DevicePlacement,
  DeviceService,
  DeviceTypeDefinition,
  DeviceTypeUsage,
  DeviceMonitor,
  DevicePhysicalLayout,
  DriveBayTemplate,
  DriveSlot,
  DiscoveredSnmpInterface,
  DocumentationAttachment,
  DocumentationPage,
  DocumentationSource,
  DocumentationSyncPreview,
  DockerImportSource,
  DiscoveredDevice,
  DiscoveryScanJobResponse,
  DiscoveryScanSchedule,
  DhcpScope,
  GwnWirelessSnapshot,
  IntegrationConnection,
  ProxmoxGuestObservation,
  ProxmoxObservation,
  ProxmoxSyncReview,
  IntegrationAutoSyncMode,
  IntegrationDeviceSyncResult,
  IntegrationInventoryResponse,
  IntegrationProviderInfo,
  IntegrationScope,
  IntegrationScopeKind,
  IntegrationSyncSchedule,
  IntegrationTestResult,
  HardwareTemplateDefault,
  HardwareTemplateV1,
  IpAllocationMode,
  IpAssignment,
  IpZone,
  ID,
  Lab,
  LabAccessEntry,
  NativeBackupEntry,
  NativeBackupSettings,
  NativeBackupStatus,
  Port,
  PortLink,
  PortTemplate,
  PortBindingV1,
  PhysicalLayoutPreview,
  ResolvedPhysicalLayoutV1,
  OidcPublicConfig,
  Rack,
  RackStudioAction,
  RackStudioActionResult,
  ReferenceImage,
  ReferenceImageEntityType,
  Room,
  RoomFloorplan,
  SnmpCredential,
  SnmpSyncApplyResult,
  SnmpSyncPreview,
  SnmpSyncProfile,
  SnmpSyncSchedule,
  SnmpTrapLogEntry,
  SnmpTrapReceiverStatus,
  Subnet,
  StorageDrive,
  StoragePool,
  UiSettings,
  UserRole,
  Vlan,
  NetworkSegment,
  VlanRange,
  VirtualSwitch,
  WifiAccessPoint,
  WifiClientAssociation,
  WifiController,
  WifiRadio,
  WifiSsid,
} from "./types";

const API_BASE = "/api";
const TOKEN_STORAGE_KEY = "rackpad.auth.token";

type QueryValue = string | number | boolean | undefined | null;
type Nullable<T> = {
  [K in keyof T]?: T[K] | null;
};

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type DevicePatch = Nullable<Omit<Device, "id" | "labId">>;

export const MACHINE_OPENAPI_PATH = "/api/v1/openapi.json";
export type MachineCapability = "read" | "ingest" | "propose" | "apply";

export interface ServiceObservation {
  id: string;
  kind: string;
  source: string;
  subjectId: string;
  observedAt: string;
  value: Record<string, unknown>;
  conflictWith: string | null;
}

export interface MachineOverview {
  tokens: { id: string; source: string; capabilities: MachineCapability[];
    expiresAt: string; revokedAt: string | null; lastUsedAt: string | null }[];
  webhooks: { id: string; name: string; createdAt: string; revision: number }[];
  deliveries: { webhookId: string; eventId: string; name: string; kind: string; attempts: number;
    state: "pending" | "failed" | "delivered"; nextAttemptAt: string | null;
    lastAttemptAt: string | null; statusCode: number | null }[];
  observations: ServiceObservation[];
  conflicts: ServiceObservation[];
  proposals: { id: string; source: string; kind: string; expiresAt: string; appliedAt: string | null;
    batch: Record<string, unknown>; summary: Record<string, unknown> }[];
}

export interface McpTokenRecord {
  id: string;
  name: string;
  capability: "read" | "write";
  labIds: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export type McpDeviceField = "macAddress" | "managementIp" | "serial" | "cpuCores" | "memoryGb" | "storageGb" | "specs";

export interface McpDeviceUpdate {
  id: string;
  hostname: string;
  changes: Array<{ field: McpDeviceField; before: string | number | null; after: string | number | null }>;
}

export interface McpProposalRecord {
  id: string;
  labId: string;
  createdAt: string;
  expiresAt: string;
  reviewLink: string;
  summary: {
    labId: string;
    racks: Array<{ id: string; name: string }>;
    devices: Array<{ id: string; hostname: string; placement: string }>;
    ports: Array<{ id: string; deviceId: string; name: string }>;
    connections: Array<{ id: string; fromPortId: string; toPortId: string }>;
    warnings: string[];
    existingIpamAddresses?: string[];
    deviceUpdates?: McpDeviceUpdate[];
  };
  batch?: unknown;
}

export interface NetboxDeviceTypeImportPreview {
  parsed: {
    manufacturer: string;
    model: string;
    slug?: string;
    partNumber?: string;
    uHeight: number;
    interfaces: Array<{
      name: string;
      type: string;
      section: "interface" | "console" | "power";
    }>;
    sourceLabel: string;
  };
  dedupeKey: string;
  existingTemplate: { id: string; name: string; builtIn?: boolean } | null;
  existingDevice: { id: string; hostname: string } | null;
  portTemplateDraft: {
    name: string;
    description: string;
    deviceTypes: string[];
    ports: PortTemplate["ports"];
  };
  deviceDraft: {
    suggestedHostname: string;
    manufacturer: string;
    model: string;
    heightU: number | null;
    placement: DevicePlacement;
    deviceType: string;
    displayName: string;
    notes: string;
    portCount: number;
  };
}

export interface DocumentationDeviceLink {
  id: ID;
  documentationPageId: ID;
  deviceId: ID;
  createdAt: string;
}

export interface DockerContainerPreview {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
}

export interface DockerStackMember {
  deviceId: string;
  sourceId: string;
  sourceName: string;
  kind: "compose" | "swarm";
  name: string;
}

export interface DockerStatusSyncResult {
  sources: number;
  updated: number;
  created: number;
  recreated: number;
  skipped: number;
  missing: number;
  failed: number;
  devices: Device[];
  errors: string[];
}

export type DeviceImagePatch = Nullable<Pick<DeviceImage, "label" | "notes">>;
export type DeviceServicePatch = Nullable<
  Pick<
    DeviceService,
    | "networkPort"
    | "transportProtocol"
    | "deviceId"
    | "name"
    | "serviceType"
    | "ipAssignmentId"
    | "portId"
    | "vlanId"
    | "monitorId"
    | "url"
    | "notes"
  >
>;
export type ReferenceImagePatch = Nullable<
  Pick<ReferenceImage, "label" | "notes" | "face">
>;
export type DocumentationPagePatch = Nullable<
  Pick<DocumentationPage, "title" | "content" | "folder" | "position" | "tags" | "pageType" | "derived">
>;
export type LabPatch = Nullable<Omit<Lab, "id">>;
export type RoomPatch = Nullable<Omit<Room, "id" | "labId">>;
export type RackPatch = Nullable<Omit<Rack, "id" | "labId">>;
export type SubnetPatch = Nullable<Omit<Subnet, "id" | "labId" | "integrity">>;
export type DhcpScopePatch = Nullable<Omit<DhcpScope, "id" | "subnetId">>;
export type IpZonePatch = Nullable<Omit<IpZone, "id" | "subnetId">>;
export type IpAssignmentPatch = Nullable<Omit<IpAssignment, "id">>;
type VlanFields = Omit<Vlan, "id" | "segmentName">;
export type VlanPatch = Nullable<Omit<VlanFields, "labId">>;
export type VlanRangePatch = Nullable<Omit<VlanRange, "id" | "labId">>;
export type PortPatch = Nullable<Omit<Port, "id" | "deviceId" | "position">>;
export interface PortAggregatePayload {
  aggregate: Port;
  members: Port[];
}
export interface PortAggregateInput {
  deviceId: ID;
  name: string;
  speed?: string | null;
  description?: string | null;
  memberPortIds: ID[];
}
export interface PortAggregatePatch {
  name?: string | null;
  speed?: string | null;
  description?: string | null;
  memberPortIds?: ID[] | null;
}
export type VirtualSwitchPatch = Nullable<
  Pick<VirtualSwitch, "name" | "kind" | "membersShareHostIp" | "notes">
>;
export type PortLinkPatch = Nullable<Omit<PortLink, "id">>;
export type PortLinkBulkPatch = Nullable<
  Pick<
    PortLink,
    | "cableType"
    | "cableLength"
    | "color"
    | "notes"
    | "label"
    | "visible"
    | "routeWaypoints"
    | "routeMode"
    | "routeGuides"
  >
>;
export type PortLinkCreate = Omit<PortLink, "id"> & {
  id?: string;
  topologyEvidenceId?: string;
  physicalMode?: boolean;
  confirmUnusual?: boolean;
};
export type PortTemplatePatch = Nullable<
  Pick<PortTemplate, "name" | "description" | "deviceTypes" | "ports">
>;
export type DriveBayTemplatePatch = Nullable<
  Pick<DriveBayTemplate, "name" | "description" | "deviceTypes" | "sections">
>;
export type DriveSlotPatch = Nullable<
  Pick<
    DriveSlot,
    | "name"
    | "sectionName"
    | "sectionOrder"
    | "position"
    | "slotType"
    | "face"
    | "layout"
    | "columns"
  >
>;
export type StorageDrivePatch = Nullable<
  Pick<
    StorageDrive,
    | "manufacturer"
    | "model"
    | "serial"
    | "capacityGb"
    | "interface"
    | "formFactor"
    | "notes"
    | "slotId"
  >
>;
export type StoragePoolPatch = Nullable<
  Pick<
    StoragePool,
    "name" | "poolType" | "usableCapacityGb" | "status" | "notes" | "driveIds"
  >
>;
export type DiscoveredDevicePatch = Nullable<
  Pick<
    DiscoveredDevice,
    | "hostname"
    | "displayName"
    | "deviceType"
    | "placement"
    | "status"
    | "notes"
    | "importedDeviceId"
    | "lastSeen"
  >
>;
export type DiscoveryScanSchedulePatch = Nullable<
  Pick<DiscoveryScanSchedule, "name" | "cidr" | "neighborInterface" | "intervalMs" | "enabled">
>;
export type WifiControllerPatch = Nullable<
  Pick<
    WifiController,
    "deviceId" | "name" | "vendor" | "model" | "managementIp" | "notes"
  >
>;
export type WifiSsidPatch = Nullable<
  Pick<
    WifiSsid,
    "name" | "purpose" | "security" | "hidden" | "vlanId" | "color"
  >
>;
export type WifiAccessPointPatch = Nullable<
  Pick<
    WifiAccessPoint,
    "controllerId" | "location" | "firmwareVersion" | "notes"
  >
>;
export type WifiRadioPatch = Nullable<
  Pick<
    WifiRadio,
    | "slotName"
    | "band"
    | "channel"
    | "channelWidth"
    | "txPower"
    | "ssidIds"
    | "notes"
  >
>;
export type WifiClientAssociationPatch = Nullable<
  Pick<
    WifiClientAssociation,
    | "apDeviceId"
    | "radioId"
    | "ssidId"
    | "band"
    | "channel"
    | "signalDbm"
    | "lastSeen"
    | "lastRoamAt"
    | "notes"
  >
>;
export type UserPatch = Nullable<
  Pick<AppUser, "username" | "displayName" | "role" | "disabled">
> & {
  password?: string | null;
  labAccess?: LabAccessEntry[];
};
export type MonitorPatch = Nullable<
  Pick<
    DeviceMonitor,
    | "name"
    | "type"
    | "target"
    | "port"
    | "path"
    | "ignoreTlsErrors"
    | "snmpVersion"
    | "snmpCommunity"
    | "snmpOid"
    | "snmpExpectedValue"
    | "snmpMatchMode"
    | "portId"
    | "snmpIfIndex"
    | "snmpCredentialId"
    | "intervalMs"
    | "enabled"
  >
>;

export interface NetworkCreateInput {
  labId: ID;
  vlan?: (Omit<VlanFields, "labId"> & { id?: string }) | null;
  subnet: Omit<Subnet, "id" | "labId" | "vlanId" | "integrity"> & {
    id?: string;
  };
  dhcpScope?: (Omit<DhcpScope, "id" | "subnetId"> & { id?: string }) | null;
  zones?: Array<Omit<IpZone, "id" | "subnetId"> & { id?: string }>;
}

export interface NetworkCreateResult {
  vlan: Vlan | null;
  subnet: Subnet;
  dhcpScope: DhcpScope | null;
  ipZones: IpZone[];
}

export interface AuthStatus {
  needsBootstrap: boolean;
  oidc: OidcPublicConfig;
  uiSettings: UiSettings;
}

let authToken = readStoredToken();

function readStoredToken() {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function getAuthToken() {
  return authToken;
}

export function setAuthToken(token: string | null) {
  authToken = token;
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures and keep the in-memory token.
  }
}

function buildUrl(path: string, query?: Record<string, QueryValue>) {
  const url = new URL(`${API_BASE}${path}`, window.location.origin);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return `${url.pathname}${url.search}`;
}

async function request<T>(
  path: string,
  init?: RequestInit,
  query?: Record<string, QueryValue>,
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type") && init?.body != null) {
    headers.set("Content-Type", "application/json");
  }
  if (authToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${authToken}`);
  }

  const res = await fetch(buildUrl(path, query), {
    ...init,
    headers,
  });

  if (!res.ok) {
    let message = `Request failed: ${res.status}`;
    let errorBody:
      { error?: string; code?: string; [key: string]: unknown } | undefined;
    try {
      errorBody = (await res.json()) as {
        error?: string;
        code?: string;
        [key: string]: unknown;
      };
    } catch {
      // Keep the fallback message.
    }
    if (errorBody) {
      if (errorBody.error) message = errorBody.error;
      const details = { ...errorBody };
      delete details.error;
      delete details.code;
      throw new ApiError(message, res.status, errorBody.code, details);
    }
    throw new ApiError(message, res.status);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return res.json() as Promise<T>;
}

async function requestBlob(
  path: string,
  init?: RequestInit,
  query?: Record<string, QueryValue>,
): Promise<{ blob: Blob; filename: string | null }> {
  const headers = new Headers(init?.headers);
  if (authToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${authToken}`);
  }

  const res = await fetch(buildUrl(path, query), {
    ...init,
    headers,
  });

  if (!res.ok) {
    let message = `Request failed: ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // Keep the fallback message.
    }
    throw new ApiError(message, res.status);
  }

  const disposition = res.headers.get("content-disposition");
  const filenameMatch = disposition?.match(/filename="?([^"]+)"?/);

  return {
    blob: await res.blob(),
    filename: filenameMatch?.[1] ?? null,
  };
}

export interface ReferenceLookupResult {
  kind: "device" | "cable";
  id: string;
  publicReference: string;
  labIds: string[];
  label: string;
  endpoints: Array<{ portId: string; portName: string; deviceId: string; hostname: string; labId: string }>;
}

export type IPv6Prefix = { id: string; labId: string; cidr: string; name: string; vlanId: string | null };
export type IPv6Address = {
  id: string; labId: string; prefixId: string; deviceId: string; ipAddress: string; hostname: string | null;
  scope: "global" | "link-local" | "unique-local" | "loopback";
};
export type IpamObservation = {
  source: string; firstSeen: string; lastSeen: string; retiredAt: string | null;
  record: { kind: "dhcp.lease" | "dhcp.reservation"; subjectId: string;
    value: { ipAddress: string; macAddress: string; hostname?: string | null; expiresAt?: string | null; state?: string;
      vlanNumber?: number; ssid?: string } }
    | { kind: "dns.record"; value: { type: "A" | "AAAA" | "CNAME" | "PTR"; name: string; value: string } };
};
export type IpamDifference = {
  issueKey: string; ipAddress: string | null; status: "matched" | "unplanned" | "missing" | "conflict" | "stale";
  kind: IpamObservation["record"]["kind"] | "assignment"; expected: string | null;
  observation: IpamObservation | null;
  plan: { id: string; subnetId: string; ipAddress: string; deviceId: string | null;
    hostname: string | null; macAddress: string | null; allocationMode: string } | null;
};
export type IpamReviewData = {
  prefixes: IPv6Prefix[]; addresses: IPv6Address[]; rows: IpamDifference[];
  inactiveExceptions: { issueKey: string; reason: string; createdAt: string }[];
  history: IpamObservation[]; retentionDays: number;
};

export type TopologyCandidate = {
  id: string;
  fromDeviceId: string;
  fromPortId: string;
  peerDeviceId: string;
  peerPortId: string | null;
  observedAt: string;
  sources: string[];
};
export type TopologyResult = {
  deviceId: string;
  status: "ok" | "partial" | "unconfigured" | "failed" | "busy" | "changed";
  count: number;
};
export type TopologyReview = {
  enabled: boolean;
  configured: string[];
  excluded: string[];
  interfaces: string[];
  available: string[];
  candidates: TopologyCandidate[];
};

export const api = {
  getTopology(labId: string, signal?: AbortSignal) {
    return request<TopologyReview>(`/topology/${encodeURIComponent(labId)}`, { signal });
  },
  syncTopology(labId: string, deviceIds: string[]) {
    return request<TopologyReview & { results: TopologyResult[] }>(`/topology/${encodeURIComponent(labId)}/sync`, {
      method: "POST", body: JSON.stringify({ deviceIds }),
    });
  },
  dismissTopology(labId: string, id: string) {
    return request<TopologyReview>(`/topology/${encodeURIComponent(labId)}/dismiss/${encodeURIComponent(id)}`, {
      method: "POST",
    });
  },
  excludeTopologyPort(labId: string, portId: string, excluded: boolean) {
    return request<TopologyReview>(`/topology/${encodeURIComponent(labId)}/exclusions/${encodeURIComponent(portId)}`, {
      method: "PUT", body: JSON.stringify({ excluded }),
    });
  },
  ipamReview(labId: string, signal?: AbortSignal) {
    return request<IpamReviewData>(`/ipam/reconciliation?${new URLSearchParams({ labId })}`, { signal });
  },
  ipv6Addresses(labId: string, deviceId: string, signal?: AbortSignal) {
    return request<IPv6Address[]>(`/ipam/ipv6/addresses?${new URLSearchParams({ labId, deviceId })}`, { signal });
  },
  savePrefix(input: Omit<IPv6Prefix, "id"> & { id?: string }) {
    return request<IPv6Prefix>("/ipam/ipv6/prefixes", { method: "POST", body: JSON.stringify(input) });
  },
  saveIpv6Address(input: Omit<IPv6Address, "id" | "scope"> & { id?: string }) {
    return request<Omit<IPv6Address, "scope">>("/ipam/ipv6/addresses", { method: "POST", body: JSON.stringify(input) });
  },
  removeIpv6(kind: "addresses" | "prefixes", labId: string, id: string) {
    return request<void>(`/ipam/ipv6/${kind}/${encodeURIComponent(id)}?${new URLSearchParams({ labId })}`, { method: "DELETE" });
  },
  importIpam(labId: string, batch: Record<string, unknown>) {
    return request<{ inserted: number; unchanged: number; retired: number }>("/ipam/reconciliation/import", {
      method: "POST", body: JSON.stringify({ ...batch, labId }),
    });
  },
  expectIpam(labId: string, issueKey: string, reason: string | null) {
    return request<void>("/ipam/reconciliation/expected", {
      method: "POST", body: JSON.stringify({ labId, issueKey, reason }),
    });
  },
  getLogicalCanvas(labId: string, signal?: AbortSignal) {
    return request<CanvasData>(`/logical-canvas/${encodeURIComponent(labId)}`, { signal });
  },
  moveLogicalNode(labId: string, move: CanvasMove) {
    return request<void>(`/logical-canvas/${encodeURIComponent(labId)}`, {
      method: "PUT",
      body: JSON.stringify(move),
    });
  },
  getFloorplan(roomId: string) {
    return request<RoomFloorplan>(`/floorplans/${encodeURIComponent(roomId)}`);
  },
  setFloorplanBackground(roomId: string, input: { revision: number; backgroundImageId: string | null; confirmBackgroundChange?: boolean }) {
    return request<RoomFloorplan>(`/floorplans/${encodeURIComponent(roomId)}`, { method: "PUT", body: JSON.stringify(input) });
  },
  addFloorplanMarker(roomId: string, input: { revision: number; deviceId?: string; rackId?: string; x?: number; y?: number; label?: string }) {
    return request<RoomFloorplan>(`/floorplans/${encodeURIComponent(roomId)}/markers`, { method: "POST", body: JSON.stringify(input) });
  },
  updateFloorplanMarker(roomId: string, id: string, input: { revision: number; x?: number; y?: number; label?: string | null }) {
    return request<RoomFloorplan>(`/floorplans/${encodeURIComponent(roomId)}/markers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) });
  },
  deleteFloorplanMarker(roomId: string, id: string, revision: number) {
    return request<RoomFloorplan>(`/floorplans/${encodeURIComponent(roomId)}/markers/${encodeURIComponent(id)}`, { method: "DELETE", body: JSON.stringify({ revision }) });
  },
  lookupReference(reference: string) {
    return request<ReferenceLookupResult>(`/references/${encodeURIComponent(reference)}`);
  },
  generateReference(kind: "device" | "cable", id: string) {
    return request<{ kind: "device" | "cable"; id: string; publicReference: string }>(`/references/${kind}/${encodeURIComponent(id)}`, { method: "POST" });
  },
  getMachineOverview(labId: string) {
    return request<MachineOverview>(`/admin/machine/${encodeURIComponent(labId)}`);
  },
  createServiceToken(labId: string, source: string, capabilities: MachineCapability[], expiresInDays: number) {
    return request<{ token: string }>(`/admin/machine/${encodeURIComponent(labId)}/tokens`, {
      method: "POST", body: JSON.stringify({ source, capabilities, expiresInDays }),
    });
  },
  createWebhook(labId: string, name: string, url: string) {
    return request<{ secret: string }>(`/admin/machine/${encodeURIComponent(labId)}/webhooks`, {
      method: "POST", body: JSON.stringify({ name, url }),
    });
  },
  rotateMachineCredential(labId: string, type: "tokens" | "webhooks", id: string, days: number) {
    return request<{ secret?: string; token?: string }>(
      `/admin/machine/${encodeURIComponent(labId)}/${type}/${encodeURIComponent(id)}/rotate`, {
        method: "POST", body: type === "tokens" ? JSON.stringify({ expiresInDays: days }) : undefined,
      });
  },
  removeMachineCredential(labId: string, type: "tokens" | "webhooks", id: string) {
    return request<{ id: string }>(`/admin/machine/${encodeURIComponent(labId)}/${type}/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },
  applyMachineProposal(labId: string, id: string) {
    return request<{ id: string }>(`/admin/machine/${encodeURIComponent(labId)}/proposals/${encodeURIComponent(id)}/apply`, {
      method: "POST",
    });
  },
  listMcpTokens() {
    return request<McpTokenRecord[]>("/mcp-tokens");
  },
  createMcpToken(input: { name: string; capability: "read" | "write"; labIds: string[]; expiresInDays: number }) {
    return request<McpTokenRecord & { token: string }>("/mcp-tokens", { method: "POST", body: JSON.stringify(input) });
  },
  revokeMcpToken(id: string) {
    return request<void>(`/mcp-tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  listMcpProposals() {
    return request<McpProposalRecord[]>("/mcp-proposals");
  },
  getMcpProposal(id: string) {
    return request<McpProposalRecord>(`/mcp-proposals/${encodeURIComponent(id)}`);
  },
  applyMcpProposal(id: string) {
    return request<{ summary: McpProposalRecord["summary"] }>(`/mcp-proposals/${encodeURIComponent(id)}/apply`, { method: "POST" });
  },
  getAuthStatus() {
    return request<AuthStatus>("/auth/status");
  },

  bootstrap(body: {
    username: string;
    displayName?: string;
    password: string;
    loadDemoData?: boolean;
  }) {
    return request<AuthSession>("/auth/bootstrap", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  login(body: { username: string; password: string }) {
    return request<AuthSession>("/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  completeOidcLogin(body: { session: string }) {
    return request<AuthSession & { returnTo?: string }>("/auth/oidc/session", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getCurrentSession() {
    return request<{ user: AppUser; expiresAt: string }>("/auth/me");
  },

  logout() {
    return request<void>("/auth/logout", {
      method: "POST",
    });
  },

  getUsers() {
    return request<AppUser[]>("/users");
  },

  getLabs() {
    return request<Lab[]>("/labs");
  },

  createLab(body: Omit<Lab, "id"> & { id?: string }) {
    return request<Lab>("/labs", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateLab(id: string, body: LabPatch) {
    return request<Lab>(`/labs/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteLab(id: string) {
    return request<void>(`/labs/${id}`, {
      method: "DELETE",
    });
  },

  createUser(body: {
    username: string;
    displayName?: string;
    password: string;
    role: UserRole;
    disabled?: boolean;
    labAccess?: LabAccessEntry[];
  }) {
    return request<AppUser>("/users", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateUser(id: string, body: UserPatch) {
    return request<AppUser>(`/users/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteUser(id: string) {
    return request<void>(`/users/${id}`, {
      method: "DELETE",
    });
  },

  downloadAdminBackup() {
    return requestBlob("/admin/export");
  },

  restoreAdminBackup(body: unknown) {
    return request<{
      restored: boolean;
      requiresLogin: boolean;
      counts: Record<string, number>;
    }>("/admin/restore", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getAlertSettings() {
    return request<AlertSettings>("/admin/alert-settings");
  },

  getNativeBackups() {
    return request<NativeBackupStatus>("/admin/native-backups");
  },

  updateNativeBackupSettings(body: NativeBackupSettings) {
    return request<NativeBackupSettings>("/admin/native-backups/settings", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  },

  createNativeBackup() {
    return request<NativeBackupEntry>("/admin/native-backups", {
      method: "POST",
    });
  },

  downloadNativeBackup(name: string) {
    return requestBlob(
      `/admin/native-backups/${encodeURIComponent(name)}/download`,
    );
  },

  deleteNativeBackup(name: string) {
    return request<void>(`/admin/native-backups/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
  },

  updateAlertSettings(body: AlertSettings & { ntfyToken?: string | null }) {
    return request<AlertSettings>("/admin/alert-settings", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  },

  sendAlertSettingsTest() {
    return request<{
      delivered: boolean;
      channels: Array<{ channel: string; delivered: boolean; code?: string }>;
    }>("/admin/alert-settings/test", {
      method: "POST",
    });
  },

  getAdminIntegrity() {
    return request<AdminIntegrityReport>("/admin/integrity");
  },

  getUiSettings() {
    return request<UiSettings>("/admin/ui-settings");
  },

  updateUiSettings(body: UiSettings) {
    return request<UiSettings>("/admin/ui-settings", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  },

  getRooms(params?: { labId?: string }) {
    return request<Room[]>("/rooms", undefined, params);
  },

  createRoom(body: Omit<Room, "id"> & { id?: string }) {
    return request<Room>("/rooms", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateRoom(id: string, body: RoomPatch) {
    return request<Room>(`/rooms/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteRoom(id: string) {
    return request<void>(`/rooms/${id}`, {
      method: "DELETE",
    });
  },

  getRacks(params?: { labId?: string }) {
    return request<Rack[]>("/racks", undefined, params);
  },

  createRack(body: Omit<Rack, "id"> & { id?: string }) {
    return request<Rack>("/racks", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateRack(id: string, body: RackPatch) {
    return request<Rack>(`/racks/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  applyRackStudioAction(body: RackStudioAction) {
    return request<RackStudioActionResult>("/rack-studio/actions", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  deleteRack(id: string) {
    return request<void>(`/racks/${id}`, {
      method: "DELETE",
    });
  },

  getDevices(params?: { rackId?: string; labId?: string }) {
    return request<Device[]>("/devices", undefined, params);
  },

  getDocumentationPages(params?: { labId?: string }) {
    return request<DocumentationPage[]>("/documentation", undefined, params);
  },

  getDocumentationSources(labId: string) {
    return request<DocumentationSource[]>("/documentation/git/sources", undefined, { labId });
  },

  previewDocumentationSource(body: Pick<DocumentationSource, "labId" | "repository" | "branch" | "root"> & {
    token?: string;
    mapping?: Record<string, string>;
  }) {
    return request<DocumentationSyncPreview>("/documentation/git/preview", {
      method: "POST", body: JSON.stringify(body),
    });
  },

  applyDocumentationSource(labId: string, previewId: string) {
    return request<{ changed: number }>("/documentation/git/apply", {
      method: "POST", body: JSON.stringify({ labId, previewId }),
    });
  },

  getDocumentationAttachments(pageId: string, signal?: AbortSignal) {
    return request<DocumentationAttachment[]>(
      `/documentation/${encodeURIComponent(pageId)}/attachments`, { signal },
    );
  },

  createDocumentationAttachment(pageId: string, fileName: string, dataBase64: string) {
    return request<DocumentationAttachment>(
      `/documentation/${encodeURIComponent(pageId)}/attachments`,
      { method: "POST", body: JSON.stringify({ fileName, dataBase64 }) },
    );
  },

  downloadDocumentationAttachment(pageId: string, attachmentId: string) {
    return requestBlob(
      `/documentation/${encodeURIComponent(pageId)}/attachments/${encodeURIComponent(attachmentId)}/download`,
    );
  },

  deleteDocumentationAttachment(pageId: string, attachmentId: string) {
    return request<void>(
      `/documentation/${encodeURIComponent(pageId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" },
    );
  },

  createDocumentationPage(
    body: Omit<DocumentationPage, "id" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ) {
    return request<DocumentationPage>("/documentation", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDocumentationPage(id: string, body: DocumentationPagePatch) {
    return request<DocumentationPage>(`/documentation/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDocumentationPage(id: string) {
    return request<void>(`/documentation/${id}`, {
      method: "DELETE",
    });
  },

  getDeviceImages(params?: { deviceId?: string; labId?: string }) {
    return request<DeviceImage[]>("/device-images", undefined, params);
  },

  createDeviceImage(
    body: Omit<DeviceImage, "id" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ) {
    return request<DeviceImage>("/device-images", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDeviceImage(id: string, body: DeviceImagePatch) {
    return request<DeviceImage>(`/device-images/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDeviceImage(id: string) {
    return request<void>(`/device-images/${id}`, {
      method: "DELETE",
    });
  },

  getDeviceServices(params?: { deviceId?: string }) {
    return request<DeviceService[]>("/device-services", undefined, params);
  },

  createDeviceService(
    body: Omit<DeviceService, "id" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ) {
    return request<DeviceService>("/device-services", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDeviceService(id: string, body: DeviceServicePatch) {
    return request<DeviceService>(`/device-services/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDeviceService(id: string) {
    return request<void>(`/device-services/${id}`, {
      method: "DELETE",
    });
  },

  getReferenceImages(params?: {
    labId?: string;
    entityType?: ReferenceImageEntityType;
    entityId?: string;
  }) {
    return request<ReferenceImage[]>("/reference-images", undefined, params);
  },

  createReferenceImage(
    body: Omit<ReferenceImage, "id" | "labId" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ) {
    return request<ReferenceImage>("/reference-images", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateReferenceImage(id: string, body: ReferenceImagePatch) {
    return request<ReferenceImage>(`/reference-images/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteReferenceImage(id: string) {
    return request<void>(`/reference-images/${id}`, {
      method: "DELETE",
    });
  },

  getDeviceTypes() {
    return request<DeviceTypeDefinition[]>("/device-types");
  },

  getHardwareTemplates() {
    return request<{
      templates: HardwareTemplateV1[];
      defaults: HardwareTemplateDefault[];
    }>("/hardware-templates");
  },

  createHardwareTemplate(body: HardwareTemplateV1) {
    return request<HardwareTemplateV1>("/hardware-templates", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  // File contents are untrusted. The existing create route validates and
  // normalizes them before returning a template safe for editor previews.
  importHardwareTemplate(body: Record<string, unknown>) {
    return request<HardwareTemplateV1>("/hardware-templates", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateHardwareTemplate(id: string, body: HardwareTemplateV1) {
    return request<HardwareTemplateV1>(`/hardware-templates/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  duplicateHardwareTemplate(id: string, body: { id: string; name: string }) {
    return request<HardwareTemplateV1>(`/hardware-templates/${id}/duplicate`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  deleteHardwareTemplate(id: string) {
    return request<void>(`/hardware-templates/${id}`, { method: "DELETE" });
  },

  setHardwareTemplateDefault(deviceType: string, templateId: string) {
    return request<HardwareTemplateDefault>(
      `/hardware-templates/defaults/${deviceType}`,
      {
        method: "PUT",
        body: JSON.stringify({ templateId }),
      },
    );
  },

  clearHardwareTemplateDefault(deviceType: string) {
    return request<void>(`/hardware-templates/defaults/${deviceType}`, {
      method: "DELETE",
    });
  },

  getPhysicalLayouts(params?: { labId?: string; deviceId?: string }) {
    return request<DevicePhysicalLayout[]>(
      "/physical-layouts",
      undefined,
      params,
    );
  },

  getPhysicalLayout(deviceId: string) {
    return request<DevicePhysicalLayout>(`/physical-layouts/${deviceId}`);
  },

  previewPhysicalLayout(
    deviceId: string,
    body: {
      templateId?: string;
      moduleIds?: string[];
      bindings?: PortBindingV1[];
      preserveBindings?: boolean;
      customSnapshot?: ResolvedPhysicalLayoutV1;
    },
  ) {
    return request<PhysicalLayoutPreview>(
      `/physical-layouts/${deviceId}/preview`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  applyPhysicalLayout(
    deviceId: string,
    body: {
      templateId?: string;
      portFingerprint: string;
      moduleIds?: string[];
      bindings?: PortBindingV1[];
      approvedPortSlotIds?: string[];
      preserveBindings?: boolean;
      customSnapshot?: ResolvedPhysicalLayoutV1;
    },
  ) {
    return request<DevicePhysicalLayout & { createdPortIds: string[] }>(
      `/physical-layouts/${deviceId}/apply`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  bulkPreviewPhysicalLayouts(body: {
    deviceIds: string[];
    templateId: string;
    moduleIds?: string[];
  }) {
    return request<{ previews: PhysicalLayoutPreview[] }>(
      "/physical-layouts/bulk-preview",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  bulkApplyPhysicalLayouts(previews: PhysicalLayoutPreview[]) {
    return request<{ updated: number; layouts: DevicePhysicalLayout[] }>(
      "/physical-layouts/bulk-apply",
      {
        method: "POST",
        body: JSON.stringify({
          previews: previews.map((preview) => ({
            deviceId: preview.deviceId,
            templateId: preview.templateId,
            moduleIds: preview.moduleIds,
            portFingerprint: preview.portFingerprint,
            bindings: preview.bindings,
            preserveBindings: preview.preserveBindings,
          })),
        }),
      },
    );
  },

  getDeviceTypeUsage() {
    return request<DeviceTypeUsage[]>("/device-types/usage");
  },

  createDeviceType(body: { id?: string; label: string; parentType?: string }) {
    return request<DeviceTypeDefinition>("/device-types", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDeviceType(
    id: string,
    body: { label?: string; parentType?: string | null },
  ) {
    return request<DeviceTypeDefinition>(`/device-types/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDeviceType(id: string) {
    return request<void>(`/device-types/${id}`, {
      method: "DELETE",
    });
  },

  getVirtualSwitches(params?: { labId?: string; hostDeviceId?: string }) {
    return request<VirtualSwitch[]>("/virtual-switches", undefined, params);
  },

  createVirtualSwitch(body: Omit<VirtualSwitch, "id"> & { id?: string }) {
    return request<VirtualSwitch>("/virtual-switches", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateVirtualSwitch(id: string, body: VirtualSwitchPatch) {
    return request<VirtualSwitch>(`/virtual-switches/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteVirtualSwitch(id: string) {
    return request<void>(`/virtual-switches/${id}`, {
      method: "DELETE",
    });
  },

  getStackMemberLayout(id: string, memberId: string) {
    return request<{sourceTemplateId: string; snapshot: import("./types").ResolvedPhysicalLayoutV1; bindings: import("./types").PortBindingV1[]} | null>(`/devices/${id}/stack-members/${memberId}/physical-layout`);
  },
  previewStackMemberLayout(id: string, memberId: string, body: {templateId: string; moduleIds?: string[]; unassignedPortIds?: string[]; heightU?: number; bindings?: import("./types").PortBindingV1[]}) {
    return request<StackMemberLayoutPreview>(`/devices/${id}/stack-members/${memberId}/physical-layout/preview`, {method: "POST", body: JSON.stringify(body)});
  },
  applyStackMemberLayout(preview: StackMemberLayoutPreview, approvedPortSlotIds: string[], acceptHeightChange: boolean) {
    return request<{memberId: string; createdPortIds: string[]}>(`/devices/${preview.deviceId}/stack-members/${preview.memberId}/physical-layout/apply`, {method: "POST", body: JSON.stringify({...preview, approvedPortSlotIds, acceptHeightChange})});
  },
  getStackMembers(id: string) {
    return request<DeviceStackMember[]>(`/devices/${id}/stack-members`);
  },
  createStackMember(
    id: string,
    body: Omit<DeviceStackMember, "id" | "deviceId" | "position">,
  ) {
    return request<DeviceStackMember>(`/devices/${id}/stack-members`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },
  updateStackMember(
    id: string,
    memberId: string,
    body: Partial<DeviceStackMember>,
  ) {
    return request<DeviceStackMember>(
      `/devices/${id}/stack-members/${memberId}`,
      { method: "PATCH", body: JSON.stringify(body) },
    );
  },
  deleteStackMember(id: string, memberId: string) {
    return request<void>(`/devices/${id}/stack-members/${memberId}`, {
      method: "DELETE",
    });
  },
  reorderStackMembers(id: string, memberIds: string[]) {
    return request<DeviceStackMember[]>(`/devices/${id}/stack-members/order`, {
      method: "PUT",
      body: JSON.stringify({ memberIds }),
    });
  },
  getDevice(id: string) {
    return request<Device>(`/devices/${id}`);
  },

  createDevice(
    body: Omit<Device, "id"> & {
      id?: string;
      portTemplateId?: string;
      driveBayTemplateId?: string;
    },
  ) {
    return request<Device>("/devices", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDevice(
    id: string,
    body: DevicePatch & {
      portTemplateId?: string | null;
      driveBayTemplateId?: string | null;
      syncManagementAssignment?: boolean;
      ipAllocationMode?: IpAllocationMode;
      dhcpScopeId?: string | null;
    },
  ) {
    return request<Device>(`/devices/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  bulkUpdateDevices(body: {
    deviceIds: string[];
    changes: Record<string, unknown>;
  }) {
    return request<{ updated: number; devices: Device[] }>("/devices/bulk", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  deleteDevice(id: string) {
    return request<void>(`/devices/${id}`, {
      method: "DELETE",
    });
  },

  getPortTemplates() {
    return request<PortTemplate[]>("/ports/templates");
  },

  createPortTemplate(
    body: Omit<PortTemplate, "builtIn" | "id"> & { id?: string },
  ) {
    return request<PortTemplate>("/ports/templates", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updatePortTemplate(id: string, body: PortTemplatePatch) {
    return request<PortTemplate>(`/ports/templates/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deletePortTemplate(id: string) {
    return request<void>(`/ports/templates/${id}`, {
      method: "DELETE",
    });
  },

  getDriveBayTemplates() {
    return request<DriveBayTemplate[]>("/storage/drive-bay-templates");
  },

  createDriveBayTemplate(
    body: Omit<DriveBayTemplate, "builtIn" | "id"> & { id?: string },
  ) {
    return request<DriveBayTemplate>("/storage/drive-bay-templates", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDriveBayTemplate(id: string, body: DriveBayTemplatePatch) {
    return request<DriveBayTemplate>(`/storage/drive-bay-templates/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDriveBayTemplate(id: string) {
    return request<void>(`/storage/drive-bay-templates/${id}`, {
      method: "DELETE",
    });
  },

  getDriveSlots(params?: { labId?: string; deviceId?: string }) {
    return request<DriveSlot[]>("/storage/drive-slots", undefined, params);
  },

  applyDriveBayTemplate(body: { deviceId: string; templateId: string }) {
    return request<DriveSlot[]>("/storage/drive-slots/apply-template", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  createDriveSlot(
    body: Omit<DriveSlot, "id" | "driveId" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ) {
    return request<DriveSlot>("/storage/drive-slots", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDriveSlot(id: string, body: DriveSlotPatch) {
    return request<DriveSlot>(`/storage/drive-slots/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDriveSlot(id: string) {
    return request<void>(`/storage/drive-slots/${id}`, { method: "DELETE" });
  },

  getStorageObservations(labId: string, signal?: AbortSignal) {
    return request<StorageSource[]>(`/storage/observations/${encodeURIComponent(labId)}`, { signal });
  },
  saveStorageSource(labId: string, deviceId: string, data: { endpoint: string; enabled: boolean; apiKey?: string; clearKey?: boolean }) {
    return request<void>(`/storage/observations/${encodeURIComponent(labId)}/${encodeURIComponent(deviceId)}`, {
      method: "PUT", body: JSON.stringify(data),
    });
  },
  mapStorageDisk(labId: string, deviceId: string, data: { diskKey: string; driveId: string | null; automatic: boolean }) {
    return request<void>(`/storage/observations/${encodeURIComponent(labId)}/${encodeURIComponent(deviceId)}/mapping`, {
      method: "PUT", body: JSON.stringify(data),
    });
  },
  refreshStorage(labId: string, deviceId: string) {
    return request<void>(`/storage/observations/${encodeURIComponent(labId)}/${encodeURIComponent(deviceId)}/refresh`, {
      method: "POST",
    });
  },
  getStorageDrives(params?: { labId?: string; deviceId?: string }) {
    return request<StorageDrive[]>("/storage/drives", undefined, params);
  },

  createStorageDrive(
    body: Omit<
      StorageDrive,
      | "id"
      | "createdAt"
      | "updatedAt"
      | "deviceId"
      | "deviceHostname"
      | "slotName"
      | "slotSectionName"
      | "poolId"
      | "poolName"
    > & { id?: string },
  ) {
    return request<StorageDrive>("/storage/drives", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateStorageDrive(id: string, body: StorageDrivePatch) {
    return request<StorageDrive>(`/storage/drives/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  duplicateStorageDrive(id: string, serial?: string | null) {
    return request<StorageDrive>(`/storage/drives/${id}/duplicate`, {
      method: "POST",
      body: JSON.stringify({ serial: serial ?? null }),
    });
  },

  deleteStorageDrive(id: string) {
    return request<void>(`/storage/drives/${id}`, { method: "DELETE" });
  },

  getStoragePools(params?: { labId?: string; deviceId?: string }) {
    return request<StoragePool[]>("/storage/pools", undefined, params);
  },

  createStoragePool(
    body: Omit<StoragePool, "id" | "labId" | "createdAt" | "updatedAt"> & {
      id?: string;
    },
  ) {
    return request<StoragePool>("/storage/pools", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateStoragePool(id: string, body: StoragePoolPatch) {
    return request<StoragePool>(`/storage/pools/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  replaceStoragePoolDrive(
    poolId: string,
    body: {
      oldDriveId: string;
      replacement: Partial<StorageDrive>;
      deleteOld?: boolean;
    },
  ) {
    return request<{
      pool: StoragePool;
      replacement: StorageDrive;
      oldDrive: StorageDrive | null;
    }>(`/storage/pools/${poolId}/replace-drive`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  deleteStoragePool(id: string) {
    return request<void>(`/storage/pools/${id}`, { method: "DELETE" });
  },

  previewNetboxDeviceTypeImport(yaml: string) {
    return request<NetboxDeviceTypeImportPreview>(
      "/imports/netbox-device-type/preview",
      {
        method: "POST",
        body: JSON.stringify({ yaml }),
      },
    );
  },

  importNetboxDeviceType(input: {
    yaml: string;
    mode: "template" | "device";
    labId?: string;
    hostname?: string;
  }) {
    return request<
      | { mode: "template"; template: PortTemplate | null }
      | { mode: "device"; device: Device; ports: Port[] }
    >("/imports/netbox-device-type/import", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  previewDockerImport(input: {
    endpoint: string;
    labId?: string;
    token?: string;
    verifyTls?: boolean;
  }) {
    return request<{ containers: DockerContainerPreview[] }>(
      "/imports/docker/preview",
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  importDockerContainer(input: {
    endpoint: string;
    token?: string;
    verifyTls?: boolean;
    containerId: string;
    labId: string;
    hostDeviceId: string;
    hostname?: string;
  }) {
    return request<Device>("/imports/docker/import", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  syncDockerImports(input: { labId: string; sourceId?: string }) {
    return request<DockerStatusSyncResult>("/imports/docker/sync", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getDockerImportSources(labId: string) {
    return request<DockerImportSource[]>("/imports/docker/sources", undefined, {
      labId,
    });
  },

  getDockerStackMembers(labId: string, signal: AbortSignal) {
    return request<DockerStackMember[]>("/imports/docker/stacks", { signal }, { labId });
  },

  addDockhandSource(input: {
    labId: string; connectionId: string; environmentId: number;
    autoImportHostDeviceId: string; inventoryOptions: DockerImportSource["inventoryOptions"];
  }) {
    return request<DockerImportSource>("/imports/docker/dockhand", { method: "POST", body: JSON.stringify(input) });
  },

  updateDockerImportSource(
    id: string,
    input: Partial<Pick<DockerImportSource, "enabled" | "verifyTls" | "autoImportHostDeviceId" | "inventoryOptions">>,
  ) {
    return request<DockerImportSource>(`/imports/docker/sources/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  getDocumentationLinks(params?: { deviceId?: string; pageId?: string }) {
    return request<DocumentationDeviceLink[]>(
      "/documentation/links",
      undefined,
      params,
    );
  },

  linkDocumentationDevice(pageId: string, deviceId: string) {
    return request<DocumentationDeviceLink>(
      `/documentation/${pageId}/device-links`,
      {
        method: "POST",
        body: JSON.stringify({ deviceId }),
      },
    );
  },

  unlinkDocumentationDevice(pageId: string, deviceId: string) {
    return request<void>(`/documentation/${pageId}/device-links/${deviceId}`, {
      method: "DELETE",
    });
  },

  getPorts(params?: { deviceId?: string }) {
    return request<Port[]>("/ports", undefined, params);
  },

  createPort(body: Omit<Port, "id"> & { id?: string }) {
    return request<Port>("/ports", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updatePort(id: string, body: PortPatch) {
    return request<Port>(`/ports/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deletePort(id: string) {
    return request<void>(`/ports/${id}`, {
      method: "DELETE",
    });
  },

  createPortAggregate(body: PortAggregateInput) {
    return request<PortAggregatePayload>("/port-aggregates", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updatePortAggregate(id: string, body: PortAggregatePatch) {
    return request<PortAggregatePayload>(`/port-aggregates/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deletePortAggregate(id: string) {
    return request<void>(`/port-aggregates/${id}`, {
      method: "DELETE",
    });
  },

  getPortLinks() {
    return request<PortLink[]>("/port-links");
  },

  createPortLink(body: PortLinkCreate) {
    return request<PortLink>("/port-links", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updatePortLink(id: string, body: PortLinkPatch) {
    return request<PortLink>(`/port-links/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  bulkUpdatePortLinks(body: { linkIds: string[]; changes: PortLinkBulkPatch }) {
    return request<{ updated: number; links: PortLink[] }>("/port-links/bulk", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  deletePortLink(id: string) {
    return request<void>(`/port-links/${id}`, {
      method: "DELETE",
    });
  },

  getNetworkSegments(params?: { labId?: string }) {
    return request<NetworkSegment[]>("/network-segments", undefined, params);
  },

  createNetworkSegment(body: Omit<NetworkSegment, "id">) {
    return request<NetworkSegment>("/network-segments", { method: "POST", body: JSON.stringify(body) });
  },

  renameNetworkSegment(id: string, name: string) {
    return request<NetworkSegment>(`/network-segments/${encodeURIComponent(id)}`, {
      method: "PATCH", body: JSON.stringify({ name }),
    });
  },

  deleteNetworkSegment(id: string) {
    return request<void>(`/network-segments/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  getVlans(params?: { labId?: string }) {
    return request<Vlan[]>("/vlans", undefined, params);
  },

  createVlan(body: VlanFields & { id?: string }) {
    return request<Vlan>("/vlans", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateVlan(id: string, body: VlanPatch) {
    return request<Vlan>(`/vlans/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteVlan(id: string) {
    return request<void>(`/vlans/${id}`, {
      method: "DELETE",
    });
  },

  getVlanRanges(params?: { labId?: string }) {
    return request<VlanRange[]>("/vlans/ranges", undefined, params);
  },

  createVlanRange(body: Omit<VlanRange, "id"> & { id?: string }) {
    return request<VlanRange>("/vlans/ranges", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateVlanRange(id: string, body: VlanRangePatch) {
    return request<VlanRange>(`/vlans/ranges/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteVlanRange(id: string) {
    return request<void>(`/vlans/ranges/${id}`, {
      method: "DELETE",
    });
  },

  getSubnets(params?: { labId?: string }) {
    return request<Subnet[]>("/subnets", undefined, params);
  },

  createSubnet(body: Omit<Subnet, "id" | "integrity"> & { id?: string }) {
    return request<Subnet>("/subnets", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  createNetwork(body: NetworkCreateInput) {
    return request<NetworkCreateResult>("/networks", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateSubnet(id: string, body: SubnetPatch) {
    return request<Subnet>(`/subnets/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteSubnet(id: string) {
    return request<void>(`/subnets/${id}`, {
      method: "DELETE",
    });
  },

  getDhcpScopes(params?: { subnetId?: string }) {
    return request<DhcpScope[]>("/dhcp-scopes", undefined, params);
  },

  createDhcpScope(body: Omit<DhcpScope, "id"> & { id?: string }) {
    return request<DhcpScope>("/dhcp-scopes", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDhcpScope(id: string, body: DhcpScopePatch) {
    return request<DhcpScope>(`/dhcp-scopes/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDhcpScope(id: string) {
    return request<void>(`/dhcp-scopes/${id}`, {
      method: "DELETE",
    });
  },

  getIpZones(params?: { subnetId?: string }) {
    return request<IpZone[]>("/ip-zones", undefined, params);
  },

  createIpZone(body: Omit<IpZone, "id"> & { id?: string }) {
    return request<IpZone>("/ip-zones", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateIpZone(id: string, body: IpZonePatch) {
    return request<IpZone>(`/ip-zones/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteIpZone(id: string) {
    return request<void>(`/ip-zones/${id}`, {
      method: "DELETE",
    });
  },

  getIpAssignments(params?: { subnetId?: string; deviceId?: string }) {
    return request<IpAssignment[]>("/ip-assignments", undefined, params);
  },

  createIpAssignment(body: Omit<IpAssignment, "id"> & { id?: string }) {
    return request<IpAssignment>("/ip-assignments", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateIpAssignment(id: string, body: IpAssignmentPatch) {
    return request<IpAssignment>(`/ip-assignments/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteIpAssignment(id: string) {
    return request<void>(`/ip-assignments/${id}`, {
      method: "DELETE",
    });
  },

  getAuditLog(params?: {
    entityId?: string;
    entityType?: string;
    limit?: number;
    labId?: string;
    action?: string;
    search?: string;
    beforeTs?: string;
    beforeId?: string;
  }) {
    return request<AuditEntry[]>("/audit-log", undefined, params);
  },

  getAuditLogSummary(params: { labId: string; action?: string; search?: string }) {
    return request<AuditLogSummary>("/audit-log/summary", undefined, params);
  },

  createAuditEntry(
    body: Omit<AuditEntry, "id" | "ts" | "user"> & {
      id?: string;
      ts?: string;
      user?: string;
    },
  ) {
    return request<AuditEntry>("/audit-log", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getAvailabilityHistory(params: { labId: string; deviceId?: string; monitorId?: string; before?: number }) {
    return request<AvailabilityHistoryData>("/device-monitors/history", undefined, params);
  },

  setAvailabilityPolicy(body: { labId: string; retentionDays: number; notifyInventory: boolean }) {
    return request<AvailabilityHistoryData["policy"]>("/device-monitors/history/settings", {
      method: "POST", body: JSON.stringify(body),
    });
  },

  setMaintenance(body: { deviceId: string; startsAt?: string; endsAt: string | null }) {
    return request<{ ok: boolean }>("/device-monitors/history/maintenance", {
      method: "POST", body: JSON.stringify(body),
    });
  },

  getDeviceMonitors(params?: { deviceId?: string }) {
    return request<DeviceMonitor[]>("/device-monitors", undefined, params);
  },

  createDeviceMonitor(body: { deviceId: string } & MonitorPatch) {
    return request<DeviceMonitor>("/device-monitors", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDeviceMonitor(id: string, body: MonitorPatch) {
    return request<DeviceMonitor>(`/device-monitors/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDeviceMonitor(id: string) {
    return request<void>(`/device-monitors/${id}`, {
      method: "DELETE",
    });
  },

  discoverSnmpInterfaces(body: {
    monitorId?: string;
    deviceId: string;
    target?: string;
    port?: number;
    snmpVersion?: "1" | "2c" | "3";
    snmpCommunity?: string;
    snmpCredentialId?: string;
    timeoutMs?: number;
  }) {
    return request<{
      deviceId: string;
      target: string;
      interfaces: DiscoveredSnmpInterface[];
    }>("/device-monitors/snmp/discover-interfaces", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  setSnmpPortBinding(body: {
    deviceId: string;
    ifIndex: number;
    portId: string | null;
    expectedPortIds: string[];
    expectedMonitorPorts: Record<string, string | null>;
  }) {
    return request<void>("/device-monitors/snmp/port-binding", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  importSnmpInterfaceMonitors(body: {
    monitorId?: string;
    deviceId: string;
    target?: string;
    port?: number;
    snmpVersion?: "1" | "2c" | "3";
    snmpCommunity?: string;
    snmpCredentialId?: string;
    timeoutMs?: number;
    ifIndexes?: number[];
    skipExisting?: boolean;
    intervalMs?: number;
    expectedOperStatus?: string;
  }) {
    return request<{
      created: DeviceMonitor[];
      skippedIfIndexes: number[];
      createdCount: number;
      skippedCount: number;
      linkedPortIds: string[];
    }>("/device-monitors/snmp/import-interfaces", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getSnmpTrapStatus() {
    return request<SnmpTrapReceiverStatus>("/snmp-traps/status");
  },

  getSnmpTrapLog(params?: {
    labId?: string;
    deviceId?: string;
    limit?: number;
    offset?: number;
  }) {
    return request<SnmpTrapLogEntry[]>("/snmp-traps/log", undefined, params);
  },

  runAllDeviceMonitors() {
    return request<{ results: DeviceMonitor[] }>("/device-monitors/run", {
      method: "POST",
    });
  },

  runDeviceMonitorsForDevice(deviceId: string) {
    return request<{ results: DeviceMonitor[] }>(
      `/device-monitors/run/${deviceId}`,
      {
        method: "POST",
      },
    );
  },

  runDeviceMonitor(id: string) {
    return request<DeviceMonitor>(`/device-monitors/${id}/run`, {
      method: "POST",
    });
  },

  getSnmpCredentials(params?: { labId?: string }) {
    return request<SnmpCredential[]>("/snmp-credentials", undefined, params);
  },

  createSnmpCredential(body: {
    labId: string;
    name: string;
    version: "1" | "2c" | "3";
    community?: string;
    v3User?: string;
    v3AuthProto?: "MD5" | "SHA";
    v3AuthPassword?: string;
    v3PrivProto?: "none" | "AES128";
    v3PrivPassword?: string;
    v3Context?: string;
  }) {
    return request<SnmpCredential>("/snmp-credentials", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateSnmpCredential(
    id: string,
    body: Partial<{
      name: string;
      version: "1" | "2c" | "3";
      community: string | null;
      v3User: string | null;
      v3AuthProto: "MD5" | "SHA" | null;
      v3AuthPassword: string | null;
      v3PrivProto: "none" | "AES128" | null;
      v3PrivPassword: string | null;
      v3Context: string | null;
      clearCommunity: boolean;
      clearV3AuthPassword: boolean;
      clearV3PrivPassword: boolean;
    }>,
  ) {
    return request<SnmpCredential>(`/snmp-credentials/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteSnmpCredential(id: string) {
    return request<void>(`/snmp-credentials/${id}`, { method: "DELETE" });
  },

  testSnmpCredential(
    id: string,
    body: { target: string; port?: number; timeoutMs?: number },
  ) {
    return request<{
      oid: string;
      value: string;
      type: string;
      target: string;
      version: string;
    }>(`/snmp-credentials/${id}/test`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getSnmpSyncProfiles() {
    return request<SnmpSyncProfile[]>("/snmp-sync/profiles");
  },

  previewSnmpSync(body: {
    deviceId: string;
    profileId: string;
    policy?: SnmpSyncPreview["policy"];
    target?: string;
    port?: number;
    timeoutMs?: number;
    snmpCredentialId?: string;
    snmpVersion?: "1" | "2c" | "3";
    snmpCommunity?: string;
  }) {
    return request<SnmpSyncPreview>("/snmp-sync/preview", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  applySnmpSync(body: {
    preview: SnmpSyncPreview;
    policy?: SnmpSyncPreview["policy"];
    allowDeletes?: boolean;
  }) {
    return request<SnmpSyncApplyResult>("/snmp-sync/apply", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getSnmpSyncSchedules() {
    return request<SnmpSyncSchedule[]>("/snmp-sync/schedules");
  },

  createSnmpSyncSchedule(body: {
    deviceId: string;
    profileId: string;
    policy: SnmpSyncSchedule["policy"];
    intervalMs: number;
    enabled: boolean;
  }) {
    return request<SnmpSyncSchedule>("/snmp-sync/schedules", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateSnmpSyncSchedule(
    id: string,
    body: Partial<
      Pick<SnmpSyncSchedule, "profileId" | "policy" | "intervalMs" | "enabled">
    >,
  ) {
    return request<SnmpSyncSchedule>(`/snmp-sync/schedules/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteSnmpSyncSchedule(id: string) {
    return request<void>(`/snmp-sync/schedules/${id}`, { method: "DELETE" });
  },

  getGwnWireless(labId: string, signal?: AbortSignal) {
    return request<{ snapshots: GwnWirelessSnapshot[] }>(
      "/integrations/gwn/wireless", { signal }, { labId },
    );
  },

  getIntegrationProviders() {
    return request<IntegrationProviderInfo[]>("/integrations/providers");
  },

  getIntegrationConnections(params?: { labId?: string }) {
    return request<IntegrationConnection[]>(
      "/integrations/connections",
      undefined,
      params,
    );
  },

  createIntegrationConnection(body: {
    labId: string;
    provider: IntegrationConnection["provider"];
    name: string;
    baseUrl: string;
    options?: IntegrationConnection["options"];
    authKind?: IntegrationConnection["authKind"];
    authId?: string;
    authSecret: string;
    siteRef?: string;
    scopeRefs?: string[];
    verifyTls?: boolean;
    enabled?: boolean;
    syncVlans?: boolean;
    syncSubnets?: boolean;
    syncDhcp?: boolean;
    syncSwitches?: boolean;
    syncGateways?: boolean;
    syncAccessPoints?: boolean;
    syncHosts?: boolean;
    syncGuests?: boolean;
    syncWifi?: boolean;
  }) {
    return request<IntegrationConnection>("/integrations/connections", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  discoverIntegrationScopes(body: {
    connectionId?: string;
    labId?: string;
    provider?: IntegrationConnection["provider"];
    baseUrl?: string;
    options?: IntegrationConnection["options"];
    authKind?: IntegrationConnection["authKind"];
    authId?: string;
    authSecret?: string;
    verifyTls?: boolean;
  }) {
    return request<{
      result: IntegrationTestResult;
      scopeKind: IntegrationScopeKind | null;
      scopes: IntegrationScope[];
    }>("/integrations/discover-scopes", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateIntegrationConnection(
    id: ID,
    body: Partial<{
      name: string;
      baseUrl: string;
      options: NonNullable<IntegrationConnection["options"]>;
      authKind: IntegrationConnection["authKind"];
      authId: string | null;
      authSecret: string;
      siteRef: string | null;
      scopeRefs: string[];
      verifyTls: boolean;
      enabled: boolean;
      syncVlans: boolean;
      syncSubnets: boolean;
      syncDhcp: boolean;
      syncSwitches: boolean;
      syncGateways: boolean;
      syncAccessPoints: boolean;
      syncHosts: boolean;
      syncGuests: boolean;
      syncWifi: boolean;
      clearSecret: boolean;
    }>,
  ) {
    return request<IntegrationConnection>(`/integrations/connections/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteIntegrationConnection(id: ID) {
    return request<void>(`/integrations/connections/${id}`, {
      method: "DELETE",
    });
  },

  testIntegrationConnection(id: ID) {
    return request<{
      connection: IntegrationConnection | null;
      result: IntegrationTestResult;
    }>(`/integrations/connections/${id}/test`, { method: "POST" });
  },

  getProxmoxObservations(id: ID, signal?: AbortSignal) {
    return request<ProxmoxObservation[]>(`/integrations/connections/${id}/proxmox-observations`, { signal });
  },
  getProxmoxSyncReviews(id: ID, signal?: AbortSignal) {
    return request<ProxmoxSyncReview[]>(`/integrations/connections/${encodeURIComponent(id)}/proxmox-sync-reviews`, { signal });
  },
  decideProxmoxSyncReview(id: ID, deviceId: ID, decision: "apply" | "dismiss", token: string, signal?: AbortSignal) {
    return request<void>(`/integrations/connections/${encodeURIComponent(id)}/proxmox-sync-reviews/${encodeURIComponent(deviceId)}`, {
      method: "POST", body: JSON.stringify({ decision, token }), signal,
    });
  },
  previewProxmoxObservation(id: ID, vmid: number, signal?: AbortSignal) {
    return request<ProxmoxGuestObservation>(`/integrations/connections/${id}/proxmox-observations/preview`, {
      method: "POST", body: JSON.stringify({ vmid }), signal,
    });
  },
  linkProxmoxObservation(id: ID, guest: ProxmoxGuestObservation, deviceId: ID, signal?: AbortSignal) {
    return request<ProxmoxObservation>(`/integrations/connections/${id}/proxmox-observations`, {
      method: "POST", body: JSON.stringify({ ...guest, deviceId }), signal,
    });
  },
  refreshProxmoxObservation(id: ID, observationId: ID, signal?: AbortSignal) {
    return request<ProxmoxObservation>(
      `/integrations/connections/${id}/proxmox-observations/${observationId}/refresh`, { method: "POST", signal },
    );
  },
  unlinkProxmoxObservation(id: ID, observationId: ID, signal?: AbortSignal) {
    return request<void>(`/integrations/connections/${id}/proxmox-observations/${observationId}`, { method: "DELETE", signal });
  },

  getExternalHealth(id: ID) { return request<ExternalHealthView>(`/integrations/connections/${id}/readings`); },
  refreshExternalHealth(id: ID) { return request<ExternalHealthView>(`/integrations/connections/${id}/refresh`,{method:"POST"}); },
  setExternalPolling(id: ID, enabled: boolean, intervalSeconds: number) { return request<ExternalHealthView>(`/integrations/connections/${id}/health-polling`,{method:"PUT",body:JSON.stringify({enabled,intervalSeconds})}); },
  bindExternalRecord(id: ID, body: {providerRecordId:string;deviceId:string;sourceIdentity:string;expectedDeviceId?:string}) { return request<ExternalHealthView>(`/integrations/connections/${id}/bindings`,{method:"POST",body:JSON.stringify(body)}); },
  unbindExternalRecord(id: ID, bindingId: string, expectedDeviceId: string) { return request<ExternalHealthView>(`/integrations/connections/${id}/bindings/${bindingId}`,{method:"DELETE",body:JSON.stringify({expectedDeviceId})}); },
  createExternalMonitor(id: ID,bindingId:string,readingKey:string) { return request<ExternalHealthView>(`/integrations/connections/${id}/external-monitors`,{method:"POST",body:JSON.stringify({bindingId,readingKey,enabled:false,alertOnDegraded:false})}); },
  updateExternalMonitor(id: ID,monitorId:string,body:{enabled?:boolean;alertOnDegraded?:boolean}) { return request<ExternalHealthView>(`/integrations/connections/${id}/external-monitors/${monitorId}`,{method:"PATCH",body:JSON.stringify(body)}); },
  pullIntegrationInventory(id: ID, body?: { mode?: IntegrationAutoSyncMode }) {
    return request<IntegrationInventoryResponse>(
      `/integrations/connections/${id}/inventory`,
      { method: "POST", body: JSON.stringify(body ?? {}) },
    );
  },

  applyIntegrationPreview(id: ID, body: { previewToken: string }) {
    return request<SnmpSyncApplyResult>(
      `/integrations/connections/${id}/apply`,
      { method: "POST", body: JSON.stringify(body) },
    );
  },

  applyIntegrationDevices(
    id: ID,
    body: { snapshotToken: string; selectedProviderRecordIds: string[] },
  ) {
    return request<IntegrationDeviceSyncResult>(
      `/integrations/connections/${id}/apply-devices`,
      { method: "POST", body: JSON.stringify(body) },
    );
  },

  getIntegrationSchedules(params?: { connectionId?: string }) {
    return request<IntegrationSyncSchedule[]>(
      "/integrations/schedules",
      undefined,
      params,
    );
  },

  createIntegrationSchedule(body: {
    connectionId: string;
    name: string;
    enabled?: boolean;
    mode?: IntegrationSyncSchedule["mode"];
    cron: string;
    labIds?: string[];
  }) {
    return request<IntegrationSyncSchedule>("/integrations/schedules", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateIntegrationSchedule(
    id: ID,
    body: Partial<{
      name: string;
      enabled: boolean;
      mode: IntegrationSyncSchedule["mode"];
      cron: string;
      labIds: string[];
    }>,
  ) {
    return request<IntegrationSyncSchedule>(`/integrations/schedules/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteIntegrationSchedule(id: ID) {
    return request<void>(`/integrations/schedules/${id}`, {
      method: "DELETE",
    });
  },

  runIntegrationSchedule(id: ID) {
    return request<{
      result: { status: "ok" | "error" | "drift"; message: string };
      schedule: IntegrationSyncSchedule | null;
    }>(`/integrations/schedules/${id}/run`, { method: "POST" });
  },

  getDiscoveredDevices(params?: { labId?: string; status?: string }) {
    return request<DiscoveredDevice[]>("/discovery", undefined, params);
  },

  scanDiscoveredDevices(body: { labId: string; cidr: string; neighborInterface?: string | null }) {
    return request<DiscoveryScanJobResponse>("/discovery/scan", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getDiscoveryScanJob(id: string) {
    return request<DiscoveryScanJobResponse>(`/discovery/scan-jobs/${id}`);
  },

  getDiscoveryScanSchedules(params?: { labId?: string }) {
    return request<DiscoveryScanSchedule[]>(
      "/discovery/schedules",
      undefined,
      params,
    );
  },

  createDiscoveryScanSchedule(
    body: Omit<
      DiscoveryScanSchedule,
      | "id"
      | "lastRunAt"
      | "lastResult"
      | "lastMessage"
      | "createdAt"
      | "updatedAt"
    > & { id?: string },
  ) {
    return request<DiscoveryScanSchedule>("/discovery/schedules", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateDiscoveryScanSchedule(id: string, body: DiscoveryScanSchedulePatch) {
    return request<DiscoveryScanSchedule>(`/discovery/schedules/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  runDiscoveryScanSchedule(id: string) {
    return request<DiscoveryScanJobResponse>(`/discovery/schedules/${id}/run`, {
      method: "POST",
    });
  },

  deleteDiscoveryScanSchedule(id: string) {
    return request<void>(`/discovery/schedules/${id}`, {
      method: "DELETE",
    });
  },

  updateDiscoveredDevice(id: string, body: DiscoveredDevicePatch) {
    return request<DiscoveredDevice>(`/discovery/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteDiscoveredDevice(id: string) {
    return request<void>(`/discovery/${id}`, {
      method: "DELETE",
    });
  },

  getWifiControllers(params?: { labId?: string }) {
    return request<WifiController[]>("/wifi/controllers", undefined, params);
  },

  createWifiController(body: Omit<WifiController, "id"> & { id?: string }) {
    return request<WifiController>("/wifi/controllers", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateWifiController(id: string, body: WifiControllerPatch) {
    return request<WifiController>(`/wifi/controllers/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteWifiController(id: string) {
    return request<void>(`/wifi/controllers/${id}`, {
      method: "DELETE",
    });
  },

  getWifiSsids(params?: { labId?: string }) {
    return request<WifiSsid[]>("/wifi/ssids", undefined, params);
  },

  createWifiSsid(body: Omit<WifiSsid, "id"> & { id?: string }) {
    return request<WifiSsid>("/wifi/ssids", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateWifiSsid(id: string, body: WifiSsidPatch) {
    return request<WifiSsid>(`/wifi/ssids/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteWifiSsid(id: string) {
    return request<void>(`/wifi/ssids/${id}`, {
      method: "DELETE",
    });
  },

  getWifiAccessPoints(params?: { labId?: string }) {
    return request<WifiAccessPoint[]>("/wifi/access-points", undefined, params);
  },

  saveWifiAccessPoint(deviceId: string, body: WifiAccessPointPatch) {
    return request<WifiAccessPoint>(`/wifi/access-points/${deviceId}`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  },

  getWifiRadios(params?: { labId?: string; apDeviceId?: string }) {
    return request<WifiRadio[]>("/wifi/radios", undefined, params);
  },

  createWifiRadio(body: Omit<WifiRadio, "id"> & { id?: string }) {
    return request<WifiRadio>("/wifi/radios", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateWifiRadio(id: string, body: WifiRadioPatch) {
    return request<WifiRadio>(`/wifi/radios/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteWifiRadio(id: string) {
    return request<void>(`/wifi/radios/${id}`, {
      method: "DELETE",
    });
  },

  getWifiClientAssociations(params?: { labId?: string; apDeviceId?: string }) {
    return request<WifiClientAssociation[]>(
      "/wifi/associations",
      undefined,
      params,
    );
  },

  saveWifiClientAssociation(
    clientDeviceId: string,
    body: WifiClientAssociationPatch,
  ) {
    return request<WifiClientAssociation>(
      `/wifi/associations/${clientDeviceId}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      },
    );
  },

  deleteWifiClientAssociation(clientDeviceId: string) {
    return request<void>(`/wifi/associations/${clientDeviceId}`, {
      method: "DELETE",
    });
  },
};
