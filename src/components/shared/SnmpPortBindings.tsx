import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { useI18n } from "@/i18n";
import { api } from "@/lib/api";
import type { DeviceMonitor, Port } from "@/lib/types";

export function SnmpPortBindings({ deviceId, ports, monitors, onApplied }: {
  deviceId: string;
  ports: Port[];
  monitors: DeviceMonitor[];
  onApplied: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<number>();
  const [choice, setChoice] = useState<{ snapshot: string; portId: string | null }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const interfaces = monitors.filter(monitor =>
    monitor.type === "snmp" && monitor.snmpIfIndex != null &&
    monitor.snmpOid?.replace(/^\./, "") === `1.3.6.1.2.1.2.2.1.8.${monitor.snmpIfIndex}`,
  );
  const indices = [...new Set([...ports, ...interfaces].map(item => item.snmpIfIndex)
    .filter((index): index is number => index != null && index > 0))].sort((a, b) => a - b);
  if (!indices.length) return null;
  const ifIndex = selected && indices.includes(selected) ? selected : indices[0]!;
  const bound = ports.filter(port => port.snmpIfIndex === ifIndex);
  const linked = interfaces.filter(monitor => monitor.snmpIfIndex === ifIndex);
  const expectedPortIds = bound.map(port => port.id).sort();
  const expectedMonitorPorts = Object.fromEntries(linked.map(monitor => [monitor.id, monitor.portId ?? null]));
  const snapshot = JSON.stringify([ifIndex, expectedPortIds, expectedMonitorPorts]);
  // A reload or deletion can change the reviewed interface without a select event.
  const destination = choice?.snapshot === snapshot && (choice.portId === null ||
    ports.some(port => port.id === choice.portId && (port.snmpIfIndex == null || port.snmpIfIndex === ifIndex)))
    ? choice.portId : undefined;
  const selectClass = "max-w-full rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-bg)] p-2";

  async function apply() {
    if (destination === undefined) return;
    setSaving(true);
    setError("");
    try {
      await api.setSnmpPortBinding({
        deviceId, ifIndex, portId: destination,
        expectedPortIds, expectedMonitorPorts,
      });
      setChoice(undefined);
      await onApplied();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Applying the preview failed."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="rounded-[var(--radius-sm)] border border-[var(--color-line)] p-3 text-sm">
      <summary className="cursor-pointer font-medium">{t("Review SNMP port bindings")}</summary>
      <div className="mt-3 space-y-2 break-words">
        <p>{t("Apply changes to this interface and all monitors listed below.")}</p>
        <label className="flex flex-wrap items-center gap-2">
          {t("ifIndex")}
          <select className={selectClass} disabled={saving} value={ifIndex} onChange={event => {
            setSelected(Number(event.target.value));
            setChoice(undefined);
            setError("");
          }}>
            {indices.map(index => <option key={index}>{index}</option>)}
          </select>
        </label>
        <p>{t("Ports")} · {bound.map(port => port.name).join(", ") || t("None")}</p>
        {linked.map(monitor => (
          <p key={monitor.id}>
            {t("Monitor")} · {monitor.name} → {ports.find(port => port.id === monitor.portId)?.name ?? t("None")}
          </p>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label={t("Select a port")} className={selectClass} disabled={saving}
            value={destination === undefined ? "" : destination ?? "-"}
            onChange={event => setChoice({ snapshot, portId: event.target.value === "-" ? null : event.target.value })}>
            <option disabled value="">{t("Select a port")}</option>
            <option value="-">{t("None")}</option>
            {ports.map(port => (
              <option key={port.id} value={port.id} disabled={port.snmpIfIndex != null && port.snmpIfIndex !== ifIndex}>
                {port.name} {port.snmpIfIndex != null && t("(ifIndex {snmpIfIndex})", { snmpIfIndex: port.snmpIfIndex })}
              </option>
            ))}
          </select>
          <Button size="sm" disabled={saving || destination === undefined} onClick={() => void apply()}>
            {saving ? t("Saving...") : t("Apply changes")}
          </Button>
        </div>
        {error && <p role="alert" className="text-[var(--color-err)]">{error}</p>}
      </div>
    </details>
  );
}
