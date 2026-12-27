import { availabilityHistory, availabilityPolicy, pruneAvailability } from "../lib/availability.js";
import { isDeepStrictEqual } from 'node:util'
import { probeObservations } from "../lib/monitor-observations.js";
import { externalSourceIdentity, resetExternalMonitorResults } from "../lib/integrations/external-health.js";
import { writeAuditLogEntry } from '../lib/audit-log.js';
import { withAuditedDeletion } from '../lib/audited-deletion.js';
import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
import { db } from '../db.js'
import { requireAdmin, requireAuth } from '../lib/auth.js'
import {
  appendLabFilter,
  assertLabRead,
  assertLabWrite,
  assertLabWriteFromRow,
  resolveLabIdsForList,
} from '../lib/lab-access.js'
import { createId } from '../lib/ids.js'
import { listMonitors, MONITOR_TYPES, parseMonitor, reconcileDeviceMonitorRollup, runDeviceChecks, runMonitorCheck, SNMP_MATCH_MODES, SNMP_VERSIONS } from '../lib/monitoring.js'
import { discoverIfMibInterfaces, interfaceMonitorName } from '../lib/snmp-if-mib.js'
import { IF_OPER_STATUS_OID_PREFIX, isValidSnmpRegex, matchPortsForInterfaces } from '../lib/snmp-match.js'
import { resolveSnmpSessionForTarget, loadMonitorCommunity } from '../lib/snmp-session.js'
import {
  buildSnmpSessionFromCredential,
  loadSnmpCredentialSecrets,
} from '../lib/snmp-credentials.js'
import { validateSnmpOid } from '../lib/snmp.js'
import { encryptMonitorCommunity } from '../lib/security-migration.js'
import {
  asObject,
  optionalBoolean,
  optionalEnum,
  optionalInteger,
  optionalString,
  requiredString,
  requiredInteger,
  ensureHostTarget,
  ValidationError,
} from '../lib/validation.js'

function getDeviceLabRow(deviceId: string) {
  return db.prepare('SELECT id, labId, managementIp, snmpCredentialId FROM devices WHERE id = ?').get(deviceId) as
    | { id: string; labId: string; managementIp?: string | null; snmpCredentialId?: string | null }
    | undefined
}

function getMonitorLabRow(monitorId: string) {
  return db.prepare(`
    SELECT deviceMonitors.id, devices.labId
    FROM deviceMonitors
    JOIN devices ON devices.id = deviceMonitors.deviceId
    WHERE deviceMonitors.id = ?
  `).get(monitorId) as { id: string; labId: string } | undefined
}

