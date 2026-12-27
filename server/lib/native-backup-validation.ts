import { validGwnWireless } from "./integrations/gwn-model.js";
import { MACHINE_COLUMNS, validMachineState } from "./machine-schema.js";
import { IPAM_COLUMNS, validateStoredIpam } from "./ipam-schema.js";
import { AVAILABILITY_COLUMNS, validAvailabilityScope } from "./availability-schema.js";
import { isDeepStrictEqual } from "node:util";
import { validateStoredProxmoxObservations } from "./integrations/proxmox-observation-model.js";
import { validateStoredProxmoxSyncRecords } from "./integrations/proxmox-sync-review-model.js";
import { validateStoredExternalHealth } from "./integrations/external-health-validation.js";
import { storedInventoryOptions, storedNetwork } from "./docker-observations.js";
import { DOCKER_STACK_CHECK_SQL } from "./docker-stack.js";
import { validateDocumentationPdf } from "./documentation-pdf.js";
import { validateStoredDocumentation } from "./documentation-model.js";
import { validateStoredFloorplans } from "./floorplans.js";
import { validateStorageSources } from "./storage-observation-model.js";
import { validateStoredCanvas } from "./logical-canvas.js";
import { validateStoredTopology } from "./topology-schema.js";
import { validatePublicReferenceRows } from "./public-references.js";
import { parsePendingAlertState, PENDING_ALERT_FIELDS } from './notification-state.js';
import { optionalHeaderColor, optionalLabelPosition } from "./presentation.js";
import { parseCableRouteMode, decodeCableRouteGuides, assertCableGuideReferences } from "./cable-routing.js";
import { validateStackIntegrity } from "./stack-integrity.js";
import type Database from "better-sqlite3";
import { parseAuditLabIds } from "./audit-scope.js";
import { CURRENT_SCHEMA_VERSION } from "../schema-version.js";

