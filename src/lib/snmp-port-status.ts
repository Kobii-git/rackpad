import type { DeviceMonitor, Port } from "@/lib/types";

const IF_OPER_STATUS_OID_PREFIX = "1.3.6.1.2.1.2.2.1.8";

export function isSnmpOperStatusMonitor(monitor: DeviceMonitor): boolean {
  if (monitor.type !== "snmp" || !monitor.enabled) return false;
  const oid = monitor.snmpOid?.replace(/^\./, "") ?? "";
  return oid.startsWith(IF_OPER_STATUS_OID_PREFIX);
}

export function buildSnmpVerifiedPortIds(
  monitors: DeviceMonitor[],
  ports: Port[],
): Set<string> {
  const portsByDeviceAndIndex = new Map<string, Port>();
  for (const port of ports) {
    if (port.snmpIfIndex == null) continue;
    portsByDeviceAndIndex.set(`${port.deviceId}:${port.snmpIfIndex}`, port);
  }

  const verified = new Set<string>();
  for (const monitor of monitors) {
    if (!isSnmpOperStatusMonitor(monitor)) continue;
    if (monitor.portId) {
      verified.add(monitor.portId);
      continue;
    }
    if (monitor.snmpIfIndex == null) continue;
    const port = portsByDeviceAndIndex.get(
      `${monitor.deviceId}:${monitor.snmpIfIndex}`,
    );
    if (port) verified.add(port.id);
  }
  return verified;
}

export function buildSnmpVerifiedPortIdsForDevice(
  monitors: DeviceMonitor[],
  deviceId: string,
  ports: Port[],
): Set<string> {
  const devicePorts = ports.filter((port) => port.deviceId === deviceId);
  const deviceMonitors = monitors.filter((monitor) => monitor.deviceId === deviceId);
  return buildSnmpVerifiedPortIds(deviceMonitors, devicePorts);
}

export interface ObservedPortSpeed {
  mbps: number;
  checkedAt: string;
}

export function buildObservedPortSpeeds(monitors: DeviceMonitor[], ports: Port[]) {
  const portsById = new Map(ports.map(port => [port.id, port]));
  const byDeviceAndIfIndex = new Map<string, Port | null>();
  for (const port of ports) {
    if (port.snmpIfIndex == null) continue;
    const key = `${port.deviceId}:${port.snmpIfIndex}`;
    byDeviceAndIfIndex.set(key, byDeviceAndIfIndex.has(key) ? null : port);
  }

  const monitorsByPortId = new Map<string, DeviceMonitor | null>();
  for (const monitor of monitors) {
    if (!isSnmpOperStatusMonitor(monitor)) continue;
    const normalized = monitor.snmpOid?.replace(/^\./, "") ?? "";
    if (!normalized.startsWith(`${IF_OPER_STATUS_OID_PREFIX}.`)) continue;
    const suffix = normalized.slice(IF_OPER_STATUS_OID_PREFIX.length + 1);
    if (!/^\d+$/.test(suffix)) continue;
    const ifIndex = Number(suffix);
    if (ifIndex < 1 || ifIndex > 0x7fffffff ||
      (monitor.snmpIfIndex != null && monitor.snmpIfIndex !== ifIndex)) continue;

    const port = monitor.portId
      ? portsById.get(monitor.portId)
      : monitor.snmpIfIndex != null && byDeviceAndIfIndex.get(`${monitor.deviceId}:${ifIndex}`);
    if (!port || port.deviceId !== monitor.deviceId || port.linkState !== "up" ||
      (port.snmpIfIndex != null && port.snmpIfIndex !== ifIndex)) continue;
    monitorsByPortId.set(port.id, monitorsByPortId.has(port.id) ? null : monitor);
  }

  const observed = new Map<string, ObservedPortSpeed>();
  for (const [portId, monitor] of monitorsByPortId) {
    const mbps = monitor?.observedLinkSpeedMbps;
    const checkedAt = monitor?.lastCheckAt;
    if (mbps != null && Number.isInteger(mbps) && mbps > 0 && mbps <= 0xffffffff &&
      checkedAt && Number.isFinite(Date.parse(checkedAt))) {
      observed.set(portId, { mbps, checkedAt });
    }
  }
  return observed;
}
