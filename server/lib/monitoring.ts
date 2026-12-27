import { recordAvailability } from "./availability.js";
import { probeObservations } from "./monitor-observations.js";
import { externalMonitorResult } from "./integrations/external-health.js";
import { spawn } from 'node:child_process'
import net from 'node:net'
import { db } from '../db.js'
import { sendMonitorTransitionAlert } from './alerts.js'
import type { PendingAlertState } from './notification-state.js'
import { requestPinnedUrl, resolveRoutableHost } from './net-guard.js'
import { oidSuffixIndex, snmpGet, SNMP_VERSIONS, type SnmpVersion } from './snmp.js'
import { readIfHighSpeed } from './snmp-if-mib.js'
import { resolveMonitorSnmpSession } from './snmp-session.js'
import { ValidationError } from './validation.js'
import {
  evaluateSnmpMatch,
  IF_OPER_STATUS_OID_PREFIX,
  isIfOperStatusOid,
  operStatusToLinkState,
  SNMP_MATCH_MODES,
  type SnmpMatchMode,
} from './snmp-match.js'

export const MONITOR_TYPES = ['none', 'icmp', 'tcp', 'http', 'https', 'snmp', 'external'] as const
export type MonitorType = (typeof MONITOR_TYPES)[number]
export { SNMP_VERSIONS, type SnmpVersion, SNMP_MATCH_MODES, type SnmpMatchMode }
export type MonitorResult = {
  degraded?: boolean
  result: 'online' | 'offline' | 'unknown'
  message: string
  observedLinkSpeedMbps?: number | null
}

export interface DeviceMonitor extends PendingAlertState {
  id: string
  deviceId: string
  name: string
  type: MonitorType
  target?: string | null
  port?: number | null
  path?: string | null
  ignoreTlsErrors: boolean
  snmpVersion?: SnmpVersion | null
  snmpCommunity?: string | null
  hasSnmpCommunity: boolean
  snmpOid?: string | null
  snmpExpectedValue?: string | null
  snmpMatchMode?: SnmpMatchMode | null
  portId?: string | null
  snmpIfIndex?: number | null
  snmpCredentialId?: string | null
  intervalMs?: number | null
  enabled: boolean
  sortOrder: number
  lastCheckAt?: string | null
  lastAlertAt?: string | null
  lastResult?: string | null
  lastMessage?: string | null
  observedLinkSpeedMbps?: number | null
}


let nextObservation = 0
export function invalidateMonitorObservations() { probeObservations.clear() }

let intervalHandle: NodeJS.Timeout | null = null
let spawnProbe = spawn
let connectProbe = net.connect

export function setProbeTransportsForTests(transports: { spawn?: typeof spawn; connect?: typeof net.connect } | null) {
  spawnProbe = transports?.spawn ?? spawn
  connectProbe = transports?.connect ?? net.connect
}

export function monitoringOperationalStatus() {
  const enabled = db.prepare("SELECT COUNT(*) AS count FROM deviceMonitors WHERE enabled = 1 AND type != 'none'").get() as { count: number }
  const failing = db.prepare("SELECT COUNT(*) AS count FROM deviceMonitors WHERE enabled = 1 AND lastResult = 'offline'").get() as { count: number }
  return { loopActive: intervalHandle != null, enabledTargets: enabled.count, failingTargets: failing.count }
}

