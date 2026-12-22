import type { FastifyPluginAsync } from 'fastify'
import { db } from '../db.js'
import { withAuditedDeletion } from '../lib/audited-deletion.js'
import { createId } from '../lib/ids.js'
import { appendLabFilter, assertLabWrite, assertLabWriteFromRow, resolveLabIdsForList } from '../lib/lab-access.js'
import { asObject, requiredString } from '../lib/validation.js'

export const networkSegmentsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { labId?: string } }>('/', async (req, reply) => {
    if (!req.authUser) return reply.status(401).send({ error: 'Authentication required.' })
    const filter = resolveLabIdsForList(req.authUser, req.labAccess ?? [], req.query.labId)
    if (!filter.ok) return reply.status(filter.status).send({ error: filter.error })
    const { sql, params } = appendLabFilter('SELECT * FROM networkSegments', [], filter.labIds)
    return db.prepare(`${sql} ORDER BY name, id`).all(...params)
  })

  app.post('/', async (req, reply) => {
    const body = asObject(req.body)
    const labId = requiredString(body, 'labId', { maxLength: 80 })
    if (!assertLabWrite(req, reply, labId)) return
    const name = requiredString(body, 'name', { maxLength: 120 })
    const id = createId('seg')
    db.prepare('INSERT INTO networkSegments (id, labId, name) VALUES (?, ?, ?)').run(id, labId, name)
    return reply.status(201).send({ id, labId, name })
  })

  app.patch<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const { id } = req.params
    const row = db.prepare('SELECT * FROM networkSegments WHERE id = ?').get(id) as Record<string, unknown> | undefined
    if (!assertLabWriteFromRow(req, reply, row)) return
    const name = requiredString(asObject(req.body), 'name', { maxLength: 120 })
    db.prepare('UPDATE networkSegments SET name = ? WHERE id = ?').run(name, id)
    return { ...row, name }
  })

  app.delete<{ Params: { id: string } }>('/:id', (req, reply) => {
    const { id } = req.params
    return withAuditedDeletion(req, reply, { entityType: 'NetworkSegment', entityId: id, action: 'vlan.segment.delete' }, () => {
      const row = db.prepare('SELECT * FROM networkSegments WHERE id = ?').get(id) as Record<string, unknown> | undefined
      if (!assertLabWriteFromRow(req, reply, row)) return
      if (db.prepare('SELECT 1 FROM vlans WHERE segmentId = ?').get(id)) {
        return reply.status(409).send({ error: 'Move or remove the VLANs in this segment before deleting it.' })
      }
      db.prepare('DELETE FROM networkSegments WHERE id = ?').run(id)
      return true as const
    })
  })
}
