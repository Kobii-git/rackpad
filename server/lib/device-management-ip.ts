import { db } from "../db.js";
import { writeAuditLogEntry } from "./audit-log.js";
import { createId } from "./ids.js";
import { validateAssignmentReferences } from "./ip-assignment-integrity.js";
import { type ALLOCATION_MODES, type ASSIGNMENT_TYPES, ipInRange, validateAssignmentSemantics } from "./ip-assignment-rules.js";
import { cidrContainsHostIp } from "./ip-cidr.js";
import { assertSubnetChildMutationAllowed, assertSubnetIntegrityHealthy } from "./subnet-integrity.js";
import { ValidationError } from "./validation.js";

type Allocation = {
  allocationMode?: (typeof ALLOCATION_MODES)[number] | null;
  dhcpScopeId?: string | null;
};

type DeviceNetwork = {
  id: string;
  labId: string;
  hostname: string;
  managementIp: string | null;
  networkMode: "normal" | "host-shared";
  parentDeviceId: string | null;
};

type Assignment = {
  id: string;
  subnetId: string;
  assignmentType: (typeof ASSIGNMENT_TYPES)[number];
  allocationMode: (typeof ALLOCATION_MODES)[number];
  dhcpScopeId: string | null;
  deviceId: string | null;
  portId: string | null;
  vmId: string | null;
  containerId: string | null;
};

export function readDeviceNetwork(id: string) {
  return db.prepare(
    "SELECT id, labId, hostname, managementIp, networkMode, parentDeviceId FROM devices WHERE id = ?",
  ).get(id) as DeviceNetwork | undefined;
}

function previousPrimary(device: DeviceNetwork) {
  if (!device.managementIp || device.networkMode === "host-shared") return;
  const rows = db.prepare(`
    SELECT a.*
    FROM ipAssignments a JOIN subnets s ON s.id = a.subnetId
    WHERE s.labId = ? AND a.deviceId = ? AND a.ipAddress = ?
      AND a.assignmentType = 'device'
      AND a.portId IS NULL AND a.vmId IS NULL AND a.containerId IS NULL
  `).all(device.labId, device.id, device.managementIp) as Assignment[];
  if (rows.length > 1) {
    throw new ValidationError("The previous management IP has multiple assignments in this lab.", 409);
  }
  return rows[0];
}

function destinationSubnet(labId: string, ip: string, previous?: Assignment) {
  const subnets = db.prepare("SELECT id, cidr FROM subnets WHERE labId = ?").all(labId) as
    Array<{ id: string; cidr: string }>;
  const matching = subnets.filter(({ cidr }) => cidrContainsHostIp(cidr, ip));
  const subnet = matching.find(({ id }) => id === previous?.subnetId) ??
    (matching.length === 1 ? matching[0] : undefined);
  if (!subnet) {
    if (matching.length > 1) {
      throw new ValidationError("Management IP matches multiple subnets in this lab.", 409);
    }
    throw new ValidationError("Management IP must fall inside a documented subnet before it can be assigned.");
  }
  assertSubnetIntegrityHealthy(subnet.id);
  return subnet.id;
}

function compatiblePreviousScope(previous: Assignment | undefined, subnetId: string, ip: string) {
  if (!previous?.dhcpScopeId || previous.subnetId !== subnetId) return null;
  const scope = db.prepare(
    "SELECT startIp, endIp FROM dhcpScopes WHERE id = ? AND subnetId = ?",
  ).get(previous.dhcpScopeId, subnetId) as { startIp: string; endIp: string } | undefined;
  return scope && ipInRange(ip, scope.startIp, scope.endIp) ? previous.dhcpScopeId : null;
}