export function parseMonitor(row: Record<string, unknown>): DeviceMonitor {
  return {
    id: String(row.id),
    deviceId: String(row.deviceId),
    name: row.name ? String(row.name) : 'Primary',
    type: String(row.type) as MonitorType,
    target: row.target ? String(row.target) : null,
    port: row.port == null ? null : Number(row.port),
    path: row.path ? String(row.path) : null,
    ignoreTlsErrors: Number(row.ignoreTlsErrors ?? 0) === 1,
    snmpVersion: row.snmpVersion ? String(row.snmpVersion) as SnmpVersion : null,
    snmpCommunity: null,
    hasSnmpCommunity: Boolean(row.snmpCommunityEnc),
    snmpOid: row.snmpOid ? String(row.snmpOid) : null,
    snmpExpectedValue: row.snmpExpectedValue ? String(row.snmpExpectedValue) : null,
    snmpMatchMode: row.snmpMatchMode
      ? (String(row.snmpMatchMode) as SnmpMatchMode)
      : null,
    portId: row.portId ? String(row.portId) : null,
    snmpIfIndex: row.snmpIfIndex == null ? null : Number(row.snmpIfIndex),
    snmpCredentialId: row.snmpCredentialId ? String(row.snmpCredentialId) : null,
    intervalMs: row.intervalMs == null ? null : Number(row.intervalMs),
    enabled: Number(row.enabled ?? 0) === 1,
    sortOrder: row.sortOrder == null ? 0 : Number(row.sortOrder),
    lastCheckAt: row.lastCheckAt ? String(row.lastCheckAt) : null,
    lastAlertAt: row.lastAlertAt ? String(row.lastAlertAt) : null,
    pendingAlertKind: row.pendingAlertKind as PendingAlertState['pendingAlertKind'] ?? null,
    pendingAlertAt: row.pendingAlertAt ? String(row.pendingAlertAt) : null,
    lastAlertAttemptAt: row.lastAlertAttemptAt ? String(row.lastAlertAttemptAt) : null,
    lastResult: row.lastResult ? String(row.lastResult) : null,
    lastMessage: row.lastMessage ? String(row.lastMessage) : null,
    observedLinkSpeedMbps: row.observedLinkSpeedMbps == null ? null : Number(row.observedLinkSpeedMbps),
  }
}

export function listMonitors(deviceId?: string) {
  const rows = deviceId
    ? db.prepare('SELECT * FROM deviceMonitors WHERE deviceId = ? ORDER BY deviceId, sortOrder, name, id').all(deviceId)
    : db.prepare('SELECT * FROM deviceMonitors ORDER BY deviceId, sortOrder, name, id').all()
  return (rows as Record<string, unknown>[]).map(parseMonitor)
}

export function startMonitoringLoop(defaultIntervalMs: number) {
  if (defaultIntervalMs <= 0) return () => {}
  if (intervalHandle) clearInterval(intervalHandle)

  intervalHandle = setInterval(() => {
    void runDueChecks(defaultIntervalMs).catch((error) => {
      console.error(
        `[rackpad] Monitoring cycle failed: ${monitorErrorMessage(error)}`,
      )
    })
  }, defaultIntervalMs)
  intervalHandle.unref?.()

  return () => {
    if (intervalHandle) clearInterval(intervalHandle)
    intervalHandle = null
  }
}

export async function runDueChecks(defaultIntervalMs: number) {
  const monitors = listMonitors().filter((monitor) => monitor.enabled && monitor.type !== 'none')
  for (const monitor of monitors) {
    const dueEvery = monitor.intervalMs ?? defaultIntervalMs
    if (!monitor.lastCheckAt || Date.now() - Date.parse(monitor.lastCheckAt) >= dueEvery) {
      try {
        await runMonitorCheck(monitor.id)
      } catch (error) {
        console.error(
          `[rackpad] Scheduled monitor check failed for ${monitor.id}: ${monitorErrorMessage(error)}`,
        )
      }
    }
  }
}