export const monitoringRoutes: FastifyPluginAsync = async (app) => {
  app.get('/history', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const query = asObject(req.query)
    const labId = requiredString(query, 'labId')
    if (!assertLabRead(req, reply, labId)) return
    const filter = { labId, deviceId: optionalString(query, 'deviceId') ?? null,
      monitorId: optionalString(query, 'monitorId') ?? null,
      before: optionalInteger(query, 'before', { min: 1, max: Number.MAX_SAFE_INTEGER }) ?? null }
    const history = availabilityHistory(filter)
    writeAuditLogEntry({ user: req.authUser.username, action: 'availability.read', entityType: 'Lab',
      entityId: labId, labIds: [labId], summary: 'Read availability history.' })
    return history
  })

  app.post('/history/settings', async (req, reply) => {
    if (!requireAdmin(req, reply)) return
    const body = asObject(req.body)
    const labId = requiredString(body, 'labId')
    if (!assertLabWrite(req, reply, labId)) return
    if (!db.prepare('SELECT id FROM labs WHERE id=?').get(labId)) throw new ValidationError('Lab not found.', 404)
    const retentionDays = requiredInteger(body, 'retentionDays', { min: 1, max: 90 })
    const notify = optionalBoolean(body, 'notifyInventory') ?? availabilityPolicy(labId).notifyInventory
    return db.transaction(() => {
      db.prepare(`INSERT INTO availabilityPolicy (labId,retentionDays,notifyInventory) VALUES (?,?,?)
        ON CONFLICT(labId) DO UPDATE SET retentionDays=excluded.retentionDays,notifyInventory=excluded.notifyInventory`)
        .run(labId, retentionDays, Number(notify))
      if (!notify) db.prepare("UPDATE availabilityEvents SET notificationState='skipped' WHERE labId=? AND notificationState='pending'").run(labId)
      const count = pruneAvailability(labId)
      writeAuditLogEntry({ user: req.authUser!.username, action: 'availability.settings', entityType: 'Lab',
        entityId: labId, labIds: [labId], summary: `Retention ${retentionDays} days, inventory alerts ${notify ? 'on' : 'off'}, pruned ${count} rows.` })
      return availabilityPolicy(labId)
    })()
  })

  app.post('/history/maintenance', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const body = asObject(req.body)
    const deviceId = requiredString(body, 'deviceId')
    const device = getDeviceLabRow(deviceId)
    if (!assertLabWriteFromRow(req, reply, device) || !device) return
    const now = Date.now()
    const from = optionalString(body, 'startsAt')
    const start = from ? Date.parse(from) : now
    const end = body.endsAt === null ? null : Date.parse(requiredString(body, 'endsAt'))
    if (end !== null && (!Number.isFinite(start) || !Number.isFinite(end) || end <= Math.max(start, now) ||
      end - start > 90 * 86400000 || end > now + 365 * 86400000)) {
      throw new ValidationError('Invalid maintenance window. Use a future end and at most 90 days.')
    }
    db.transaction(() => {
      if (end === null) db.prepare('DELETE FROM availabilityMaintenance WHERE deviceId=?').run(deviceId)
      else db.prepare(`INSERT INTO availabilityMaintenance(labId,deviceId,startsAt,endsAt) VALUES (?,?,?,?)
        ON CONFLICT(deviceId) DO UPDATE SET startsAt=excluded.startsAt, endsAt=excluded.endsAt`)
        .run(device.labId, deviceId, new Date(start).toISOString(), new Date(end).toISOString())
      writeAuditLogEntry({ user: req.authUser!.username, action: 'availability.maintenance', entityType: 'Device',
        entityId: deviceId, labIds: [device.labId], summary: end === null ? 'Cleared maintenance.' :
          `Scheduled maintenance ${new Date(start).toISOString()} to ${new Date(end).toISOString()}.` })
    })()
    return { ok: true }
  })

  app.post('/snmp/port-binding', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const body = asObject(req.body)
    const deviceId = requiredString(body, 'deviceId')
    if (!assertLabWriteFromRow(req, reply, getDeviceLabRow(deviceId))) return
    const ifIndex = optionalInteger(body, 'ifIndex', { min: 1, max: 0x7fffffff })
    if (!ifIndex) throw new ValidationError('An interface index is required.')
    const portId = body.portId === null ? null : requiredString(body, 'portId')
    const oid = `${IF_OPER_STATUS_OID_PREFIX}.${ifIndex}`
    const actor = req.authUser!.username

    const changed = db.transaction(() => {
      // Early imports could link several monitors to one port, but only the
      // last ifIndex was stored on that port. Review both sides independently.
      const ports = db.prepare('SELECT id FROM ports WHERE deviceId = ? AND snmpIfIndex = ?')
        .all(deviceId, ifIndex) as Array<{ id: string }>
      const monitors = db.prepare(`
        SELECT id, portId FROM deviceMonitors
        WHERE deviceId = ? AND type = 'snmp' AND snmpIfIndex = ? AND snmpOid IN (?, ?)
      `).all(deviceId, ifIndex, oid, `.${oid}`) as Array<{ id: string; portId: string | null }>
      const previous = ports.map(port => port.id).sort()
      const links = Object.fromEntries(monitors.map(monitor => [monitor.id, monitor.portId]))
      if ((!ports.length && !monitors.length) ||
          !isDeepStrictEqual(previous, body.expectedPortIds) ||
          !isDeepStrictEqual(links, body.expectedMonitorPorts)) {
        throw new ValidationError('SNMP bindings changed. Reload and review the interface again.', 409)
      }

      if (portId) {
        const port = db.prepare('SELECT snmpIfIndex FROM ports WHERE deviceId = ? AND id = ?')
          .get(deviceId, portId) as { snmpIfIndex: number | null } | undefined
        if (!port) throw new ValidationError('Select a port on this device.')
        if (port.snmpIfIndex != null && port.snmpIfIndex !== ifIndex) {
          throw new ValidationError('Review and remove the other interface binding first.', 409)
        }
      }
      db.prepare('UPDATE ports SET snmpIfIndex = NULL WHERE deviceId = ? AND snmpIfIndex = ?')
        .run(deviceId, ifIndex)
      if (portId) db.prepare('UPDATE ports SET snmpIfIndex = ? WHERE id = ? AND deviceId = ?')
        .run(ifIndex, portId, deviceId)
      const move = db.prepare('UPDATE deviceMonitors SET portId = ?, observedLinkSpeedMbps = NULL WHERE id = ? AND deviceId = ?')
      for (const monitor of monitors) move.run(portId, monitor.id, deviceId)
      writeMonitorAudit(actor, 'monitor.snmp.bind', deviceId,
        `Updated ifIndex ${ifIndex} from ${previous.join(', ') || 'unbound'} to ${portId ?? 'unbound'} and updated ${monitors.length} monitor(s).`)
      return monitors
    })()
    for (const monitor of changed) probeObservations.delete(monitor.id)
    return reply.status(204).send()
  })

  app.post('/snmp/discover-interfaces', async (req, reply) => {
    if (!requireAuth(req, reply)) return

    const body = asObject(req.body)
    const resolved = resolveSnmpSession(body, req, reply)
    if (!resolved) return
    const { device, session: snmpSession } = resolved

    const interfaces = await discoverIfMibInterfaces(snmpSession)
    const devicePorts = db
      .prepare('SELECT id, name, snmpIfIndex FROM ports WHERE deviceId = ?')
      .all(device.id) as Array<{ id: string; name: string; snmpIfIndex?: number | null }>
    const matchedPorts = matchPortsForInterfaces(devicePorts, interfaces)
    const enriched = interfaces.map((entry) => {
      const matchedPortId = matchedPorts.get(entry.ifIndex) ?? null
      const matchedPort = matchedPortId
        ? devicePorts.find((port) => port.id === matchedPortId)
        : null
      return {
        ...entry,
        matchedPortId,
        matchedPortName: matchedPort?.name ?? null,
      }
    })
    writeMonitorAudit(
      req.authUser!.username,
      'monitor.snmp.discover',
      device.id,
      `Discovered ${enriched.length} SNMP interface(s) on ${snmpSession.host}.`,
    )
    return {
      deviceId: device.id,
      target: snmpSession.host,
      interfaces: enriched,
    }
  })

  app.post('/snmp/import-interfaces', async (req, reply) => {
    if (!requireAuth(req, reply)) return

    const body = asObject(req.body)
    const resolved = resolveSnmpSession(body, req, reply)
    if (!resolved) return
    const { device, session: snmpSession } = resolved

    const ifIndexes = parseIfIndexes(body)
    const skipExisting = optionalBoolean(body, 'skipExisting') ?? true
    const intervalMs = optionalInteger(body, 'intervalMs', { min: 60_000, max: 86_400_000 }) ?? 300_000
    const expectedOperStatus = optionalString(body, 'expectedOperStatus', { maxLength: 8 }) ?? '1'
    const snmpCredentialId =
      optionalString(body, 'snmpCredentialId', { maxLength: 80 }) ??
      device.snmpCredentialId ??
      null

    const discovered = await discoverIfMibInterfaces(snmpSession)
    const selected = ifIndexes?.length
      ? discovered.filter((entry) => ifIndexes.includes(entry.ifIndex))
      : discovered

    if (selected.length === 0) {
      return reply.status(400).send({ error: 'No SNMP interfaces matched the request.' })
    }

    const existingMonitors = listMonitors(device.id).filter((monitor) => monitor.type === 'snmp')
    const existingOids = new Set(existingMonitors.map((monitor) => monitor.snmpOid).filter(Boolean))
    const devicePorts = db
      .prepare('SELECT id, name, snmpIfIndex FROM ports WHERE deviceId = ?')
      .all(device.id) as Array<{ id: string; name: string; snmpIfIndex?: number | null }>
    const matchedPorts = matchPortsForInterfaces(devicePorts, discovered)

    const created: ReturnType<typeof parseMonitor>[] = []
    const skipped: number[] = []
    const linkedPorts: string[] = []

    const importMonitors = db.transaction(() => {
      for (const entry of selected) {
        if (skipExisting && existingOids.has(entry.operStatusOid)) {
          skipped.push(entry.ifIndex)
          continue
        }

        const matchedPortId = matchedPorts.get(entry.ifIndex) ?? null
        if (matchedPortId) {
          db.prepare('UPDATE ports SET snmpIfIndex = ? WHERE id = ?').run(entry.ifIndex, matchedPortId)
          linkedPorts.push(matchedPortId)
        }

        const sortRow = db
          .prepare('SELECT COALESCE(MAX(sortOrder), -1) AS maxSortOrder FROM deviceMonitors WHERE deviceId = ?')
          .get(device.id) as { maxSortOrder: number }
        const id = createId('mon')
        db.prepare(`
          INSERT INTO deviceMonitors (
            id, deviceId, name, type, target, port, path,
            snmpVersion, snmpCommunityEnc, snmpOid, snmpExpectedValue, snmpMatchMode,
            portId, snmpIfIndex, snmpCredentialId,
            intervalMs, enabled, sortOrder
          ) VALUES (?, ?, ?, 'snmp', ?, ?, NULL, ?, ?, ?, ?, 'equals', ?, ?, ?, ?, 1, ?)
        `).run(
          id,
          device.id,
          interfaceMonitorName(entry),
          snmpSession.host,
          snmpSession.port,
          snmpSession.version === '3' ? '3' : snmpSession.version,
          snmpSession.version === '3' || snmpCredentialId ? null : encryptMonitorCommunity(snmpSession.community),
          entry.operStatusOid,
          expectedOperStatus,
          matchedPortId,
          entry.ifIndex,
          snmpCredentialId,
          intervalMs,
          Number(sortRow.maxSortOrder ?? -1) + 1,
        )
        const row = db.prepare('SELECT * FROM deviceMonitors WHERE id = ?').get(id) as Record<string, unknown>
        created.push(parseMonitor(row))
        existingOids.add(entry.operStatusOid)
      }
    })

    importMonitors()
    reconcileDeviceMonitorRollup(device.id)
    writeMonitorAudit(
      req.authUser!.username,
      'monitor.snmp.import',
      device.id,
      `Imported ${created.length} SNMP interface monitor(s) for ${device.id}.`,
    )

    return {
      created,
      skippedIfIndexes: skipped,
      createdCount: created.length,
      skippedCount: skipped.length,
      linkedPortIds: [...new Set(linkedPorts)],
    }
  })

  app.get('/', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const query = req.query as { deviceId?: string; labId?: string }

    const filter = resolveLabIdsForList(req.authUser, req.labAccess ?? [], query.labId)
    if (!filter.ok) {
      return reply.status(filter.status).send({ error: filter.error })
    }

    if (query.deviceId) {
      const device = getDeviceLabRow(query.deviceId)
      if (!device) {
        return reply.status(404).send({ error: 'Device not found.' })
      }
      if (!assertLabRead(req, reply, device.labId)) return
      return listMonitors(query.deviceId)
    }

    const sql = `
      SELECT deviceMonitors.id
      FROM deviceMonitors
      JOIN devices ON devices.id = deviceMonitors.deviceId
      WHERE 1=1
    `
    const filtered = appendLabFilter(sql, [], filter.labIds, 'devices.labId')
    const rows = db.prepare(filtered.sql).all(...filtered.params) as Array<{ id: string }>
    const allowedIds = new Set(rows.map((row) => row.id))
    return listMonitors().filter((monitor) => allowedIds.has(monitor.id))
  })

  app.post('/', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const body = asObject(req.body)
    const deviceId = requiredString(body, 'deviceId', { maxLength: 80 })
    const device = getDeviceLabRow(deviceId)
    if (!device) {
      return reply.status(404).send({ error: 'Device not found.' })
    }
    if (!assertLabWrite(req, reply, device.labId)) return

    const existingCountRow = db.prepare('SELECT COUNT(*) as count, COALESCE(MAX(sortOrder), -1) as maxSortOrder FROM deviceMonitors WHERE deviceId = ?').get(deviceId) as {
      count: number
      maxSortOrder: number
    }
    const nextSortOrder = Number(existingCountRow.maxSortOrder ?? -1) + 1
    const defaultName = existingCountRow.count === 0 ? 'Management' : `Target ${existingCountRow.count + 1}`
    const name = optionalString(body, 'name', { maxLength: 80 }) ?? defaultName
    const type = optionalEnum(body, 'type', MONITOR_TYPES) ?? 'none'
    if (type === 'external') throw new ValidationError('Create external monitors through an explicit integration binding.')
    const targetInput = optionalString(body, 'target', { maxLength: 200 })
    const target = targetInput == null ? targetInput : ensureHostTarget(targetInput, 'target')
    const path = optionalString(body, 'path', { maxLength: 200 })
    const port = optionalInteger(body, 'port', { min: 1, max: 65535 })
    const ignoreTlsErrors = optionalBoolean(body, 'ignoreTlsErrors') ?? false
    const snmpVersionInput = optionalEnum(body, 'snmpVersion', SNMP_VERSIONS)
    const snmpCommunityInput = optionalString(body, 'snmpCommunity', { maxLength: 120 })
    const snmpOid = optionalString(body, 'snmpOid', { maxLength: 160 })
    const snmpExpectedValue = optionalString(body, 'snmpExpectedValue', { maxLength: 200 })
    const snmpMatchMode = optionalEnum(body, 'snmpMatchMode', SNMP_MATCH_MODES) ?? 'equals'
    const linkedPortId = optionalString(body, 'portId', { maxLength: 80 })
    const snmpIfIndex = optionalInteger(body, 'snmpIfIndex', { min: 0, max: 1_000_000 })
    const snmpCredentialId =
      optionalString(body, 'snmpCredentialId', { maxLength: 80 }) ?? device.snmpCredentialId ?? null
    const intervalMs = optionalInteger(body, 'intervalMs', { min: 1000, max: 1000 * 60 * 60 * 24 })
    const requestedEnabled = optionalBoolean(body, 'enabled')
    const enabled = type === 'none' ? false : (requestedEnabled ?? true)
    const normalizedTarget = target ?? device.managementIp ?? null

    if (type !== 'none' && !normalizedTarget) {
      throw new ValidationError('Target is required when health checks are enabled.')
    }
    if (type === 'snmp' && !snmpOid) {
      throw new ValidationError('SNMP OID is required for SNMP health checks.')
    }
    validateRegexMatch(snmpMatchMode, snmpExpectedValue)
    validateSnmpOid(snmpOid)
    const validatedPortId = validateMonitorPortId(deviceId, linkedPortId)
    const validatedCredentialId = validateMonitorCredentialId(device.labId, snmpCredentialId)
    const snmpVersion =
      snmpVersionInput ?? getSnmpCredentialVersion(validatedCredentialId) ?? '2c'
    const snmpCommunity =
      snmpCommunityInput === undefined && !validatedCredentialId && snmpVersion !== '3'
        ? 'public'
        : snmpCommunityInput ?? null
    validateEnabledSnmpV3Configuration({
      type,
      enabled,
      device,
      target: normalizedTarget,
      port: port ?? 161,
      snmpVersion,
      snmpCredentialId: validatedCredentialId,
    })

    const id = createId('mon')
    db.prepare(`
      INSERT INTO deviceMonitors (
        id,
        deviceId,
        name,
        type,
        target,
        port,
        path,
        ignoreTlsErrors,
        snmpVersion,
        snmpCommunityEnc,
        snmpOid,
        snmpExpectedValue,
        snmpMatchMode,
        portId,
        snmpIfIndex,
        snmpCredentialId,
        intervalMs,
        enabled,
        sortOrder,
        lastCheckAt,
        lastResult,
        lastMessage
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
    `).run(
      id,
      deviceId,
      name,
      type,
      normalizedTarget,
      type === 'snmp' ? port ?? 161 : port ?? null,
      type === 'snmp' ? null : path ?? null,
      type === 'https' && ignoreTlsErrors ? 1 : 0,
      type === 'snmp' ? snmpVersion : null,
      type === 'snmp' ? encryptMonitorCommunity(snmpCommunity) : null,
      type === 'snmp' ? snmpOid : null,
      type === 'snmp' ? snmpExpectedValue ?? null : null,
      type === 'snmp' ? snmpMatchMode : 'equals',
      type === 'snmp' ? validatedPortId : null,
      type === 'snmp' ? snmpIfIndex ?? null : null,
      type === 'snmp' ? validatedCredentialId : null,
      intervalMs ?? null,
      enabled ? 1 : 0,
      nextSortOrder,
    )

    return listMonitors(deviceId).find((monitor) => monitor.id === id) ?? null
  })

  app.patch<{ Params: { id: string } }>('/:id', async (req, reply) => {
    if (!requireAuth(req, reply)) return

    const existing = db.prepare('SELECT * FROM deviceMonitors WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined
    if (!existing) {
      return reply.status(404).send({ error: 'Device monitor not found.' })
    }
    const monitorLab = getMonitorLabRow(req.params.id)
    if (!assertLabWriteFromRow(req, reply, monitorLab)) return

    const body = asObject(req.body)
    const current = existing
    const name = optionalString(body, 'name', { maxLength: 80 })
    const type = optionalEnum(body, 'type', MONITOR_TYPES)
    const targetInput = optionalString(body, 'target', { maxLength: 200 })
    const target = targetInput == null ? targetInput : ensureHostTarget(targetInput, 'target')
    const path = optionalString(body, 'path', { maxLength: 200 })
    const port = optionalInteger(body, 'port', { min: 1, max: 65535 })
    const ignoreTlsErrors = optionalBoolean(body, 'ignoreTlsErrors')
    const snmpVersion = optionalEnum(body, 'snmpVersion', SNMP_VERSIONS)
    const snmpCommunity = optionalString(body, 'snmpCommunity', { maxLength: 120 })
    const snmpOid = optionalString(body, 'snmpOid', { maxLength: 160 })
    const snmpExpectedValue = optionalString(body, 'snmpExpectedValue', { maxLength: 200 })
    const snmpMatchMode = optionalEnum(body, 'snmpMatchMode', SNMP_MATCH_MODES)
    const linkedPortId = optionalString(body, 'portId', { maxLength: 80 })
    const snmpIfIndex = optionalInteger(body, 'snmpIfIndex', { min: 0, max: 1_000_000 })
    const snmpCredentialId = optionalString(body, 'snmpCredentialId', { maxLength: 80 })
    const intervalMs = optionalInteger(body, 'intervalMs', { min: 1000, max: 1000 * 60 * 60 * 24 })
    const requestedEnabled = optionalBoolean(body, 'enabled')

    const nextType = (type ?? String(current.type)) as (typeof MONITOR_TYPES)[number]
    const nextTarget = target === undefined ? (current.target == null ? null : String(current.target)) : target
    const nextName = name === undefined ? (current.name ? String(current.name) : 'Primary') : (name ?? 'Primary')
    const nextPath = nextType === 'snmp'
      ? null
      : path === undefined
        ? (current.path == null ? null : String(current.path))
        : path
    const nextPort = port === undefined ? (current.port == null ? null : Number(current.port)) : port
    const nextIgnoreTlsErrors = nextType === 'https'
      ? ignoreTlsErrors === undefined
        ? Number(current.ignoreTlsErrors ?? 0) === 1
        : Boolean(ignoreTlsErrors)
      : false
    const nextSnmpVersion = nextType === 'snmp'
      ? snmpVersion === undefined
        ? (current.snmpVersion ? String(current.snmpVersion) as (typeof SNMP_VERSIONS)[number] : '2c')
        : snmpVersion ?? '2c'
      : null
    const nextSnmpCommunity = nextType === 'snmp'
      ? snmpCommunity === undefined
        ? (current.snmpCommunityEnc == null ? null : String(current.snmpCommunityEnc))
        : encryptMonitorCommunity(snmpCommunity)
      : null
    const nextSnmpOid = nextType === 'snmp'
      ? snmpOid === undefined
        ? (current.snmpOid == null ? null : String(current.snmpOid))
        : snmpOid
      : null
    const nextSnmpExpectedValue = nextType === 'snmp'
      ? snmpExpectedValue === undefined
        ? (current.snmpExpectedValue == null ? null : String(current.snmpExpectedValue))
        : snmpExpectedValue
      : null
    const nextSnmpMatchMode = nextType === 'snmp'
      ? snmpMatchMode === undefined
        ? (current.snmpMatchMode ? String(current.snmpMatchMode) as (typeof SNMP_MATCH_MODES)[number] : 'equals')
        : snmpMatchMode ?? 'equals'
      : 'equals'
    const nextLinkedPortId = nextType === 'snmp'
      ? linkedPortId === undefined
        ? (current.portId == null ? null : String(current.portId))
        : validateMonitorPortId(String(current.deviceId), linkedPortId)
      : null
    const nextSnmpIfIndex = nextType === 'snmp'
      ? snmpIfIndex === undefined
        ? (current.snmpIfIndex == null ? null : Number(current.snmpIfIndex))
        : snmpIfIndex
      : null
    const monitorLabId = getMonitorLabRow(req.params.id)?.labId
    const nextSnmpCredentialId = nextType === 'snmp'
      ? snmpCredentialId === undefined
        ? (current.snmpCredentialId == null ? null : String(current.snmpCredentialId))
        : validateMonitorCredentialId(monitorLabId ?? '', snmpCredentialId)
      : null
    const nextIntervalMs = intervalMs === undefined ? (current.intervalMs == null ? null : Number(current.intervalMs)) : intervalMs
    const nextEnabled = nextType === 'none'
      ? false
      : requestedEnabled === undefined
        ? Number(current.enabled ?? 0) === 1
        : Boolean(requestedEnabled)

    if ((nextType === 'external') !== (current.type === 'external')) throw new ValidationError('Use the external health interface to configure external monitors.');
    if (nextType === 'external' && nextEnabled) {
      const source = db.prepare(`SELECT c.*,b.deviceId AS boundDeviceId,b.sourceIdentity FROM externalMonitorMappings e JOIN integrationRecordBindings b ON b.id=e.bindingId JOIN integrationConnections c ON c.id=b.connectionId WHERE e.monitorId=?`).get(req.params.id) as Record<string, unknown> | undefined;
      if (!source || !source.enabled || source.boundDeviceId !== current.deviceId || source.sourceIdentity !== externalSourceIdentity(source)) throw new ValidationError('Rebind the current source before enabling this external monitor.',409);
    }
    if (nextType !== 'none' && nextType !== 'external' && !nextTarget) {
      throw new ValidationError('Target is required when health checks are enabled.')
    }
    if (nextType === 'snmp' && !nextSnmpOid) {
      throw new ValidationError('SNMP OID is required for SNMP health checks.')
    }
    validateRegexMatch(nextSnmpMatchMode, nextSnmpExpectedValue)
    validateSnmpOid(nextSnmpOid)
    const device = getDeviceLabRow(String(current.deviceId))
    if (!device) {
      return reply.status(404).send({ error: 'Device not found.' })
    }
    validateEnabledSnmpV3Configuration({
      type: nextType,
      enabled: nextEnabled,
      device,
      target: nextTarget,
      port: nextPort ?? 161,
      snmpVersion: nextSnmpVersion,
      snmpCredentialId: nextSnmpCredentialId,
    })

    db.prepare(`
      UPDATE deviceMonitors
      SET
        name = ?,
        type = ?,
        target = ?,
        port = ?,
        path = ?,
        ignoreTlsErrors = ?,
        snmpVersion = ?,
        snmpCommunity = NULL,
        snmpCommunityEnc = ?,
        snmpOid = ?,
        snmpExpectedValue = ?,
        snmpMatchMode = ?,
        portId = ?,
        snmpIfIndex = ?,
        snmpCredentialId = ?,
        intervalMs = ?,
        enabled = ?,
        observedLinkSpeedMbps = NULL
      WHERE id = ?
    `).run(
      nextName,
      nextType,
      nextTarget,
      nextType === 'snmp' ? nextPort ?? 161 : nextPort ?? null,
      nextPath ?? null,
      nextIgnoreTlsErrors ? 1 : 0,
      nextSnmpVersion,
      nextSnmpCommunity,
      nextSnmpOid,
      nextSnmpExpectedValue,
      nextSnmpMatchMode,
      nextLinkedPortId,
      nextSnmpIfIndex,
      nextSnmpCredentialId,
      nextIntervalMs ?? null,
      nextEnabled ? 1 : 0,
      req.params.id,
    )
    probeObservations.delete(req.params.id)
    if (nextType === 'external') resetExternalMonitorResults(undefined, true, req.params.id)
    reconcileDeviceMonitorRollup(String(current.deviceId))

    return listMonitors(String(current.deviceId)).find((monitor) => monitor.id === req.params.id) ?? null
  })

  app.delete<{ Params: { id: string } }>('/:id', (req, reply) => withAuditedDeletion(req, reply, { entityType: "DeviceMonitor", entityId: req.params.id, action: "monitor.delete" }, () => {
    if (!requireAuth(req, reply)) return

    const existing = db.prepare('SELECT id, deviceId, type FROM deviceMonitors WHERE id = ?').get(req.params.id) as { id: string; deviceId: string; type: string } | undefined
    if (!existing) {
      return reply.status(404).send({ error: 'Device monitor not found.' })
    }
    const monitorLab = getMonitorLabRow(req.params.id)
    if (!assertLabWriteFromRow(req, reply, monitorLab)) return

    if (existing.type === 'external') resetExternalMonitorResults(undefined, true, req.params.id)
    db.prepare('DELETE FROM deviceMonitors WHERE id = ?').run(req.params.id)
    reconcileDeviceMonitorRollup(existing.deviceId)
    return true as const
  }))

  app.post('/run', async (req, reply) => {
    if (!requireAuth(req, reply)) return

    const filter = resolveLabIdsForList(req.authUser, req.labAccess ?? [])
    if (!filter.ok) {
      return reply.status(filter.status).send({ error: filter.error })
    }

    const sql = `
      SELECT deviceMonitors.id
      FROM deviceMonitors
      JOIN devices ON devices.id = deviceMonitors.deviceId
      WHERE 1=1
    `
    const filtered = appendLabFilter(sql, [], filter.labIds, 'devices.labId')
    const rows = db.prepare(filtered.sql).all(...filtered.params) as Array<{ id: string }>
    const allowedIds = new Set(rows.map((row) => row.id))
    const monitors = listMonitors().filter((monitor) => monitor.enabled && monitor.type !== 'none' && allowedIds.has(monitor.id))
    const results: Awaited<ReturnType<typeof runMonitorCheck>>[] = []
    for (const monitor of monitors) {
      const result = await runMonitorCheck(monitor.id)
      if (result) results.push(result)
    }
    return { results }
  })

  app.post<{ Params: { deviceId: string } }>('/run/:deviceId', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const device = getDeviceLabRow(req.params.deviceId)
    if (!device) {
      return reply.status(404).send({ error: 'Device not found.' })
    }
    if (!assertLabWrite(req, reply, device.labId)) return
    const results = await runDeviceChecks(req.params.deviceId)
    return { results }
  })

  app.post<{ Params: { id: string } }>('/:id/run', async (req, reply) => {
    if (!requireAuth(req, reply)) return
    const monitorLab = getMonitorLabRow(req.params.id)
    if (!assertLabWriteFromRow(req, reply, monitorLab)) return
    const result = await runMonitorCheck(req.params.id)
    if (!result) {
      return reply.status(404).send({ error: 'Device monitor not found.' })
    }
    return result
  })
}

