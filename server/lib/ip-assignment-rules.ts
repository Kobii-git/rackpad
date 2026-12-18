import { db } from '../db.js'
import { cidrContainsHostIp, ipToInt } from './ip-cidr.js'
import { ValidationError } from './validation.js'

export const IP_ZONE_KINDS = ['static', 'dhcp', 'reserved', 'infrastructure'] as const
export const ASSIGNMENT_TYPES = ['device', 'interface', 'vm', 'container', 'reserved', 'infrastructure'] as const
export const ALLOCATION_MODES = ['static', 'dhcp-reservation'] as const
const TECHNICAL_ASSIGNMENT_TYPES = new Set<string>(['reserved', 'infrastructure'])
const TECHNICAL_OVERLAY_ASSIGNMENT_TYPES = new Set<string>([
  'interface',
  'reserved',
  'infrastructure',
])
const HOST_ASSIGNMENT_TYPES = new Set<string>(['device', 'interface', 'vm', 'container'])

export function ipInRange(ipAddress: string, startIp: string, endIp: string) {
  const target = ipToInt(ipAddress)
  return target >= ipToInt(startIp) && target <= ipToInt(endIp)
}

function assertAssignmentSubnet(subnetId: string, ipAddress: string) {
  const subnet = db.prepare('SELECT cidr FROM subnets WHERE id = ?').get(subnetId) as { cidr?: string } | undefined
  if (!subnet?.cidr) {
    throw new ValidationError('Subnet not found.', 404)
  }
  if (!cidrContainsHostIp(subnet.cidr, ipAddress)) {
    throw new ValidationError(`IP ${ipAddress} does not belong to the usable host range of subnet ${subnet.cidr}.`)
  }
}

function dhcpScopeForIp(subnetId: string, ipAddress: string) {
  return (db.prepare('SELECT * FROM dhcpScopes WHERE subnetId = ?').all(subnetId) as Array<{
    id: string
    name: string
    startIp: string
    endIp: string
    gateway: string | null
    dnsServers: string | null
  }>).find((scope) => ipInRange(ipAddress, scope.startIp, scope.endIp))
}

function dhcpZonesForSubnet(subnetId: string) {
  return db.prepare(`
    SELECT startIp, endIp
    FROM ipZones
    WHERE subnetId = ?
      AND kind = 'dhcp'
    ORDER BY startIp
  `).all(subnetId) as Array<{ startIp: string; endIp: string }>
}

function ipZonesForIp(subnetId: string, ipAddress: string) {
  return (db.prepare(`
    SELECT kind, startIp, endIp
    FROM ipZones
    WHERE subnetId = ?
    ORDER BY startIp
  `).all(subnetId) as Array<{
    kind: (typeof IP_ZONE_KINDS)[number]
    startIp: string
    endIp: string
  }>).filter((zone) => ipInRange(ipAddress, zone.startIp, zone.endIp))
}

function dhcpTechnicalRole(subnetId: string, ipAddress: string) {
  const subnet = db.prepare('SELECT name, gateway, dnsServers FROM subnets WHERE id = ?').get(subnetId) as
    | { name: string; gateway: string | null; dnsServers: string | null }
    | undefined
  if (subnet?.gateway === ipAddress) {
    return { role: 'gateway', reason: `${subnet.name} gateway` }
  }
  if (subnet?.dnsServers) {
    try {
      const dnsServers = JSON.parse(subnet.dnsServers) as unknown
      if (Array.isArray(dnsServers) && dnsServers.some((entry) => String(entry) === ipAddress)) {
        return { role: 'dns', reason: `${subnet.name} DNS server` }
      }
    } catch {
      // Ignore malformed legacy DNS JSON.
    }
  }

  const scopes = db.prepare('SELECT name, gateway, dnsServers FROM dhcpScopes WHERE subnetId = ?').all(subnetId) as Array<{
    name: string
    gateway: string | null
    dnsServers: string | null
  }>

  for (const scope of scopes) {
    if (scope.gateway === ipAddress) {
      return { role: 'gateway', reason: `${scope.name} gateway` }
    }
    if (!scope.dnsServers) continue
    try {
      const dnsServers = JSON.parse(scope.dnsServers) as unknown
      if (Array.isArray(dnsServers) && dnsServers.some((entry) => String(entry) === ipAddress)) {
        return { role: 'dns', reason: `${scope.name} DNS server` }
      }
    } catch {
      // Ignore malformed legacy DNS JSON.
    }
  }

  return null
}