export async function runMonitorCheck(id: string) {
  const row = db.prepare('SELECT * FROM deviceMonitors WHERE id = ?').get(id) as Record<string, unknown> | undefined
  if (!row) {
    return null
  }

  const monitor = parseMonitor(row)

  if (!monitor.enabled || monitor.type === 'none') {
    throw new ValidationError('Monitor target is disabled.', 409)
  }

  const observation = ++nextObservation
  probeObservations.set(id, observation)
  try {
    const checkedAt = new Date().toISOString()
    const result = await executeCheck(monitor)
    if (probeObservations.get(id) === observation) await persistMonitorResult(monitor, { checkedAt, ...result })
    const latest = db.prepare('SELECT * FROM deviceMonitors WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return latest ? parseMonitor(latest) : null
  } finally {
    if (probeObservations.get(id) === observation) probeObservations.delete(id)
  }
}

export async function runDeviceChecks(deviceId: string) {
  const monitors = listMonitors(deviceId).filter((monitor) => monitor.enabled && monitor.type !== 'none')
  const results: DeviceMonitor[] = []
  for (const monitor of monitors) {
    const result = await runMonitorCheck(monitor.id)
    if (result) results.push(result)
  }
  return results
}

async function persistMonitorResult(
  monitor: DeviceMonitor,
  payload: MonitorResult & { checkedAt: string },
) {
  const current = db.prepare('SELECT * FROM deviceMonitors WHERE id=?').get(monitor.id) as Record<string, unknown> | undefined
  if (!current || current.lastCheckAt && String(current.lastCheckAt) > payload.checkedAt) return
  const previous = parseMonitor(current)
  const currentDevice = db.prepare(`
    SELECT hostname, displayName, managementIp, deviceType, status
    FROM devices
    WHERE id = ?
  `).get(monitor.deviceId) as
    | { hostname?: string; displayName?: string | null; managementIp?: string | null; deviceType?: string | null; status?: string }
    | undefined
  if (!currentDevice) return

  db.transaction(() => {
    db.prepare(`
      UPDATE deviceMonitors
      SET lastCheckAt = ?, lastResult = ?, lastMessage = ?, observedLinkSpeedMbps = ?
      WHERE id = ?
    `).run(payload.checkedAt, payload.result, payload.message, payload.observedLinkSpeedMbps ?? null, monitor.id)

    syncMonitorPortState(monitor, payload.result)

    refreshDeviceMonitorRollup(monitor.deviceId, currentDevice.status, payload.checkedAt)
    recordAvailability(previous, payload)
  })()

  await sendMonitorTransitionAlert(previous.lastResult, previous.lastAlertAt, {
    deviceId: monitor.deviceId,
    monitorId: monitor.id,
    hostname: currentDevice.hostname ?? monitor.deviceId,
    displayName: currentDevice.displayName ?? null,
    deviceType: currentDevice.deviceType ?? null,
    managementIp: currentDevice.managementIp ?? monitor.target ?? null,
    monitorName: monitor.name,
    monitorType: monitor.type,
    target: monitor.target ?? null,
    result: payload.result,
    message: payload.message,
    checkedAt: payload.checkedAt,
  })
}

export async function recordMonitorResult(
  monitorId: string,
  payload: { result: 'online' | 'offline' | 'unknown'; message: string },
) {
  const row = db.prepare('SELECT * FROM deviceMonitors WHERE id = ?').get(monitorId) as
    | Record<string, unknown>
    | undefined
  if (!row) return null

  probeObservations.delete(monitorId)
  const monitor = parseMonitor(row)
  const checkedAt = new Date().toISOString()
  await persistMonitorResult(monitor, { checkedAt, ...payload })
  return parseMonitor(
    db.prepare('SELECT * FROM deviceMonitors WHERE id = ?').get(monitorId) as Record<string, unknown>,
  )
}

export function reconcileDeviceMonitorRollup(deviceId: string) {
  const currentDevice = db.prepare(`
    SELECT status
    FROM devices
    WHERE id = ?
  `).get(deviceId) as { status?: string } | undefined
  if (!currentDevice) return
  refreshDeviceMonitorRollup(deviceId, currentDevice.status, null)
}

function refreshDeviceMonitorRollup(deviceId: string, currentStatus: string | undefined, checkedAt: string | null) {
  const activeMonitors = listMonitors(deviceId).filter((monitor) => monitor.enabled && monitor.type !== 'none')
  const latestOnlineCheck = activeMonitors
    .filter((monitor) => monitor.lastResult === 'online' && monitor.lastCheckAt)
    .map((monitor) => String(monitor.lastCheckAt))
    .sort()
    .at(-1)

  if (currentStatus === 'maintenance' || currentStatus === 'unmanaged') {
    if (latestOnlineCheck) {
      db.prepare('UPDATE devices SET lastSeen = ? WHERE id = ?').run(latestOnlineCheck, deviceId)
    }
    return
  }

  if (activeMonitors.length === 0) {
    return
  }

  if (activeMonitors.some((monitor) => monitor.lastResult === 'offline')) {
    db.prepare('UPDATE devices SET status = ? WHERE id = ?').run('offline', deviceId)
    return
  }

  if (activeMonitors.some((monitor) => monitor.lastResult === 'online')) {
    db.prepare('UPDATE devices SET status = ?, lastSeen = ? WHERE id = ?').run('online', latestOnlineCheck ?? checkedAt ?? new Date().toISOString(), deviceId)
    return
  }

  db.prepare('UPDATE devices SET status = ? WHERE id = ?').run('unknown', deviceId)
}

async function executeCheck(monitor: DeviceMonitor) {
  if (monitor.type === 'external') return externalMonitorResult(monitor.id);
  try {
    if (!monitor.target) {
      return { result: 'unknown' as const, message: 'No target configured.' }
    }

    if (monitor.type === 'icmp') {
      return await runIcmpProbe(monitor.target)
    }

    if (monitor.type === 'tcp') {
      const port = monitor.port ?? 22
      return await tcpCheck(monitor.target, port)
    }

    if (monitor.type === 'http' || monitor.type === 'https') {
      const port = monitor.port ?? (monitor.type === 'https' ? 443 : 80)
      const path = monitor.path?.trim() || '/'
      const host = net.isIP(monitor.target) === 6 ? `[${monitor.target}]` : monitor.target
      const url = new URL(`${monitor.type}://${host}:${port}${path.startsWith('/') ? path : `/${path}`}`)
      const res = await requestPinnedUrl(url, {
        timeoutMs: 5_000,
        maxRedirects: 3,
        rejectUnauthorized: !monitor.ignoreTlsErrors,
      })
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return { result: 'offline' as const, message: `${res.url} returned ${res.statusCode}.` }
      }
      return { result: 'online' as const, message: `${res.url} returned ${res.statusCode}.` }
    }

    if (monitor.type === 'snmp') {
      return await snmpCheck(monitor)
    }

    return { result: 'unknown' as const, message: 'Unknown check type.' }
  } catch (error) {
    return {
      result: 'offline' as const,
      message: error instanceof Error ? error.message : 'Health check failed.',
    }
  }
}

