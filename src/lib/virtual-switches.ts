import type { Device, VirtualSwitch } from "@/lib/types";

export function getPortVirtualSwitches(
  device: Pick<Device, "id" | "parentDeviceId"> | undefined,
  virtualSwitches: readonly VirtualSwitch[],
) {
  if (!device) return [];
  const hostDeviceId = device.parentDeviceId ?? device.id;
  return virtualSwitches.filter((entry) => entry.hostDeviceId === hostDeviceId);
}
