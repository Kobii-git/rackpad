import type { DiscoveredSnmpInterface } from './snmp-if-mib.js'
import { RE2 } from 're2-wasm'

export const SNMP_MATCH_MODES = ['any', 'equals', 'notEquals', 'in', 'regex'] as const
export type SnmpMatchMode = (typeof SNMP_MATCH_MODES)[number]

export function isValidSnmpRegex(pattern: string) {
  if (!pattern.trim() || pattern.length > 200) return false
  try {
    new RE2(pattern, 'u')
    return true
  } catch {
    return false
  }
}

export function evaluateSnmpMatch(
  mode: SnmpMatchMode | null | undefined,
  actual: string,
  expected: string | null | undefined,
): boolean {
  const normalizedMode = mode ?? (expected?.trim() ? 'equals' : 'any')
  const expectedValue = expected?.trim() ?? ''

  if (normalizedMode === 'any') {
    return true
  }

  if (!expectedValue) {
    return false
  }

  if (normalizedMode === 'equals') {
    return actual === expectedValue
  }

  if (normalizedMode === 'notEquals') {
    return actual !== expectedValue
  }

  if (normalizedMode === 'in') {
    const allowed = expectedValue
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    return allowed.includes(actual)
  }

  if (normalizedMode === 'regex') {
    if (expectedValue.length > 200 || actual.length > 4096) return false
    try {
      return new RE2(expectedValue, 'u').test(actual)
    } catch {
      return false
    }
  }

  return actual === expectedValue
}

function normalizePortLabel(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^(?:gigabitethernet|ethernet|ge|gi|eth|port)[\s-]*(?=\d)/, '')
    .replace(/[^a-z0-9/.]/g, '')
}

type MatchablePort = { id: string; name: string; snmpIfIndex?: number | null }

function uniqueUnboundPort(ports: MatchablePort[]) {
  const [port] = ports
  return ports.length === 1 && port && port.snmpIfIndex == null ? port.id : null
}

export function matchPortForInterface(
  ports: MatchablePort[],
  entry: DiscoveredSnmpInterface,
) {
  const byIndex = ports.filter((port) => port.snmpIfIndex === entry.ifIndex)
  if (byIndex.length > 0) return byIndex.length === 1 ? byIndex[0]!.id : null

  const names = [entry.name?.trim() ?? '', entry.descr.trim()].filter(Boolean)
  if (names.some((name) => /^(?:vlan(?:[\s_-]*interface)?|loopback|lo|port[\s_-]*channel|lag|bond|tunnel)[\s_-]*\d*$/i.test(name))) {
    return null
  }

  const labels = new Set(names.map(normalizePortLabel).filter(Boolean))
  const exact = ports.filter((port) => labels.has(normalizePortLabel(port.name)))
  if (exact.length > 0) return uniqueUnboundPort(exact)

  // Omada's single-switch slot label is a physical number. Its ifIndex is not.
  const numbers = new Set(names.flatMap((name) => {
    const match = /^(?:two|ten)-gigabitethernet\s*1\/0\/([1-9]\d*)$/i.exec(name)
    return match ? [match[1]] : []
  }))
  if (numbers.size > 0) {
    if (numbers.size !== 1) return null
    return uniqueUnboundPort(ports.filter((port) => {
      const match = /^port[\s-]*([1-9]\d*)$/i.exec(port.name.trim())
      return match != null && numbers.has(match[1])
    }))
  }

  const alias = normalizePortLabel(entry.alias ?? '')
  if (!alias) return null
  return uniqueUnboundPort(ports.filter((port) => normalizePortLabel(port.name) === alias))
}

export function matchPortsForInterfaces(ports: MatchablePort[], interfaces: DiscoveredSnmpInterface[]) {
  const byIndex = new Map<number, string>()
  const countsByPort = new Map<string, number>()
  for (const entry of interfaces) {
    const id = matchPortForInterface(ports, entry)
    if (!id) continue
    byIndex.set(entry.ifIndex, id)
    countsByPort.set(id, (countsByPort.get(id) ?? 0) + 1)
  }
  for (const [ifIndex, id] of byIndex) {
    if (countsByPort.get(id) !== 1) byIndex.delete(ifIndex)
  }
  return byIndex
}

export const IF_OPER_STATUS_OID_PREFIX = '1.3.6.1.2.1.2.2.1.8'

export function isIfOperStatusOid(oid: string | null | undefined) {
  if (!oid) return false
  return oid.replace(/^\./, '').startsWith(IF_OPER_STATUS_OID_PREFIX)
}

export function operStatusToLinkState(result: 'online' | 'offline' | 'unknown') {
  if (result === 'online') return 'up'
  if (result === 'offline') return 'down'
  return 'unknown'
}