export async function runIcmpProbe(host: string): Promise<MonitorResult> {
  const resolved = await resolveRoutableHost(host)
  const { command, args } = getPingCommand(resolved.address)

  return new Promise((resolve) => {
    const child = spawnProbe(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (result: MonitorResult) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }

    const timeout = setTimeout(() => {
      child.kill()
      finish({
        result: 'offline',
        message: `ICMP ${host} timed out from the Rackpad server.`,
      })
    }, 6000)

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout = (stdout + chunk.toString()).slice(-8192)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-8192)
    })

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish({
          result: 'unknown',
          message: 'ICMP ping is unavailable in the Rackpad runtime. Install ping support or use TCP/HTTP checks instead.',
        })
        return
      }
      finish({
        result: 'offline',
        message: error.message,
      })
    })

    child.once('close', (code) => {
      if (code === 0) {
        finish({
          result: 'online',
          message: `ICMP ${host} reachable.`,
        })
        return
      }

      finish({
        result: 'offline',
        message: summarizePingFailure(host, stdout, stderr),
      })
    })
  })
}

async function tcpCheck(host: string, port: number) {
  const resolved = await resolveRoutableHost(host)
  return new Promise<{ result: 'online' | 'offline'; message: string }>((resolve, reject) => {
    const socket = connectProbe({ host: resolved.address, family: resolved.family, port })
    const timeout = setTimeout(() => {
      socket.destroy()
      resolve({
        result: 'offline',
        message: `TCP ${host}:${port} timed out from the Rackpad server.`,
      })
    }, 5000)

    socket.once('connect', () => {
      clearTimeout(timeout)
      socket.destroy()
      resolve({
        result: 'online',
        message: `TCP ${host}:${port} reachable.`,
      })
    })

    socket.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout)
      socket.destroy()
      if (error.code === 'ECONNREFUSED') {
        resolve({
          result: 'online',
          message: `Host ${host} is reachable, but TCP ${port} refused the connection.`,
        })
        return
      }
      if (error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH') {
        resolve({
          result: 'offline',
          message: `TCP ${host}:${port} is unreachable from the Rackpad server.`,
        })
        return
      }
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        resolve({
          result: 'offline',
          message: `TCP ${host}:${port} could not be opened from the Rackpad runtime: ${error.message}`,
        })
        return
      }
      reject(error)
    })
  })
}

