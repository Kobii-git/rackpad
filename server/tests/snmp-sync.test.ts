import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'rackpad-snmp-sync-test-'))
process.env.DATABASE_PATH = path.join(tempDir, 'rackpad-test.db')
process.env.NODE_ENV = 'test'
process.env.RACKPAD_SECRET_KEY = 'rackpad-test-secret-key'

const { db } = await import('../db.js')
const { buildSnmpSyncPreview, applySnmpSyncPreview } = await import('../lib/snmp-sync.js')

after(() => {
  db.close()
  rmSync(tempDir, { recursive: true, force: true })
})

beforeEach(() => {
  db.prepare('DELETE FROM ipAssignments').run()
  db.prepare('DELETE FROM dhcpScopes').run()
  db.prepare('DELETE FROM subnets').run()
  db.prepare('DELETE FROM vlans').run()
  db.prepare(`
    INSERT OR IGNORE INTO labs (id, name, description, location)
    VALUES ('lab_home', 'Home Lab', NULL, NULL)
  `).run()
})

test('buildSnmpSyncPreview merge proposes creates only', () => {
  db.prepare(`
    INSERT INTO vlans (id, labId, vlanId, name, description, color)
    VALUES ('v_existing', 'lab_home', 10, 'Old Name', NULL, NULL)
  `).run()

  const preview = buildSnmpSyncPreview({
    profileId: 'standard-l2-l3',
    deviceId: 'dev_test',
    labId: 'lab_home',
    target: '10.0.0.1',
    policy: 'merge',
    collection: {
      vlans: [
        { vlanNumber: 10, name: 'Users' },
        { vlanNumber: 20, name: 'Servers' },
      ],
      subnets: [{ cidr: '192.168.20.0/24', name: 'SNMP 192.168.20.0/24' }],
      dhcpScopes: [],
    },
  })

  assert.equal(preview.summary.vlanCreates, 1)
  assert.equal(preview.summary.vlanUpdates, 0)
  assert.equal(preview.summary.vlanDeletes, 0)
  assert.equal(preview.summary.subnetCreates, 1)
  assert.equal(
    preview.vlans.find((entry) => entry.vlanNumber === 10)?.action,
    'unchanged',
  )
})

test('buildSnmpSyncPreview mirror marks missing inventory as delete with blockers', () => {
  db.prepare(`
    INSERT INTO vlans (id, labId, vlanId, name, description, color)
    VALUES ('v_keep', 'lab_home', 99, 'Legacy', NULL, NULL)
  `).run()
  db.prepare(`
    INSERT INTO subnets (id, labId, cidr, name, description, vlanId)
    VALUES ('s_keep', 'lab_home', '10.10.0.0/24', 'Legacy subnet', NULL, NULL)
  `).run()
  db.prepare(`
    INSERT INTO ipAssignments (id, subnetId, ipAddress, assignmentType)
    VALUES ('ip1', 's_keep', '10.10.0.10', 'static')
  `).run()

  const preview = buildSnmpSyncPreview({
    profileId: 'standard-l2-l3',
    deviceId: 'dev_test',
    labId: 'lab_home',
    target: '10.0.0.1',
    policy: 'mirror',
    collection: {
      vlans: [],
      subnets: [],
      dhcpScopes: [],
    },
  })

  const vlanDelete = preview.vlans.find((entry) => entry.vlanNumber === 99)
  const subnetDelete = preview.subnets.find((entry) => entry.cidr === '10.10.0.0/24')
  assert.equal(vlanDelete?.action, 'delete')
  assert.equal(subnetDelete?.action, 'delete')
  assert.equal(subnetDelete?.blockedReason, 'Subnet has IP assignments.')
})