// Imported addresses must meet the same technical, zone and scope rules
// as a manual assignment. An explicit static zone takes priority over DHCP.
export function importedAddressAllocation(subnetId: string, ipAddress: string) {
  const scope = dhcpScopeForIp(subnetId, ipAddress)
  const useScope = scope && !ipZonesForIp(subnetId, ipAddress).some(zone => zone.kind === 'static')
  const allocationMode = useScope ? 'dhcp-reservation' as const : 'static' as const
  const dhcpScopeId = useScope ? scope.id : null
  validateAssignmentSemantics({ subnetId, ipAddress, assignmentType: 'device', allocationMode, dhcpScopeId })
  return { allocationMode, dhcpScopeId }
}

export function validateAssignmentSemantics(input: {
  existingId?: string
  subnetId: string
  ipAddress: string
  assignmentType: (typeof ASSIGNMENT_TYPES)[number]
  allocationMode: (typeof ALLOCATION_MODES)[number]
  dhcpScopeId?: string | null
}) {
  assertAssignmentSubnet(input.subnetId, input.ipAddress)

  const technical = dhcpTechnicalRole(input.subnetId, input.ipAddress)
  if (technical && !TECHNICAL_OVERLAY_ASSIGNMENT_TYPES.has(input.assignmentType)) {
    throw new ValidationError(
      `${input.ipAddress} is ${technical.reason}; document it as an interface, reserved, or infrastructure address instead of assigning it as a normal endpoint.`,
    )
  }

  const existingTechnical = db.prepare(`
    SELECT assignmentType
    FROM ipAssignments
    WHERE subnetId = ?
      AND ipAddress = ?
      AND id != ?
      AND assignmentType IN ('reserved', 'infrastructure')
  `).get(input.subnetId, input.ipAddress, input.existingId ?? '') as { assignmentType?: string } | undefined
  if (existingTechnical && !TECHNICAL_ASSIGNMENT_TYPES.has(input.assignmentType)) {
    throw new ValidationError(
      `${input.ipAddress} is already documented as ${existingTechnical.assignmentType}; edit that technical assignment instead of overwriting it.`,
    )
  }

  const containingScope = dhcpScopeForIp(input.subnetId, input.ipAddress)
  const containingZones = ipZonesForIp(input.subnetId, input.ipAddress)
  const inStaticZone = containingZones.some((zone) => zone.kind === 'static')
  const inDhcpZone = containingZones.some((zone) => zone.kind === 'dhcp')
  if (input.allocationMode === 'dhcp-reservation') {
    if (!input.dhcpScopeId) {
      throw new ValidationError('DHCP reservation assignments must reference a DHCP scope.')
    }
    const scope = db.prepare('SELECT subnetId, startIp, endIp FROM dhcpScopes WHERE id = ?').get(input.dhcpScopeId) as
      | { subnetId: string; startIp: string; endIp: string }
      | undefined
    if (!scope || scope.subnetId !== input.subnetId) {
      throw new ValidationError('Selected DHCP scope does not belong to this subnet.')
    }
    if (!ipInRange(input.ipAddress, scope.startIp, scope.endIp)) {
      throw new ValidationError('DHCP reservation IP must be inside the selected DHCP scope.')
    }
    const dhcpZones = dhcpZonesForSubnet(input.subnetId)
    if ((dhcpZones.length > 0 || containingZones.length > 0) && !inDhcpZone) {
      throw new ValidationError('DHCP reservation IP must be inside a DHCP IP zone.')
    }
  } else if (input.dhcpScopeId) {
    throw new ValidationError('Static assignments cannot reference a DHCP scope.')
  } else if (containingScope && !inStaticZone && HOST_ASSIGNMENT_TYPES.has(input.assignmentType)) {
    throw new ValidationError(
      'Device, interface, VM, and container IPs inside a DHCP scope must be marked as DHCP reservations.',
    )
  }
}
