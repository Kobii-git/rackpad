import assert from "node:assert/strict";
import { test } from "node:test";
import { buildObservedPortSpeeds } from "./snmp-port-status.js";
import type { DeviceMonitor, Port } from "./types.js";

const checkedAt = "2026-12-26T12:00:00.000Z";
const port: Port = {
  id: "port-1", deviceId: "switch", name: "Port 1", position: 1,
  kind: "rj45", mode: "access", linkState: "up", snmpIfIndex: 49153, speed: "2.5G",
};
const monitor: DeviceMonitor = {
  id: "monitor-1", deviceId: port.deviceId, name: "Link", type: "snmp",
  enabled: true, ignoreTlsErrors: false, sortOrder: 0,
  portId: port.id, snmpIfIndex: port.snmpIfIndex, snmpOid: "1.3.6.1.2.1.2.2.1.8.49153",
  observedLinkSpeedMbps: 1000, lastCheckAt: checkedAt,
};

test("observed speed resolves explicit and unique ifIndex port bindings", () => {
  assert.deepEqual(buildObservedPortSpeeds([monitor], [port]).get(port.id), { mbps: 1000, checkedAt });
  assert.deepEqual(buildObservedPortSpeeds([{ ...monitor, portId: null }], [port]).get(port.id), { mbps: 1000, checkedAt });
  assert.equal(buildObservedPortSpeeds([{ ...monitor, portId: null }], [port, { ...port, id: "duplicate" }]).size, 0);
});

test("unavailable, mismatched, and competing observations never display as port speed", () => {
  for (const unavailable of [
    { ...monitor, enabled: false },
    { ...monitor, observedLinkSpeedMbps: null },
    { ...monitor, lastCheckAt: null },
    { ...monitor, deviceId: "other-switch" },
    { ...monitor, snmpIfIndex: 49154 },
  ]) {
    assert.equal(buildObservedPortSpeeds([unavailable], [port]).size, 0);
  }
  assert.equal(buildObservedPortSpeeds([monitor], [{ ...port, linkState: "down" }]).size, 0);
  assert.equal(buildObservedPortSpeeds([monitor], [{ ...port, snmpIfIndex: 49154 }]).size, 0);
  assert.equal(buildObservedPortSpeeds([monitor, { ...monitor, id: "duplicate" }], [port]).size, 0);
});