function parseIfIndexes(body: Record<string, unknown>) {
  if (!('ifIndexes' in body)) return undefined
  const raw = body.ifIndexes
  if (!Array.isArray(raw)) {
    throw new ValidationError('ifIndexes must be an array.')
  }
  if (raw.length > 512) {
    throw new ValidationError('ifIndexes is too large.')
  }
  return raw.map((value) => {
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new ValidationError('ifIndexes must contain non-negative integers.')
    }
    return parsed
  })
}

function resolveSnmpSession(body: Record<string, unknown>, req: FastifyRequest, reply: FastifyReply) {
  const deviceId = requiredString(body, 'deviceId', { maxLength: 80 })
  const device = getDeviceLabRow(deviceId)
  if (!device) {
    throw new ValidationError('Device not found.')
  }

  if (!assertLabWrite(req, reply, device.labId)) return null
  const monitorId = optionalString(body, 'monitorId', { maxLength: 80 })
  if (monitorId && !db.prepare('SELECT id FROM deviceMonitors WHERE id = ? AND deviceId = ?').get(monitorId, deviceId)) {
    throw new ValidationError('Monitor must belong to the selected device.')
  }

  const target =
    optionalString(body, 'target', { maxLength: 200 }) ??
    (device.managementIp ? String(device.managementIp) : null)
  if (!target) {
    throw new ValidationError('SNMP target is required when the device has no management IP.')
  }

  const port = optionalInteger(body, 'port', { min: 1, max: 65535 }) ?? 161
  const timeoutMs = optionalInteger(body, 'timeoutMs', { min: 1000, max: 30_000 }) ?? 8000
  const snmpCredentialId =
    optionalString(body, 'snmpCredentialId', { maxLength: 80 }) ?? device.snmpCredentialId ?? null
  validateMonitorCredentialId(device.labId, snmpCredentialId)

  const communityInput = optionalString(body, 'snmpCommunity', { maxLength: 120 })
  const session = resolveSnmpSessionForTarget({
    deviceId: device.id,
    labId: device.labId,
    host: target,
    port,
    timeoutMs,
    snmpCredentialId,
    snmpVersion: optionalEnum(body, 'snmpVersion', SNMP_VERSIONS),
    snmpCommunity: communityInput === undefined && monitorId && !snmpCredentialId ? loadMonitorCommunity(monitorId, deviceId) : communityInput,
  })

  return { device, session }
}

