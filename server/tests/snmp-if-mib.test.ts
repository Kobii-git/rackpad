import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isObservedLinkSpeed } from '../lib/snmp-if-mib.js'

test('IF-MIB link speeds are positive whole Mbps within the Gauge32 range', () => {
  for (const value of [1, 100, 1000, 2500, 10000, 0xffffffff]) {
    assert.equal(isObservedLinkSpeed(value), true)
  }
  for (const value of [null, 0, -1, 2.5, '2500', 0x100000000]) {
    assert.equal(isObservedLinkSpeed(value), false)
  }
})