test('unscoped mirror preserves VLANs and subnets in named segments when VLAN numbers repeat', () => {
  db.prepare("INSERT INTO networkSegments (id, labId, name) VALUES ('seg_west', 'lab_home', 'West')").run()
  db.prepare("INSERT INTO vlans (id, labId, vlanId, name, segmentId) VALUES ('v_segmented', 'lab_home', 42, 'Manual', 'seg_west')").run()
  db.prepare("INSERT INTO subnets (id, labId, cidr, name, vlanId) VALUES ('s_segmented', 'lab_home', '10.42.0.0/24', 'Manual subnet', 'v_segmented')").run()
  const input = {
    profileId: 'standard-l2-l3', deviceId: 'dev_test', labId: 'lab_home', target: '10.42.0.1', policy: 'mirror' as const,
    collection: {
      vlans: [{ vlanNumber: 42, name: 'Collected' }],
      subnets: [{ cidr: '10.42.0.0/24', vlanNumber: 42, name: 'Collected subnet' }],
      dhcpScopes: [{ name: 'Collected pool', startIp: '10.42.0.16', endIp: '10.42.0.64', subnetCidr: '10.42.0.0/24' }],
    },
  }
  const preview = buildSnmpSyncPreview(input)
  assert.equal(preview.summary.vlanCreates, 1)
  assert.deepEqual(preview.subnets, [])
  assert.equal(preview.dhcp.conflicts.length, 1)
  const applied = applySnmpSyncPreview({ preview, actor: 'admin', allowDeletes: true })
  assert.equal(applied.createdVlanIds.length, 1)
  assert.equal(applied.createdDhcpScopeIds.length, 0)
  assert.equal(db.prepare("SELECT segmentId FROM vlans WHERE id = ?").pluck().get(applied.createdVlanIds[0]), null)
  assert.equal(db.prepare("SELECT vlanId FROM subnets WHERE id = 's_segmented'").pluck().get(), 'v_segmented')
  const missing = buildSnmpSyncPreview({ ...input, collection: { vlans: [], subnets: [], dhcpScopes: [] } })
  assert.deepEqual(missing.subnets, [])
  assert.equal(missing.vlans.length, 1)
  assert.equal(missing.vlans[0].existingId, applied.createdVlanIds[0])
})

test('applySnmpSyncPreview merge creates inventory and skips deletes', () => {
  const preview = buildSnmpSyncPreview({
    profileId: 'standard-l2-l3',
    deviceId: 'dev_test',
    labId: 'lab_home',
    target: '10.0.0.1',
    policy: 'merge',
    collection: {
      vlans: [{ vlanNumber: 30, name: 'Guest' }],
      subnets: [{ cidr: '172.16.30.0/24', name: 'Guest subnet' }],
      dhcpScopes: [],
    },
  })

  const result = applySnmpSyncPreview({
    preview,
    actor: 'admin',
  })

  assert.equal(result.createdVlanIds.length, 1)
  assert.equal(result.createdSubnetIds.length, 1)
  assert.equal(result.skippedDeletes, 0)

  const vlan = db
    .prepare('SELECT name FROM vlans WHERE labId = ? AND vlanId = ?')
    .get('lab_home', 30) as { name: string }
  assert.equal(vlan.name, 'Guest')
})

test('DHCP sync reports conflicts and applies valid scopes idempotently', () => {
  db.prepare(`INSERT INTO subnets (id, labId, cidr, name) VALUES ('s_dhcp', 'lab_home', '10.20.0.0/24', 'DHCP subnet')`).run()
  db.prepare(`INSERT INTO dhcpScopes (id, subnetId, name, startIp, endIp) VALUES ('scope_existing', 's_dhcp', 'Existing', '10.20.0.20', '10.20.0.40')`).run()
  const preview = buildSnmpSyncPreview({
    profileId: 'pfsense-opnsense', deviceId: 'dev_test', labId: 'lab_home', target: '10.20.0.1', policy: 'merge',
    collection: {
      vlans: [], subnets: [{ cidr: '10.20.0.0/24', name: 'DHCP subnet' }],
      dhcpScopes: [
        { name: 'Valid', startIp: '10.20.0.100', endIp: '10.20.0.150', subnetCidr: '10.20.0.0/24' },
        { name: 'Overlap', startIp: '10.20.0.30', endIp: '10.20.0.50', subnetCidr: '10.20.0.0/24' },
      ],
    },
  })
  assert.equal(preview.summary.dhcpCreates, 1)
  assert.equal(preview.summary.dhcpConflicts, 1)
  const first = applySnmpSyncPreview({ preview, actor: 'admin' })
  assert.equal(first.createdDhcpScopeIds.length, 1)
  assert.equal(first.skippedDhcpScopes, 1)
  const secondPreview = buildSnmpSyncPreview({
    profileId: 'pfsense-opnsense', deviceId: 'dev_test', labId: 'lab_home', target: '10.20.0.1', policy: 'merge',
    collection: { vlans: [], subnets: [{ cidr: '10.20.0.0/24', name: 'DHCP subnet' }], dhcpScopes: [{ name: 'Valid', startIp: '10.20.0.100', endIp: '10.20.0.150', subnetCidr: '10.20.0.0/24' }] },
  })
  const second = applySnmpSyncPreview({ preview: secondPreview, actor: 'admin' })
  assert.equal(second.createdDhcpScopeIds.length, 0)
})