export const CURRENT_RACKPAD_SCHEMA_COLUMNS = {
  ...IPAM_COLUMNS,
  ...AVAILABILITY_COLUMNS,
  ...MACHINE_COLUMNS,
  gwnWireless: ["connectionId", "observedAt", "snapshot"],
  appSettings: ["key", "value", "updatedAt"],
  auditLog: ["id", "ts", "user", "action", "entityType", "entityId", "summary", "labIds"],
  deviceImages: [
    "id",
    "deviceId",
    "label",
    "fileName",
    "mimeType",
    "dataUrl",
    "notes",
    "createdAt",
    "updatedAt",
  ],
  deviceMonitors: [
    "id",
    "deviceId",
    "name",
    "type",
    "target",
    "port",
    "path",
    "intervalMs",
    "enabled",
    "sortOrder",
    "lastCheckAt",
    "lastResult",
    "lastMessage",
    "lastAlertAt",
    "snmpVersion",
    "snmpCommunity",
    "snmpOid",
    "snmpExpectedValue",
    "portId",
    "snmpIfIndex",
    "snmpMatchMode",
    "snmpCredentialId",
    "ignoreTlsErrors",
    "snmpCommunityEnc",
    ...PENDING_ALERT_FIELDS,
    "observedLinkSpeedMbps",
  ],
  deviceServices: [
    "id",
    "deviceId",
    "name",
    "serviceType",
    "ipAssignmentId",
    "portId",
    "vlanId",
    "monitorId",
    "url",
    "notes",
    "createdAt",
    "updatedAt",
    "networkPort",
    "transportProtocol",
  ],
  devicePhysicalLayouts: [
    "deviceId",
    "sourceTemplateId",
    "status",
    "snapshot",
    "bindings",
    "portFingerprint",
    "createdAt",
    "updatedAt",
  ],
  deviceStackMemberLayouts: ["memberId", "sourceTemplateId", "status", "snapshot", "bindings", "portFingerprint", "createdAt", "updatedAt"],
  deviceStackMembers: ["id", "deviceId", "position", "name", "manufacturer", "model", "serial", "heightU", "status", "notes"],
  deviceStackMemberMacs: ["memberId", "label", "macAddress"],
  devices: [
    "id",
    "labId",
    "rackId",
    "hostname",
    "displayName",
    "deviceType",
    "manufacturer",
    "model",
    "serial",
    "managementIp",
    "status",
    "startU",
    "heightU",
    "face",
    "tags",
    "notes",
    "lastSeen",
    "placement",
    "parentDeviceId",
    "cpuCores",
    "memoryGb",
    "storageGb",
    "specs",
    "roomId",
    "macAddress",
    "networkMode",
    "snmpCredentialId",
    "rackSlot",
    "ignoreDuplicateMac",
    "rackMountKind",
    "rackColumn",
    "rackColumnSpan",
    "shelfX",
    "shelfY",
    "shelfWidth",
    "shelfHeight",
    "shelfOrientation",
    "rackSide",
    "labelPosition",
    "publicReference",
  ],
  dhcpScopes: [
    "id",
    "subnetId",
    "name",
    "startIp",
    "endIp",
    "gateway",
    "dnsServers",
    "description",
  ],
  discoveredDevices: [
    "id",
    "labId",
    "ipAddress",
    "hostname",
    "displayName",
    "deviceType",
    "placement",
    "source",
    "status",
    "notes",
    "importedDeviceId",
    "lastSeen",
    "lastScannedAt",
    "macAddress",
    "vendor",
    "technicalRole",
    "technicalReason",
    "placementHint",
  ],
  discoveryScanSchedules: [
    "id",
    "labId",
    "name",
    "cidr",
    "intervalMs",
    "enabled",
    "lastRunAt",
    "lastResult",
    "lastMessage",
    "createdAt",
    "updatedAt",
    "neighborInterface",
  ],
  dockerContainerLinks: [
    "deviceId",
    "sourceId",
    "containerId",
    "containerName",
    "image",
    "state",
    "status",
    "lastSyncedAt",
    "createdAt",
    "updatedAt",
    "stackKind",
    "stackName",
    "networkObservations",
  ],
  dockerImportSources: [
    "id",
    "labId",
    "name",
    "endpoint",
    "tokenEnc",
    "lastSyncAt",
    "lastSyncStatus",
    "lastSyncMessage",
    "createdAt",
    "updatedAt",
    "enabled",
    "verifyTls",
    "autoImportHostDeviceId",
    "inventoryOptions",
  ],
  integrationRecordBindings: ["id","connectionId","providerRecordId","deviceId","sourceIdentity","updatedAt"],
  integrationLatestReadings: ["connectionId","providerRecordId","recordName","readingKey","label","value","unit","health","observedAt","collectedAt","collectionError"],
  externalMonitorMappings: ["monitorId","bindingId","readingKey","alertOnDegraded"],
  integrationConnections: [
    "id",
    "labId",
    "provider",
    "name",
    "baseUrl",
    "authKind",
    "authId",
    "authSecretEnc",
    "siteRef",
    "verifyTls",
    "enabled",
    "syncVlans",
    "syncSubnets",
    "syncDhcp",
    "lastStatus",
    "lastCheckedAt",
    "lastError",
    "lastSummary",
    "createdAt",
    "updatedAt",
    "autoSyncEnabled",
    "autoSyncMode",
    "autoSyncCron",
    "autoSyncLabIds",
    "autoSyncFailureCount",
    "autoSyncPausedUntil",
    "lastAutoSyncAt",
    "lastAutoSyncStatus",
    "lastAutoSyncMessage",
    "scopeRefs",
    "syncDevices",
    "syncWifi",
    "syncSwitches",
    "syncGateways",
    "syncAccessPoints",
    "syncHosts",
    "syncGuests",
    "healthPollingEnabled","healthIntervalSeconds","healthLastCheckedAt","healthLastError","options",
  ],
  integrationSyncSchedules: [
    "id",
    "connectionId",
    "name",
    "enabled",
    "mode",
    "cron",
    "labIds",
    "failureCount",
    "pausedUntil",
    "lastRunAt",
    "lastRunStatus",
    "lastRunMessage",
    "createdAt",
    "updatedAt",
  ],
  documentationAttachments: ["id", "documentationPageId", "fileName", "dataBase64", "byteLength", "createdAt"],
  documentationSources: ["id", "labId", "repository", "branch", "root", "treeSha", "syncedAt"],
  documentationPageMetadata: ["pageId", "folder", "position", "pageType", "tags", "derived", "sourceId", "sourcePath", "blobSha", "syncedHash"],
  documentationDeviceLinks: [
    "id",
    "documentationPageId",
    "deviceId",
    "createdAt",
  ],
  documentationPages: [
    "id",
    "labId",
    "title",
    "content",
    "createdAt",
    "updatedAt",
  ],
  driveBayTemplates: [
    "id",
    "name",
    "description",
    "deviceTypes",
    "sections",
    "createdAt",
    "updatedAt",
  ],
  driveSlots: [
    "id",
    "deviceId",
    "name",
    "sectionName",
    "sectionOrder",
    "position",
    "slotType",
    "face",
    "layout",
    "columns",
    "driveId",
    "createdAt",
    "updatedAt",
  ],
  hardwareTemplateDefaults: ["deviceType", "templateId", "updatedAt"],
  hardwareTemplates: [
    "id",
    "name",
    "description",
    "category",
    "deviceTypes",
    "definition",
    "createdAt",
    "updatedAt",
  ],
  ipAssignments: [
    "id",
    "subnetId",
    "ipAddress",
    "assignmentType",
    "deviceId",
    "portId",
    "vmId",
    "containerId",
    "hostname",
    "description",
    "allocationMode",
    "dhcpScopeId",
    "skipDiscovery",
  ],
  ipZones: ["id", "subnetId", "kind", "startIp", "endIp", "description"],
  labs: ["id", "name", "description", "location"],
  oidcIdentities: [
    "issuer",
    "subject",
    "userId",
    "email",
    "displayName",
    "createdAt",
    "updatedAt",
    "roleRecheckRequired",
  ],
  portLinks: [
    "id",
    "fromPortId",
    "toPortId",
    "cableType",
    "cableLength",
    "color",
    "notes",
    "label",
    "visible",
    "routeWaypoints",
    "routeMode",
    "routeGuides",
    "publicReference",
  ],
  portTemplates: [
    "id",
    "name",
    "description",
    "deviceTypes",
    "ports",
    "createdAt",
    "updatedAt",
  ],
  ports: [
    "id",
    "deviceId",
    "name",
    "position",
    "kind",
    "speed",
    "linkState",
    "vlanId",
    "description",
    "face",
    "mode",
    "allowedVlanIds",
    "virtualSwitchId",
    "snmpIfIndex",
    "macAddress",
    "portRole",
    "aggregatePortId",
    "stackMemberId",
    "mtu",
  ],
  racks: [
    "id",
    "labId",
    "name",
    "totalU",
    "description",
    "location",
    "notes",
    "roomId",
    "studioX",
    "studioY",
    "headerColor",
  ],
  referenceImages: [
    "id",
    "labId",
    "entityType",
    "entityId",
    "label",
    "fileName",
    "mimeType",
    "dataUrl",
    "face",
    "notes",
    "createdAt",
    "updatedAt",
  ],
  rooms: ["id", "labId", "name", "description", "location", "notes", "headerColor"],
  roomFloorplans: ["roomId", "backgroundImageId", "revision", "updatedAt"],
  logicalCanvasPositions: ["deviceId", "vlanId", "ssidId", "x", "y"],
  topologyExclusions: ["portId"],
  topologyEvidence: ["id", "fromPortId", "peerDeviceId", "peerPortId", "source", "observedAt", "dismissed"],
  roomFloorplanMarkers: ["id", "roomId", "deviceId", "rackId", "x", "y", "label", "updatedAt"],
  schemaVersion: ["id", "version", "updatedAt"],
  snmpCredentials: [
    "id",
    "labId",
    "name",
    "version",
    "communityEnc",
    "v3User",
    "v3AuthProto",
    "v3AuthPassEnc",
    "v3PrivProto",
    "v3PrivPassEnc",
    "v3Context",
    "createdAt",
    "updatedAt",
  ],
  snmpSyncSchedules: [
    "id",
    "labId",
    "deviceId",
    "profileId",
    "policy",
    "intervalMs",
    "enabled",
    "lastRunAt",
    "lastResult",
    "lastMessage",
    "createdAt",
    "updatedAt",
  ],
  snmpTrapLog: [
    "id",
    "labId",
    "deviceId",
    "sourceIp",
    "trapOid",
    "ifIndex",
    "varbindsJson",
    "resultAction",
    "message",
    "receivedAt",
  ],
  snmpTrapSources: [
    "id",
    "labId",
    "deviceId",
    "sourceIp",
    "community",
    "credentialId",
    "lastTrapAt",
  ],
  storageSources: ["deviceId", "labId", "endpoint", "secretEnc", "enabled", "attemptedAt", "observedAt", "failed", "snapshot", "revision"],
  storageDiskMappings: ["deviceId", "diskKey", "driveId"],
  storageDrives: [
    "id",
    "labId",
    "manufacturer",
    "model",
    "serial",
    "capacityGb",
    "interface",
    "formFactor",
    "notes",
    "createdAt",
    "updatedAt",
  ],
  storagePoolDrives: ["poolId", "driveId", "createdAt"],
  storagePools: [
    "id",
    "deviceId",
    "name",
    "poolType",
    "usableCapacityGb",
    "status",
    "notes",
    "createdAt",
    "updatedAt",
  ],
  subnets: [
    "id",
    "labId",
    "cidr",
    "name",
    "description",
    "vlanId",
    "gateway",
    "dnsServers",
  ],
  userLabAccess: ["userId", "labId", "role"],
  users: [
    "id",
    "username",
    "displayName",
    "passwordHash",
    "role",
    "disabled",
    "createdAt",
    "lastLoginAt",
  ],
  userSessions: ["id", "userId", "tokenHash", "createdAt", "expiresAt"],
  mcpTokens: ["id", "userId", "name", "tokenHash", "capability", "labIds", "createdAt", "expiresAt", "revokedAt"],
  virtualSwitches: [
    "id",
    "hostDeviceId",
    "name",
    "notes",
    "kind",
    "membersShareHostIp",
  ],
  vlanRanges: [
    "id",
    "labId",
    "name",
    "startVlan",
    "endVlan",
    "purpose",
    "color",
  ],
  networkSegments: ["id", "labId", "name"],
  proxmoxObservations: [
    "id", "connectionId", "labId", "deviceId", "sourceId", "guestUid", "registrationTime",
    "vmid", "guestName", "node", "collectedAt", "reviewReason",
  ],
  proxmoxSyncRecords: [
    "connectionId", "labId", "deviceId", "revision", "sourceId", "sourceKey",
    "observedAt", "missingSince", "changes", "dismissedChanges",
  ],
  vlans: ["id", "labId", "vlanId", "name", "description", "color", "segmentId"],
  wifiAccessPoints: [
    "deviceId",
    "controllerId",
    "location",
    "firmwareVersion",
    "notes",
  ],
  wifiClientAssociations: [
    "clientDeviceId",
    "apDeviceId",
    "radioId",
    "ssidId",
    "band",
    "channel",
    "signalDbm",
    "lastSeen",
    "lastRoamAt",
    "notes",
  ],
  wifiControllers: [
    "id",
    "labId",
    "deviceId",
    "name",
    "vendor",
    "model",
    "managementIp",
    "notes",
  ],
  wifiRadioSsids: ["radioId", "ssidId"],
  wifiRadios: [
    "id",
    "apDeviceId",
    "slotName",
    "band",
    "channel",
    "channelWidth",
    "txPower",
    "notes",
  ],
  wifiSsids: [
    "id",
    "labId",
    "name",
    "purpose",
    "security",
    "hidden",
    "vlanId",
    "color",
  ],
} as const;