function reserveManagementIp(
  device: DeviceNetwork,
  ip: string,
  previous: Assignment | undefined,
  requested: Allocation,
) {
  const subnetId = destinationSubnet(device.labId, ip, previous);
  const target = db.prepare("SELECT * FROM ipAssignments WHERE subnetId = ? AND ipAddress = ?")
    .get(subnetId, ip) as Assignment | undefined;
  if (target && (
    (target.deviceId !== device.id && (target.deviceId !== null || !target.portId)) ||
    target.assignmentType === "infrastructure" || target.assignmentType === "reserved" ||
    (target.vmId && target.vmId !== device.id) || (target.containerId && target.containerId !== device.id)
  )) {
    throw new ValidationError(`IP ${ip} is already assigned.`, 409);
  }

  const inheritedScope = target
    ? target.dhcpScopeId
    : compatiblePreviousScope(previous, subnetId, ip);
  const allocationMode = requested.allocationMode ??
    (requested.dhcpScopeId ? "dhcp-reservation" : target?.allocationMode) ??
    (inheritedScope ? "dhcp-reservation" : "static");
  const dhcpScopeId = requested.dhcpScopeId !== undefined
    ? requested.dhcpScopeId
    : allocationMode === "dhcp-reservation" ? inheritedScope : null;
  validateAssignmentReferences(subnetId, { deviceId: device.id, portId: target?.portId });
  validateAssignmentSemantics({
    existingId: target?.id ?? previous?.id,
    subnetId,
    ipAddress: ip,
    assignmentType: target?.assignmentType ?? "device",
    allocationMode,
    dhcpScopeId,
  });

  if (target) {
    if (target.allocationMode !== allocationMode || target.dhcpScopeId !== dhcpScopeId) {
      if (target.portId) {
        throw new ValidationError("Edit the port IP assignment to change its allocation.", 409);
      }
      db.prepare("UPDATE ipAssignments SET allocationMode = ?, dhcpScopeId = ? WHERE id = ?")
        .run(allocationMode, dhcpScopeId, target.id);
    }
    return target.id;
  }
  if (previous) {
    db.prepare(`
      UPDATE ipAssignments SET subnetId = ?, ipAddress = ?, allocationMode = ?, dhcpScopeId = ?, hostname = ?
      WHERE id = ?
    `).run(subnetId, ip, allocationMode, dhcpScopeId, device.hostname, previous.id);
    return previous.id;
  }
  const id = createId("ip");
  db.prepare(`
    INSERT INTO ipAssignments
      (id, subnetId, ipAddress, assignmentType, allocationMode, dhcpScopeId, deviceId, hostname, description)
    VALUES (?, ?, ?, 'device', ?, ?, ?, ?, 'Management IP')
  `).run(id, subnetId, ip, allocationMode, dhcpScopeId, device.id, device.hostname);
  return id;
}

export function propagateHostSharedManagementIp(parentId: string, labId: string, ip: string | null) {
  db.prepare(`
    UPDATE devices SET managementIp = ?
    WHERE labId = ? AND parentDeviceId = ? AND networkMode = 'host-shared' AND id != ?
      AND managementIp IS NOT ?
  `).run(ip, labId, parentId, parentId, ip);
}

// Called inside the device PATCH transaction after the placement and device
// fields are validated and updated. IPAM failures roll back the entire PATCH.
export function syncDeviceManagementIp(
  before: DeviceNetwork,
  after: DeviceNetwork,
  requested: Allocation,
  actor: { username: string; isAdmin: boolean },
) {
  const sharesHost = after.networkMode === "host-shared";
  const ipChanged = before.managementIp !== after.managementIp;
  const sharingChanged = before.networkMode !== after.networkMode ||
    (sharesHost && before.parentDeviceId !== after.parentDeviceId);
  const allocationChanged = requested.allocationMode != null || requested.dhcpScopeId !== undefined;
  if (!ipChanged && !sharingChanged && !allocationChanged) return;

  let ip = after.managementIp;
  if (sharesHost) {
    const parent = after.parentDeviceId ? readDeviceNetwork(after.parentDeviceId) : undefined;
    if (!parent || parent.labId !== after.labId || parent.id === after.id) {
      throw new ValidationError("Host-shared networking requires a parent host in the same lab.");
    }
    ip = parent.managementIp;
    if (ip !== after.managementIp) {
      db.prepare("UPDATE devices SET managementIp = ? WHERE id = ?").run(ip, after.id);
    }
  }

  const previous = previousPrimary(before);
  if (previous) assertSubnetChildMutationAllowed(previous.subnetId, actor.isAdmin);
  const assignmentId = !sharesHost && ip ? reserveManagementIp(after, ip, previous, requested) : undefined;
  if (previous && previous.id !== assignmentId) {
    db.prepare("DELETE FROM ipAssignments WHERE id = ?").run(previous.id);
    writeAuditLogEntry({
      user: actor.username,
      action: "ip.release",
      entityType: "IpAssignment",
      entityId: previous.id,
      summary: `Released management IP assignment for ${after.hostname}`,
      labIds: [after.labId],
    });
  }
  if (before.managementIp !== ip) {
    propagateHostSharedManagementIp(after.id, after.labId, ip);
  }
}
