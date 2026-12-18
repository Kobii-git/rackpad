import { db } from '../db.js'
import { optionalString, ValidationError } from './validation.js'

export const VLAN_WITH_SEGMENT_SQL = `
  SELECT vlans.*, networkSegments.name AS segmentName
  FROM vlans LEFT JOIN networkSegments ON networkSegments.id = vlans.segmentId
`

export function getVlanWithSegment(id: string) {
  return db.prepare(`${VLAN_WITH_SEGMENT_SQL} WHERE vlans.id = ?`).get(id) as Record<string, unknown> | undefined
}

export function readVlanSegment(body: Record<string, unknown>, labId: string) {
  const segmentId = optionalString(body, 'segmentId', { maxLength: 80 })
  if (segmentId && !db.prepare('SELECT 1 FROM networkSegments WHERE id = ? AND labId = ?').get(segmentId, labId)) {
    throw new ValidationError('The network segment must belong to this lab.')
  }
  return segmentId
}
