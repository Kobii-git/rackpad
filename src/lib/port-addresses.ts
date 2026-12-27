import type { IpAssignment, Port } from "./types";

export function portAddresses(devicePorts: Port[], ipAssignments: IpAssignment[], ownerId?: string) {
  const portIds = new Set(devicePorts.map((port) => port.id));
  const assignmentsByPort = new Map<string, IpAssignment[]>();
  for (const assignment of ipAssignments) {
    const { portId, deviceId, integrity } = assignment;
    if (
      !portId ||
      !portIds.has(portId) ||
      (deviceId && deviceId !== ownerId) ||
      (integrity && integrity.state !== "ok")
    ) continue;

    const portAssignments = assignmentsByPort.get(portId);
    if (portAssignments) portAssignments.push(assignment);
    else assignmentsByPort.set(portId, [assignment]);
  }
  return assignmentsByPort;
}