async function snmpCheck(monitor: DeviceMonitor): Promise<MonitorResult> {
  if (!monitor.target) {
    return { result: 'unknown', message: 'No SNMP target configured.' }
  }
  if (!monitor.snmpOid) {
    return { result: 'unknown', message: 'No SNMP OID configured.' }
  }

  const port = monitor.port ?? 161
  const device = db
    .prepare('SELECT labId, snmpCredentialId FROM devices WHERE id = ?')
    .get(monitor.deviceId) as { labId: string; snmpCredentialId?: string | null } | undefined
  if (!device) {
    return { result: 'unknown', message: 'Device not found for SNMP monitor.' }
  }

  const session = resolveMonitorSnmpSession(monitor, device)
  const response = await snmpGet(session, monitor.snmpOid)
  if (response.kind === 'exception') {
    return {
      result: 'unknown',
      message: `SNMP ${monitor.target}:${port} OID ${response.oid} is not present on the device (${response.exception}).`,
    }
  }
  const expected = monitor.snmpExpectedValue?.trim()
  const message = `SNMP ${monitor.target}:${port} ${response.oid} = ${response.value}`
  const matchMode = monitor.snmpMatchMode ?? (expected ? 'equals' : 'any')
  const matched = evaluateSnmpMatch(matchMode, response.value, expected)
  const ifIndex = oidSuffixIndex(monitor.snmpOid, IF_OPER_STATUS_OID_PREFIX)
  const observedLinkSpeedMbps =
    response.value === '1' &&
    ifIndex != null && ifIndex > 0 && ifIndex <= 0x7fffffff &&
    oidSuffixIndex(response.oid, IF_OPER_STATUS_OID_PREFIX) === ifIndex &&
    (monitor.portId || monitor.snmpIfIndex != null) &&
    (monitor.snmpIfIndex == null || monitor.snmpIfIndex === ifIndex)
      ? await readIfHighSpeed(session, ifIndex)
      : null

  if (matched) {
    const suffix =
      matchMode === 'any'
        ? ''
        : matchMode === 'in'
          ? ` (matched allowed values ${expected}).`
          : ` (matched expected value${matchMode === 'notEquals' ? ' not' : ''}).`
    return {
      result: 'online',
      message: `${message}${suffix || ' (matched expected value).'}`,
      observedLinkSpeedMbps,
    }
  }

  return {
    result: 'offline',
    message: `${message} (expected ${expected || 'match'} via ${matchMode}).`,
    observedLinkSpeedMbps,
  }
}

function monitorErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unexpected monitoring failure.'
}

function syncMonitorPortState(
  monitor: DeviceMonitor,
  result: 'online' | 'offline' | 'unknown',
) {
  if (monitor.type !== 'snmp' || !isIfOperStatusOid(monitor.snmpOid)) return

  const linkState = operStatusToLinkState(result)

  if (monitor.portId) {
    db.prepare('UPDATE ports SET linkState = ? WHERE id = ?').run(
      linkState,
      monitor.portId,
    )
    return
  }

  if (monitor.snmpIfIndex != null) {
    db.prepare(`
      UPDATE ports
      SET linkState = ?
      WHERE deviceId = ? AND snmpIfIndex = ?
    `).run(linkState, monitor.deviceId, monitor.snmpIfIndex)
  }
}

function getPingCommand(host: string) {
  const ipv6 = net.isIP(host) === 6
  if (process.platform === 'win32') {
    return { command: 'ping', args: [...(ipv6 ? ['-6'] : []), '-n', '1', '-w', '5000', host] }
  }

  return { command: ipv6 && process.platform === 'darwin' ? 'ping6' : 'ping', args: [...(ipv6 && process.platform !== 'darwin' ? ['-6'] : []), '-c', '1', '-W', '5', host] }
}

function summarizePingFailure(host: string, stdout: string, stderr: string) {
  const lines = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.toLowerCase().startsWith('ping '))

  const excerpt = lines.at(-1) ?? lines[0]
  if (!excerpt) {
    return `ICMP ${host} is unreachable from the Rackpad server.`
  }
  return `ICMP ${host} failed: ${excerpt}`
}
