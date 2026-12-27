import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useI18n } from "@/i18n";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import type { StorageSource } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader, CardHeading, CardTitle } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";

const provider = "Unraid";
const gigabytes = new Intl.NumberFormat(undefined, { style: "unit", unit: "gigabyte", maximumFractionDigits: 2 });
const degrees = new Intl.NumberFormat(undefined, { style: "unit", unit: "celsius" });
const endpointExample = "https://nas.example.com/graphql";

function Connection({ source, disabled, save }: {
  source?: StorageSource; disabled: boolean;
  save: (data: Parameters<typeof api.saveStorageSource>[2]) => void;
}) {
  const { t } = useI18n();
  const [endpoint, setEndpoint] = useState(source?.endpoint ?? "");
  const [key, setKey] = useState("");
  const [enabled, setEnabled] = useState(source?.enabled ?? false);
  return (
    <form className="grid gap-3 rounded-md border border-[var(--color-line)] p-3 text-xs md:grid-cols-2" onSubmit={event => {
      event.preventDefault();
      save({ endpoint, apiKey: key.trim() || undefined, enabled });
      setKey("");
    }}>
      <label>{provider} · {t("Endpoint")}
        <Input required type="url" disabled={disabled} value={endpoint} placeholder={endpointExample}
          onChange={e => setEndpoint(e.target.value)} />
      </label>
      <label>{t("API key")} {source?.hasKey && "✓"}
        <Input type="password" autoComplete="new-password" disabled={disabled} minLength={8}
          required={!source?.hasKey || source.endpoint !== endpoint} value={key} onChange={e => setKey(e.target.value)} />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={enabled} disabled={disabled} onChange={e => setEnabled(e.target.checked)} />
        {t("Auto-sync")} · {t("Hourly")}
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        {source?.hasKey && source.endpoint && <Button size="sm" variant="outline" type="button" disabled={disabled}
          onClick={() => { setKey(""); save({ endpoint: source.endpoint!, enabled: false, clearKey: true }); }}>
          {t("Clear")} · {t("API key")}
        </Button>}
        <Button size="sm" type="submit" disabled={disabled}>{t("Save")}</Button>
      </div>
    </form>
  );
}