function validateMonitorCredentialId(labId: string, credentialId: string | null | undefined) {
  if (!credentialId) return null
  const row = db
    .prepare('SELECT id FROM snmpCredentials WHERE id = ? AND labId = ?')
    .get(credentialId, labId) as { id: string } | undefined
  if (!row) {
    throw new ValidationError('SNMP credential must belong to the selected lab.')
  }
  return credentialId
}

function getSnmpCredentialVersion(credentialId: string | null) {
  if (!credentialId) return null
  const row = db
    .prepare('SELECT version FROM snmpCredentials WHERE id = ?')
    .get(credentialId) as { version: (typeof SNMP_VERSIONS)[number] } | undefined
  return row?.version ?? null
}

function validateEnabledSnmpV3Configuration(input: {
  type: (typeof MONITOR_TYPES)[number]
  enabled: boolean
  device: NonNullable<ReturnType<typeof getDeviceLabRow>>
  target: string | null
  port: number
  snmpVersion: (typeof SNMP_VERSIONS)[number] | null
  snmpCredentialId: string | null
}) {
  if (!input.enabled || input.type !== 'snmp') return

  const effectiveCredentialId = input.snmpCredentialId ?? input.device.snmpCredentialId ?? null
  let credential: ReturnType<typeof loadSnmpCredentialSecrets> | null = null
  if (effectiveCredentialId) {
    try {
      credential = loadSnmpCredentialSecrets(effectiveCredentialId, input.device.labId)
    } catch {
      throw new ValidationError('Enabled SNMPv3 monitors require a usable SNMPv3 credential.')
    }
  }

  const requiresV3 = input.snmpVersion === '3' || credential?.version === '3'
  if (!requiresV3) return
  if (!credential || credential.version !== '3') {
    throw new ValidationError('Enabled SNMPv3 monitors require a usable SNMPv3 credential.')
  }

  try {
    buildSnmpSessionFromCredential(credential, {
      host: input.target ?? '127.0.0.1',
      port: input.port,
    })
  } catch {
    throw new ValidationError('Enabled SNMPv3 monitors require a usable SNMPv3 credential.')
  }
}

function validateMonitorPortId(deviceId: string, portId: string | null | undefined) {
  if (!portId) return null
  const row = db
    .prepare('SELECT id FROM ports WHERE id = ? AND deviceId = ?')
    .get(portId, deviceId) as { id: string } | undefined
  if (!row) {
    throw new ValidationError('Port must belong to the selected device.')
  }
  return portId
}

function validateRegexMatch(
  mode: (typeof SNMP_MATCH_MODES)[number],
  expected: string | null | undefined,
) {
  if (mode !== 'regex') return
  if (!expected || !isValidSnmpRegex(expected)) {
    throw new ValidationError('SNMP regex match requires a valid pattern of at most 200 characters.')
  }
}

function writeMonitorAudit(
  actor: string,
  action: string,
  entityId: string,
  summary: string,
) {
  writeAuditLogEntry({ user: actor, action, entityType: 'Device', entityId, summary })
}