export class RackpadSqliteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RackpadSqliteValidationError";
  }
}

function hasProxmoxSyncReviewConstraints(database: Database.Database) {
  const primaryKey = database.prepare(`
    SELECT name FROM pragma_table_info('proxmoxSyncRecords') WHERE pk > 0 ORDER BY pk
  `).pluck().all();
  const uniqueIndexes = database.prepare(`
    SELECT name FROM pragma_index_list('proxmoxSyncRecords') WHERE [unique] = 1 AND partial = 0
  `).pluck().all();
  const indexColumns = database.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").pluck();
  const foreignKeys = database.prepare(`
    SELECT [from] AS columnName, [table] AS parentTable, [to] AS parentColumn, on_delete AS onDelete
    FROM pragma_foreign_key_list('proxmoxSyncRecords') ORDER BY [from]
  `).all();
  const triggers = database.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'trigger' AND (
      (tbl_name = 'proxmoxSyncRecords' AND name IN ('proxmox_sync_record_scope', 'proxmox_sync_record_scope_update'))
      OR (tbl_name = 'devices' AND name = 'proxmox_sync_record_device_change')
    )
  `).all();
  return isDeepStrictEqual(primaryKey, ["connectionId", "labId", "deviceId"]) &&
    uniqueIndexes.some(index => isDeepStrictEqual(indexColumns.all(index),
      ["connectionId", "labId", "revision", "sourceId", "sourceKey"])) &&
    isDeepStrictEqual(foreignKeys, [
      { columnName: "connectionId", parentTable: "integrationConnections", parentColumn: "id", onDelete: "CASCADE" },
      { columnName: "deviceId", parentTable: "devices", parentColumn: "id", onDelete: "CASCADE" },
      { columnName: "labId", parentTable: "labs", parentColumn: "id", onDelete: "CASCADE" },
    ]) && triggers.length === 3;
}

export function validateRackpadSqliteDatabase(
  database: Database.Database,
  label: string,
) {
  const integrity = database.pragma("integrity_check") as Array<{
    integrity_check: string;
  }>;
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
    throw new RackpadSqliteValidationError(
      `${label} failed SQLite integrity validation.`,
    );
  }

  const schema = database
    .prepare("SELECT version FROM schemaVersion WHERE id = 1")
    .get() as { version: number } | undefined;
  if (
    !schema ||
    !Number.isInteger(schema.version) ||
    (schema.version < 50 || schema.version > CURRENT_SCHEMA_VERSION)
  ) {
    throw new RackpadSqliteValidationError(
      `${label} schema is not supported by this Rackpad version.`,
    );
  }

  if (schema.version === 50) {
    const stackObjects = database.prepare("SELECT name FROM sqlite_master WHERE name IN ('deviceStackMembers', 'deviceStackMemberMacs', 'ports_stack_owner_insert', 'ports_stack_owner_update', 'stack_member_device_immutable', 'stack_type_guard', 'stack_height_guard', 'stack_device_delete', 'idx_ports_stack_member')").all();
    const stackColumn = (database.prepare('PRAGMA table_info(ports)').all() as Array<{ name: string }>).some(row => row.name === 'stackMemberId');
    if (stackObjects.length || stackColumn) throw new RackpadSqliteValidationError(`${label} has inconsistent schema 50 stack objects.`);
  }
  if (schema.version < 52) {
    const routeColumns = database.prepare("PRAGMA table_info(portLinks)").all() as Array<{ name: string }>;
    const triggers = database.prepare("SELECT name FROM sqlite_master WHERE name IN ('cable_guide_device_delete', 'cable_guide_device_room', 'cable_guide_rack_room')").all();
    if (triggers.length || routeColumns.some(column => column.name === "routeMode" || column.name === "routeGuides")) {
      throw new RackpadSqliteValidationError(`${label} has inconsistent legacy routing schema.`);
    }
  }
  if (schema.version < 54 && database.prepare("SELECT name FROM sqlite_master WHERE name='deviceStackMemberLayouts'").get())
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy member layout schema.`);
  if (schema.version < 55) {
    for (const [table, field] of [["rooms", "headerColor"], ["racks", "headerColor"], ["devices", "labelPosition"]] as const) {
      const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{name: string}>;
      if (columns.some(column => column.name === field))
        throw new RackpadSqliteValidationError(`${label} has inconsistent legacy presentation schema.`);
    }
  }
  if (schema.version < 56) {
    const columns = database.prepare('PRAGMA table_info(deviceServices)').all() as Array<{name: string}>;
    if (columns.some(column => column.name === 'networkPort' || column.name === 'transportProtocol'))
      throw new RackpadSqliteValidationError(`${label} has inconsistent legacy service endpoint schema.`);
  }
  if (schema.version < 57) {
    const columns = database.prepare('PRAGMA table_info(deviceMonitors)').all() as Array<{name: string}>;
    if (columns.some(column => PENDING_ALERT_FIELDS.some(field => field === column.name)))
      throw new RackpadSqliteValidationError(`${label} has inconsistent legacy notification schema.`);
  }
  if (schema.version < 58 && (database.prepare("PRAGMA table_info(auditLog)").all() as Array<{ name: string }>).some(column => column.name === "labIds"))
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy audit schema.`);
  if (schema.version < 59) for (const table of ["devices", "portLinks"]) {
    if ((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{name: string}>).some(column => column.name === "publicReference"))
      throw new RackpadSqliteValidationError(`${label} has inconsistent legacy reference schema.`);
  }
  if (schema.version < 60 && database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('roomFloorplans','roomFloorplanMarkers')").get()) throw new RackpadSqliteValidationError(`${label} has inconsistent legacy floorplan schema.`);
  if (schema.version < 61) {
    if (database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('integrationRecordBindings','integrationLatestReadings','externalMonitorMappings')").get() || (database.prepare("PRAGMA table_info(integrationConnections)").all() as Array<{name:string}>).some(column => column.name === "healthPollingEnabled") || database.prepare("SELECT id FROM deviceMonitors WHERE type='external'").get()) throw new RackpadSqliteValidationError(`${label} has inconsistent legacy external health schema.`);
  }
  if (schema.version < 63) {
    for (const [table, field] of [["ports", "mtu"], ["ipAssignments", "skipDiscovery"]]) {
      if ((database.pragma(`table_info(${table})`) as Array<{name: string}>).some(column => column.name === field))
        throw new RackpadSqliteValidationError(`${label} has inconsistent legacy network fields.`);
    }
  }
  if(schema.version < 62 && (database.prepare("PRAGMA table_info(integrationConnections)").all() as Array<{name:string}>).some(column=>column.name==="options")) throw new RackpadSqliteValidationError(`${label} has inconsistent legacy integration options.`);
  if (schema.version < 64 && database.prepare("SELECT name FROM sqlite_master WHERE name = 'documentationAttachments' COLLATE NOCASE").get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy documentation attachment schema.`);
  }
  if (schema.version < 65 && (
    database.prepare("SELECT name FROM sqlite_master WHERE name = 'networkSegments' COLLATE NOCASE").get() ||
    database.prepare("SELECT 1 FROM pragma_table_info('vlans') WHERE name = 'segmentId' COLLATE NOCASE").get()
  )) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy network segment schema.`);
  }
  if (schema.version < 66 && database.prepare(
    "SELECT name FROM sqlite_master WHERE name = 'proxmoxObservations' COLLATE NOCASE",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy Proxmox observation schema.`);
  }
  if (schema.version < 67 && database.prepare(
    "SELECT name FROM sqlite_master WHERE name = 'proxmoxSyncRecords' COLLATE NOCASE",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy Proxmox sync review schema.`);
  }
  if (schema.version < 68 && database.prepare(
    "SELECT 1 FROM pragma_table_info('deviceMonitors') WHERE name = 'observedLinkSpeedMbps' COLLATE NOCASE",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy SNMP link-speed schema.`);
  }
  if (schema.version < 69 && database.prepare(
    "SELECT 1 FROM pragma_table_info('dockerImportSources') WHERE name = 'autoImportHostDeviceId'",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy Docker auto-import schema.`);
  }
  if (schema.version < 70 && database.prepare(
    "SELECT 1 FROM pragma_table_info('dockerContainerLinks') WHERE name COLLATE NOCASE IN ('stackKind', 'stackName')",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy Docker stack schema.`);
  }
  if (schema.version < 78 && Object.keys(IPAM_COLUMNS).some(table => database.prepare(
    "SELECT 1 FROM sqlite_master WHERE name=? COLLATE NOCASE",
  ).get(table))) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy IPAM schema.`);
  }
  if (schema.version < 74 && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE name COLLATE NOCASE IN ('documentationSources', 'documentationPageMetadata')",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy documentation metadata.`);
  }
  if (schema.version < 77 && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE name COLLATE NOCASE IN ('topologyEvidence', 'topologyExclusions')",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy topology schema.`);
  }
  if (schema.version < 79 && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE name='gwnWireless' COLLATE NOCASE",
  ).get()) throw new RackpadSqliteValidationError(`${label} has inconsistent wireless observations.`);
  if (schema.version < 73 && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE name = 'logicalCanvasPositions' COLLATE NOCASE",
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy logical canvas schema.`);
  }
  if (schema.version < 71 && database.prepare(`
    SELECT 1 FROM pragma_table_info('dockerContainerLinks') WHERE name = 'networkObservations' COLLATE NOCASE
    UNION ALL SELECT 1 FROM pragma_table_info('dockerImportSources') WHERE name = 'inventoryOptions' COLLATE NOCASE
  `).get()) {
    throw new RackpadSqliteValidationError(label + " has inconsistent legacy Docker inventory schema.");
  }
  if (schema.version < 72 && (database.prepare(
    "SELECT 1 FROM pragma_table_info('discoveryScanSchedules') WHERE name = 'neighborInterface'",
  ).get() || Object.keys(AVAILABILITY_COLUMNS).some(table => database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? COLLATE NOCASE",
  ).get(table)))) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy availability schema.`);
  }
  if (schema.version < 76 && Object.keys(MACHINE_COLUMNS).some(table => database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? COLLATE NOCASE",
  ).get(table))) {
    throw new RackpadSqliteValidationError(`${label} has inconsistent legacy machine API schema.`);
  }
  if (schema.version < 75 && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE name COLLATE NOCASE IN ('storageSources','storageDiskMappings','storage_source_move','storage_mapping_move')",
  ).get()) throw new RackpadSqliteValidationError(label + " contains inconsistent legacy storage sources.");
  const missingSchema: string[] = [];
  for (const [table, requiredColumns] of Object.entries(
    CURRENT_RACKPAD_SCHEMA_COLUMNS,
  )) {
    if (schema.version < 78 && Object.hasOwn(IPAM_COLUMNS, table)) continue;
    if (schema.version < 76 && Object.hasOwn(MACHINE_COLUMNS, table)) continue;
    if (schema.version < 72 && Object.hasOwn(AVAILABILITY_COLUMNS, table)) continue;
    if (schema.version < 64 && table === "documentationAttachments") continue;
    if (schema.version < 75 && (table === "storageSources" || table === "storageDiskMappings")) continue;
    if (schema.version < 74 && (table === "documentationSources" || table === "documentationPageMetadata")) continue;
    if (schema.version < 65 && table === "networkSegments") continue;
    if (schema.version < 66 && table === "proxmoxObservations") continue;
    if (schema.version < 67 && table === "proxmoxSyncRecords") continue;
    if (schema.version < 79 && table === "gwnWireless") continue;
    if (schema.version < 73 && table === "logicalCanvasPositions") continue;
    if (schema.version < 77 && (table === "topologyEvidence" || table === "topologyExclusions")) continue;
    if (schema.version < 61 && ["integrationRecordBindings","integrationLatestReadings","externalMonitorMappings"].includes(table)) continue;
    if (schema.version < 60 && (table === "roomFloorplans" || table === "roomFloorplanMarkers")) continue;
    if (schema.version === 50 && (table === "deviceStackMembers" || table === "deviceStackMemberMacs")) continue;
    if (schema.version < 53 && table === "mcpTokens") continue;
    if (schema.version < 54 && table === "deviceStackMemberLayouts") continue;
    const columns = new Set(
      (
        database.prepare(`PRAGMA table_info(${table})`).all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    if (columns.size === 0) {
      missingSchema.push(table);
      continue;
    }
    for (const column of requiredColumns) {
      if (schema.version < 72 && table === "discoveryScanSchedules" && column === "neighborInterface") continue;
      if (schema.version < 68 && table === "deviceMonitors" && column === "observedLinkSpeedMbps") continue;
      if (schema.version < 71 && table === "dockerContainerLinks" && column === "networkObservations") continue;
      if (schema.version < 71 && table === "dockerImportSources" && column === "inventoryOptions") continue;
      if (schema.version < 70 && table === "dockerContainerLinks" && (column === "stackKind" || column === "stackName")) continue;
      if (schema.version < 69 && table === "dockerImportSources" && column === "autoImportHostDeviceId") continue;
      if (schema.version < 65 && table === "vlans" && column === "segmentId") continue;
      if (schema.version < 63 && ((table === "ports" && column === "mtu") ||
          (table === "ipAssignments" && column === "skipDiscovery"))) continue;
      if (schema.version < 62 && table === "integrationConnections" && column === "options") continue;
      if (schema.version < 61 && table === "integrationConnections" && ["healthPollingEnabled","healthIntervalSeconds","healthLastCheckedAt","healthLastError"].includes(column)) continue;
      if (schema.version < 59 && column === "publicReference" && (table === "devices" || table === "portLinks")) continue;
      if (schema.version < 58 && table === 'auditLog' && column === 'labIds') continue;
      if (schema.version < 57 && table === 'deviceMonitors' && PENDING_ALERT_FIELDS.some(field => field === column)) continue;
      if (schema.version < 56 && table === "deviceServices" &&
        (column === "networkPort" || column === "transportProtocol")) continue;
      if (schema.version < 55 && ((table === "devices" && column === "labelPosition") ||
        ((table === "rooms" || table === "racks") && column === "headerColor"))) continue;
      if (schema.version === 50 && table === "ports" && column === "stackMemberId") continue;
      if (schema.version < 52 && table === "portLinks" && (column === "routeMode" || column === "routeGuides")) continue;
      if (!columns.has(column)) missingSchema.push(`${table}.${column}`);
    }
  }
  if (missingSchema.length > 0) {
    throw new RackpadSqliteValidationError(
      `${label} is missing required Rackpad schema: ${missingSchema.join(", ")}.`,
    );
  }

  if (schema.version >= 78) {
    try {
      validateStoredIpam(database);
    } catch {
      throw new RackpadSqliteValidationError(`${label} contains invalid IPAM data.`);
    }
  }
  if (schema.version >= 74) {
    try {
      validateStoredDocumentation(database);
    } catch {
      throw new RackpadSqliteValidationError(`${label} contains invalid documentation metadata.`);
    }
  }
  if (schema.version >= 66) {
    try {
      validateStoredProxmoxObservations(database);
    } catch {
      throw new RackpadSqliteValidationError(`${label} contains invalid Proxmox observations.`);
    }
  }
  if (schema.version >= 67) {
    if (!hasProxmoxSyncReviewConstraints(database)) {
      throw new RackpadSqliteValidationError(`${label} is missing required Proxmox sync review constraints.`);
    }
  }

  if (schema.version >= 65 && database.prepare(`
    SELECT 1 FROM vlans LEFT JOIN networkSegments ON networkSegments.id = vlans.segmentId
    WHERE vlans.segmentId IS NOT NULL AND (networkSegments.id IS NULL OR vlans.labId != networkSegments.labId)
    LIMIT 1
  `).get()) {
    throw new RackpadSqliteValidationError(`${label} contains VLANs in a network segment outside their lab.`);
  }

  if (schema.version >= 64) {
    try {
      const attachments = database.prepare("SELECT fileName, dataBase64, byteLength FROM documentationAttachments");
      for (const row of attachments.iterate() as Iterable<Record<string, unknown>>) {
        if (validateDocumentationPdf(row).byteLength !== row.byteLength) {
          throw new Error("PDF size mismatch.");
        }
      }
    } catch {
      throw new RackpadSqliteValidationError(`${label} contains invalid documentation attachments.`);
    }
  }
  if (schema.version >= 61) {
    try { validateStoredExternalHealth(database); } catch { throw new RackpadSqliteValidationError(`${label} contains invalid external health data.`); }
  }
  if (schema.version >= 60) {
    try { validateStoredFloorplans(database); }
    catch { throw new RackpadSqliteValidationError(`${label} contains invalid room floorplans.`); }
  }
  if (schema.version >= 59) {
    try {
      validatePublicReferenceRows(database.prepare("SELECT publicReference FROM devices").all() as Record<string, unknown>[], "device");
      validatePublicReferenceRows(database.prepare("SELECT publicReference FROM portLinks").all() as Record<string, unknown>[], "cable");
    } catch { throw new RackpadSqliteValidationError(`${label} contains invalid public references.`); }
  }
  if (schema.version >= 58) {
    try {
      for (const row of database.prepare("SELECT labIds FROM auditLog").all() as Array<{ labIds: unknown }>) parseAuditLabIds(row.labIds);
    } catch { throw new RackpadSqliteValidationError(`${label} contains invalid audit lab scope.`); }
  }
  if (schema.version >= 57) {
    try {
      for (const row of database.prepare('SELECT pendingAlertKind,pendingAlertAt,lastAlertAttemptAt FROM deviceMonitors').all() as Record<string, unknown>[])
        parsePendingAlertState(row);
    } catch { throw new RackpadSqliteValidationError(`${label} contains invalid pending notification state.`); }
  }
  if (schema.version >= 56) {
    const invalid = database.prepare(`SELECT id FROM deviceServices WHERE
      (networkPort IS NULL AND transportProtocol IS NOT NULL) OR
      (networkPort IS NOT NULL AND (typeof(networkPort) != 'integer' OR networkPort NOT BETWEEN 1 AND 65535 OR
        transportProtocol IS NULL OR transportProtocol NOT IN ('tcp', 'udp'))) LIMIT 1`).get();
    if (invalid) throw new RackpadSqliteValidationError(`${label} contains an invalid service network endpoint.`);
  }
  if (schema.version >= 55) {
    try {
      for (const table of ["rooms", "racks"] as const)
        for (const row of database.prepare(`SELECT headerColor FROM ${table}`).all() as Record<string, unknown>[])
          optionalHeaderColor(row);
      for (const row of database.prepare("SELECT labelPosition FROM devices").all() as Record<string, unknown>[]) {
        if (row.labelPosition == null) throw new Error("Missing device label position.");
        optionalLabelPosition(row);
      }
    } catch {
      throw new RackpadSqliteValidationError(`${label} contains invalid presentation settings.`);
    }
  }

  if (schema.version >= 69 && database.prepare(`
    SELECT 1 FROM dockerImportSources AS source LEFT JOIN devices AS host ON source.autoImportHostDeviceId = host.id
    WHERE source.autoImportHostDeviceId IS NOT NULL AND (host.id IS NULL OR host.labId <> source.labId)
    LIMIT 1
  `).get()) {
    throw new RackpadSqliteValidationError(`${label} contains a Docker auto-import host outside its source lab.`);
  }
  if (schema.version >= 70 && database.prepare(
    `SELECT 1 FROM dockerContainerLinks WHERE NOT (${DOCKER_STACK_CHECK_SQL}) LIMIT 1`,
  ).get()) {
    throw new RackpadSqliteValidationError(`${label} contains invalid Docker stack metadata.`);
  }
  if (schema.version >= 71) {
    try {
      for (const row of database.prepare("SELECT inventoryOptions FROM dockerImportSources").iterate() as Iterable<{ inventoryOptions: unknown }>) {
        storedInventoryOptions(row.inventoryOptions);
      }
      for (const row of database.prepare("SELECT networkObservations FROM dockerContainerLinks WHERE networkObservations IS NOT NULL").iterate() as Iterable<{ networkObservations: unknown }>) {
        storedNetwork(row.networkObservations);
      }
    } catch {
      throw new RackpadSqliteValidationError(label + " contains invalid Docker inventory data.");
    }
  }
  if (schema.version >= 72 && !validAvailabilityScope(database)) {
    throw new RackpadSqliteValidationError(`${label} contains invalid availability history.`);
  }
  if (schema.version >= 73) {
    try { validateStoredCanvas(database); }
    catch { throw new RackpadSqliteValidationError(`${label} contains invalid logical canvas positions.`); }
  }
  if (schema.version >= 75) {
    try { validateStorageSources(database); }
    catch { throw new RackpadSqliteValidationError(label + " contains invalid storage observations."); }
  }
  if (schema.version >= 79 && !validGwnWireless(database))
    throw new RackpadSqliteValidationError(`${label} contains invalid wireless observations.`);
  if (schema.version >= 76 && !validMachineState(database)) {
    throw new RackpadSqliteValidationError(`${label} contains invalid machine API records.`);
  }
  if (schema.version >= 77) {
    try { validateStoredTopology(database); }
    catch { throw new RackpadSqliteValidationError(`${label} contains invalid topology evidence.`); }
  }
  const foreignKeyFailures = database.pragma("foreign_key_check") as unknown[];
  if (foreignKeyFailures.length > 0) {
    throw new RackpadSqliteValidationError(
      `${label} failed foreign-key validation.`,
    );
  }

  try { if (schema.version >= 51) validateStackIntegrity(database); } catch (error) {
    throw new RackpadSqliteValidationError(`${label} failed stack integrity validation: ${error instanceof Error ? error.message : "invalid stack"}`);
  }
  if (schema.version >= 67) {
    try { validateStoredProxmoxSyncRecords(database); }
    catch { throw new RackpadSqliteValidationError(`${label} contains invalid Proxmox sync reviews.`); }
  }
  if (schema.version >= 52) {
    try {
      const links = database.prepare(`SELECT portLinks.routeMode, portLinks.routeGuides, a.labId AS fromLabId, b.labId AS toLabId
        FROM portLinks JOIN ports p ON p.id = portLinks.fromPortId JOIN devices a ON a.id = p.deviceId
        JOIN ports q ON q.id = portLinks.toPortId JOIN devices b ON b.id = q.deviceId`).all() as Array<{routeMode: unknown; routeGuides: unknown; fromLabId: string; toLabId: string}>;
      for (const link of links) {
        parseCableRouteMode(link.routeMode);
        assertCableGuideReferences(decodeCableRouteGuides(link.routeGuides), [link.fromLabId, link.toLabId],
          id => database.prepare(`SELECT devices.labId, COALESCE(racks.roomId, devices.roomId) AS roomId
            FROM devices LEFT JOIN racks ON racks.id = devices.rackId WHERE devices.id = ?`).get(id) as {labId: string; roomId: string | null} | undefined,
          id => database.prepare("SELECT labId FROM rooms WHERE id = ?").get(id) as {labId: string} | undefined);
      }
    } catch { throw new RackpadSqliteValidationError(`${label} has invalid cable routing metadata.`); }
  }
  return schema.version;
}