export function StorageHealth({ labId, canEdit }: { labId: string; canEdit: boolean }) {
  const { t } = useI18n();
  const devices = useStore(s => s.devices).filter(device => device.labId === labId);
  const drives = useStore(s => s.storageDrives).filter(drive => drive.labId === labId);
  const [sources, setSources] = useState<StorageSource[]>([]);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    try {
      const data = await api.getStorageObservations(labId, request.signal);
      if (!request.signal.aborted) setSources(data);
    } catch (e) {
      if (!request.signal.aborted) setError(e instanceof Error ? e.message : t("Error"));
    }
  }, [labId, t]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => { clearInterval(timer); controller.current?.abort(); };
  }, [load]);
  const deviceId = selected || sources[0]?.deviceId || "";
  const source = sources.find(row => row.deviceId === deviceId);
  const snapshot = source?.snapshot;
  const labels = { healthy: t("Healthy"), degraded: t("Degraded"), failed: t("Failed"), unknown: t("Unknown") };
  const date = (value?: string | null) => value ? new Date(value).toLocaleString() : "—";
  const title = (id: string) => devices.find(device => device.id === id)?.hostname ?? id;
  const attention = sources.filter(row => row.stale || row.snapshot?.health === "failed" || row.snapshot?.health === "degraded");
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await task(); }
    catch (e) { setError(e instanceof Error ? e.message : t("Error")); }
    finally {
      if (!controller.current?.signal.aborted) await load();
      setBusy(false);
    }
  }
  if (!canEdit && !sources.length && !error) return null;
  return (
    <Card className="mt-4" data-testid="storage-health">
      <CardHeader>
        <CardTitle><CardHeading>{t("Storage")} · {t("Health")}</CardHeading></CardTitle>
        {attention.length > 0 && <span className="text-sm font-medium">{t("Needs attention")} · {attention.length}</span>}
      </CardHeader>
      <CardBody className="min-w-0 space-y-4">
        <div className="flex flex-wrap gap-2">
          {sources.map(item => (
            <button key={item.deviceId} type="button" disabled={busy} onClick={() => { setSelected(item.deviceId); setError(""); }}
              className="rk-filter-pill max-w-full truncate" data-active={item.deviceId === deviceId}>
              {title(item.deviceId)} · {item.stale ? t("Stale") : labels[item.snapshot?.health ?? "unknown"]}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && <select className="rk-control max-w-full" disabled={busy} value={deviceId}
            aria-label={t("Select device")} onChange={e => { setSelected(e.target.value); setError(""); }}>
            <option value="" disabled>{t("Select device")}</option>
            {devices.map(d => <option key={d.id} value={d.id}>{d.hostname}</option>)}
          </select>}
          {source?.hasKey && canEdit && <Button type="button" size="sm" variant="outline"
            disabled={busy} onClick={() => void run(() => api.refreshStorage(labId, deviceId))}>{t("Refresh")}</Button>}
        </div>
        {error && <p role="alert" className="break-words text-sm text-red-500">{error}</p>}
        {canEdit && deviceId && <Connection key={JSON.stringify([deviceId, source?.endpoint, source?.hasKey, source?.enabled])}
          disabled={busy} source={source} save={data => void run(() => api.saveStorageSource(labId, deviceId, data))} />}
        {source && <div className="flex flex-wrap gap-4 text-xs">
          <strong>{source.failed ? t("Failed") : source.stale ? t("Stale") : t("Connected")}</strong>
          <span>{t("Last checked")} · {date(source.attemptedAt)}</span>
          <span>{t("Last successful collection")} · {date(source.observedAt)}</span>
        </div>}
        {snapshot && <>
          <div className="space-y-1 text-sm">
            <strong>{snapshot.host} · {t("Version")} {snapshot.version} · {snapshot.state} · {labels[snapshot.health]}</strong>
            {snapshot.parity && <p>{t("Parity check")} · {snapshot.parity.state} · {date(snapshot.parity.checkedAt)}
              {snapshot.parity.errors != null && <> · {t("Error")} · {snapshot.parity.errors}</>}</p>}
            {snapshot.pools.map(pool => <p key={pool.name} className="break-words">
              {pool.name} · {labels[pool.health]} · {pool.disks.length} {t("Drives")} {pool.datasets.join(", ")}
            </p>)}
          </div>
          <div className="overflow-auto">
            <table className="w-full text-left text-xs">
              <thead><tr>{[t("Drive bays"), t("Role"), t("Model"), t("Serial"), t("Capacity"), t("Health"),
                t("Drive inventory")].map(label => <th key={label} className="p-2">{label}</th>)}</tr></thead>
              <tbody>{snapshot.disks.map(disk => {
                const drive = drives.find(d => d.id === disk.driveId);
                return <tr key={disk.key} className="border-t border-[var(--color-line)]">
                  <td className="p-2">{disk.bay}<br />{disk.device}</td>
                  <td className="p-2">{disk.role}</td>
                  <td className="p-2">{disk.model ?? "—"}</td>
                  <td className="p-2 font-mono">{disk.serial ?? "—"}</td>
                  <td className="p-2">{disk.capacityBytes == null ? "—" : gigabytes.format(disk.capacityBytes / 1e9)}</td>
                  <td className="p-2"><strong>{labels[disk.health]}</strong> · {disk.state}<br />
                    {disk.smart} {disk.temperatureC == null ? "" : degrees.format(disk.temperatureC)}</td>
                  <td className="p-2">
                    {drive && <Link className="underline" to={"/storage?tab=drives&driveId=" + encodeURIComponent(drive.id)}>
                      {[drive.deviceHostname, drive.slotName, drive.poolName, drive.serial || drive.id].filter(Boolean).join(" · ")}
                    </Link>}
                    {canEdit && <select className="rk-control block max-w-56" aria-label={disk.bay} disabled={busy}
                      value={disk.manual ? disk.driveId ?? "" : "auto"}
                      onChange={event => {
                        const value = event.target.value;
                        void run(() => api.mapStorageDisk(labId, deviceId, { diskKey: disk.key,
                          driveId: value === "auto" || !value ? null : value, automatic: value === "auto" }));
                      }}>
                      <option value="auto">{t("Automatic")}</option>
                      <option value="">{t("Unassigned")}</option>
                      {drives.map(d => <option key={d.id} value={d.id}>{[d.model, d.serial || d.id].join(" · ")}</option>)}
                    </select>}
                  </td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        </>}
      </CardBody>
    </Card>
  );
}
