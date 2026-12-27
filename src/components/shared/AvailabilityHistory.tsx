import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { useI18n } from "@/i18n";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import type { AvailabilityHistoryData } from "@/lib/types";

type HistoryProps = { labId: string; deviceId?: string; admin?: boolean; canEdit?: boolean };

export function AvailabilityHistory({ labId, deviceId, admin, canEdit }: HistoryProps) {
  const { t, language } = useI18n();
  const devices = useStore(state => state.devices);
  const vlans = useStore(state => state.vlans);
  const ssids = useStore(state => state.wifiSsids);
  const [data, setData] = useState<AvailabilityHistoryData>();
  const [selected, setSelected] = useState(deviceId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const date = (iso: string | null) => iso ? new Date(iso).toLocaleString(language) : "–";
  const unit = (value: number, unit: string) => new Intl.NumberFormat(language,
    { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: 1 }).format(value);
  const percent = new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 2 });
  const period = (hours: number) => hours === 24 ? unit(hours, "hour") : unit(hours / 24, "day");
  const control = "rk-control h-8 max-w-full px-2 text-xs";
  const box = "flex flex-wrap items-center gap-3 border-t border-[var(--color-line)] pt-3";
  const kinds: Record<string, string> = {
    "device.discovered": t("New"), "device.removed": t("Removed"),
    "ip.changed": t("IP"), "vlan.changed": t("VLAN"), "ssid.changed": t("SSID"),
    "container.missing": t("Container") + " · " + t("Missing"),
    "guest.missing": t("Virtual machine") + " · " + t("Missing"),
    "presence.discovered": t("First seen"), "presence.disappeared": t("Missing"),
    "presence.returned": t("Online"), "monitor.online": t("Online"), "monitor.offline": t("Offline"),
    "monitor.degraded": t("Degraded"), "monitor.unknown": t("Unknown"),
  };
  const states: Record<string, string> = { online: t("Online"), offline: t("Offline"), degraded: t("Degraded"),
    unknown: t("Unknown"), maintenance: t("Maintenance"), unmanaged: t("Unmanaged"), delivered: t("Success"),
    failed: t("Failed"), pending: t("Queued"), skipped: "–" };
  const vlan = (id: string | null) => vlans.find(v => v.labId === labId && v.id === id)?.vlanId ?? id;
  const ssid = (id: string | null) => ssids.find(s => s.labId === labId && s.id === id)?.name ?? id;
  const value = (kind: string, raw: string | null) => !raw ? "–" : kind === "vlan.changed" ? vlan(raw)
    : kind === "ssid.changed" ? ssid(raw) : kind.startsWith("monitor.") ? states[raw] ?? raw : raw;

  async function load(id = selected, before?: number, apply?: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await apply?.();
      const next = await api.getAvailabilityHistory({ labId, deviceId: id || undefined, before });
      setData(next);
      setSelected(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="min-w-0 shrink-0 space-y-3 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--surface-1)] p-3 text-xs"
      onToggle={event => { if (event.currentTarget.open && !data) void load(); }}>
      <summary className="cursor-pointer text-sm font-medium">{t("Availability history")}</summary>
      <div className="flex flex-wrap items-center gap-2">
        {!deviceId && <select className={control} aria-label={t("Device")} disabled={busy} value={selected}
          onChange={event => void load(event.target.value)}>
          <option value="">{t("All")}</option>
          {devices.filter(device => device.labId === labId).map(device =>
            <option key={device.id} value={device.id}>{device.hostname}</option>)}
        </select>}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void load()}>
          {busy ? t("Loading...") : t("Refresh")}
        </Button>
      </div>
      {error && <p role="alert" className="text-[var(--color-err)]">{error}</p>}
      {data && <>
        <h3 className="font-medium">{t("Uptime")} · {t("Down")}</h3>
        <p className="text-[var(--color-fg-subtle)]">{t("Uptime uses known checks. Downtime excludes long gaps.")}</p>
        <div className="max-h-72 overflow-auto">
          <table className="rk-table min-w-[660px]">
            <thead><tr><th>{t("Device")}</th><th>{t("Monitor")}</th><th>{t("Last result")}</th>
              <th>{t("Last check")}</th>{[24,168,720].map(hours => <th key={hours}>{period(hours)}</th>)}</tr></thead>
            <tbody>{[...data.devices, ...data.monitors].map(item => <tr key={item.monitorId ?? item.deviceId}>
              <td>{item.hostname}</td><td>{item.name ?? t("Summary")}</td>
              <td>{item.enabled === false ? t("Disabled") : states[item.lastResult ?? "unknown"]}</td>
              <td>{date(item.lastCheckAt)}</td>
              {item.stats.map(stat => <td key={stat.hours} className="whitespace-nowrap tabular-nums"
                title={[[t("Up"), stat.up], [t("Down"), stat.down], [t("Unknown"), stat.unknown]].map(entry => entry.join(" ")).join(" · ")}>
                {stat.uptime === null ? "–" : [percent.format(stat.uptime / 100), unit(stat.downMs / 60000, "minute")].join(" · ")}
              </td>)}
            </tr>)}</tbody>
          </table>
        </div>
        <h3 className="font-medium">{t("Events")}</h3>
        {!data.events.length ? <p>{t("No results")}</p> : <div className="max-h-80 overflow-auto">
          <table className="rk-table min-w-[680px]">
            <thead><tr><th>{t("Time")}</th><th>{t("Device")}</th><th>{t("Action")}</th>
              <th>{t("From")}</th><th>{t("To")}</th><th>{t("IP")}</th><th>{t("MAC")}</th>
              <th>{t("Source")}</th><th>{t("Alerting")}</th></tr></thead>
            <tbody>{data.events.map(event => <tr key={event.id}>
              <td>{date(event.occurredAt)}</td><td>{event.label}</td><td>{kinds[event.kind] ?? event.kind}</td>
              <td>{value(event.kind, event.beforeValue)}</td><td>{value(event.kind, event.afterValue)}</td>
              <td>{event.ipAddress}</td><td>{event.macAddress}</td><td>{event.source}</td>
              <td>{event.suppressed ? t("Maintenance") : states[event.notificationState]}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {data.next && <Button variant="outline" size="sm" disabled={busy} onClick={() => void load(selected, data.next!)}>
          {t("Older events")}
        </Button>}
        {data.presence.length > 0 && <div className="max-h-64 overflow-auto">
          <table className="rk-table min-w-[680px]">
            <caption className="pb-2 text-start font-medium">{t("Discovery")}</caption>
            <thead><tr><th>{t("IP")}</th><th>{t("MAC")}</th><th>{t("VLAN")}</th><th>{t("SSID")}</th>
              <th>{t("Source")}</th><th>{t("First seen")}</th><th>{t("Last seen")}</th></tr></thead>
            <tbody>{data.presence.map(p => <tr key={`${p.cidr}:${p.source}:${p.identity}`}>
              <td>{p.ipAddress} {p.misses === 2 && t("Missing")}</td><td>{p.macAddress}</td>
              <td>{vlan(p.vlanId)}</td><td>{ssid(p.ssidId)}</td><td>{p.source}</td>
              <td>{date(p.firstSeen)}</td><td>{date(p.lastSeen)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {data.maintenance.map(w => <p key={w.deviceId}>{t("Maintenance")} · {devices.find(d => d.id === w.deviceId)?.hostname} · {date(w.startsAt)} → {date(w.endsAt)}</p>)}
        {deviceId && canEdit && <form className={box} onSubmit={event => {
          event.preventDefault();
          void load(selected, undefined, () => api.setMaintenance({ deviceId,
            startsAt: from ? new Date(from).toISOString() : undefined, endsAt: new Date(to).toISOString() }));
        }}>
          <strong>{t("Maintenance")}</strong>
          <label>{t("From")} <input className={control} type="datetime-local" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label>{t("To")} <input required className={control} type="datetime-local" value={to} onChange={e => setTo(e.target.value)} /></label>
          <Button size="sm" type="submit" disabled={busy}>{t("Save")}</Button>
          <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void load(selected, undefined,
            () => api.setMaintenance({ deviceId, endsAt: new Date(Date.now() + 3600000).toISOString() }))}>{t("Maintenance")} · {unit(1,"hour")}</Button>
          {data.maintenance.length > 0 && <Button size="sm" variant="outline" type="button" disabled={busy}
            onClick={() => void load(selected, undefined, () => api.setMaintenance({ deviceId, endsAt: null }))}>{t("Clear")}</Button>}
        </form>}
        {admin && <form className={box} key={data.policy.lastPrunedAt} onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void load(selected, undefined, () => api.setAvailabilityPolicy({ labId,
            retentionDays: Number(form.get("days")), notifyInventory: form.has("notify") }));
        }}>
          <label>{t("Retention (days)")} <input className={control + " w-20"} type="number" min={1} max={90}
            required name="days" defaultValue={data.policy.retentionDays} /></label>
          <label><input type="checkbox" name="notify" defaultChecked={data.policy.notifyInventory} /> {t("Inventory alerts")}</label>
          <Button size="sm" type="submit" disabled={busy}>{t("Save")}</Button>
          <span>{t("Last run")} · {date(data.policy.lastPrunedAt)} · {t("Pruned rows")} · {data.policy.prunedCount}</span>
        </form>}
      </>}
    </details>
  );
}
