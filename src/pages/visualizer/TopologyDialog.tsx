import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Cable, Network, RefreshCw, Wifi, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { useI18n } from "@/i18n";
import type { TranslationKey } from "@/i18n/translations";
import { api, ApiError, type TopologyReview, type TopologyCandidate, type TopologyResult } from "@/lib/api";
import { canEditInventory, createCable, useStore } from "@/lib/store";
import { deviceTypeBase } from "@/lib/device-types";
import { connectorPairIsUsual } from "@/lib/rack-studio-cables";
import type { Device, Port } from "@/lib/types";

const statusLabels: Record<TopologyResult["status"], TranslationKey> = {
  ok: "Success", partial: "Partial data", unconfigured: "Unavailable",
  failed: "Failed", busy: "Refreshing...", changed: "Inventory changed. Refresh and try again.",
};
const control = "rk-control mt-1 block h-8 w-full max-w-full min-w-0 px-2 text-xs";
const panel = "space-y-3 rounded-lg border border-[var(--border-default)] bg-[var(--surface-2)] p-4";

function ReviewRow({ item, ports, devices, available, writable, busy, run, labId }: {
  item: TopologyCandidate;
  ports: Map<string, Port>;
  devices: Map<string, Device>;
  available: Set<string>;
  writable: boolean;
  busy: boolean;
  run: (action: () => Promise<TopologyReview>) => void;
  labId: string;
}) {
  const { t } = useI18n();
  const [fromId, setFromId] = useState(item.fromPortId);
  const [peerId, setPeerId] = useState(item.peerDeviceId);
  const [toId, setToId] = useState(item.peerPortId ?? "");
  const [approved, approve] = useState(false);
  const device = devices.get(item.fromDeviceId), peer = devices.get(item.peerDeviceId);
  if (!device || !peer || !ports.has(item.fromPortId)) return null;
  const choices = [...ports.values()].filter(p => available.has(p.id));
  const eligibleDevices = new Set(choices.map(p => p.deviceId));
  const from = ports.get(fromId), to = ports.get(toId);
  const unusual = from && to && !connectorPairIsUsual(from, to);
  const interfaces = (id: string) => choices.filter(p => p.deviceId === id).map(p =>
    <option key={p.id} value={p.id}>{p.name} · {p.kind}</option>);
  return (
    <article className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 font-mono text-[11px] font-medium text-[var(--warning)]">
          <span className="w-6 border-t-2 border-dashed" />{t("Inferred")} · {item.sources.join(" + ")}
        </span>
        <span className="text-[var(--text-secondary)]">{t("Last seen")} · {new Date(item.observedAt).toLocaleString()}</span>
      </div>
      <div className="break-words text-sm font-medium">
        {device.hostname} · {ports.get(item.fromPortId)?.name} ↔ {peer.hostname} · {ports.get(item.peerPortId ?? "")?.name ?? t("Unknown port")}
      </div>
      {writable && <>
        <fieldset disabled={busy} className="grid min-w-0 gap-3 md:grid-cols-3">
          <label className="min-w-0">{t("From")} · {device.hostname}
            <select className={control} value={fromId} onChange={e => { setFromId(e.target.value); approve(false); }}>
              {interfaces(device.id)}
            </select>
          </label>
          <label className="min-w-0">{t("To")}
            <select className={control} value={peerId} onChange={e => {
              setPeerId(e.target.value); setToId(""); approve(false);
            }}>
              {[...devices.values()].filter(d => d.id !== device.id && (eligibleDevices.has(d.id) || d.id === peer.id))
                .map(d => <option key={d.id} value={d.id}>{d.hostname}</option>)}
            </select>
          </label>
          <label className="min-w-0">{t("Physical port")}
            <select className={control} value={toId} onChange={e => { setToId(e.target.value); approve(false); }}>
              <option value="">{t("Unknown port")}</option>
              {interfaces(peerId)}
            </select>
          </label>
        </fieldset>
        {unusual && <label className="flex items-center gap-2 text-[var(--warning)]">
          <input type="checkbox" disabled={busy} checked={approved} onChange={e => approve(e.target.checked)} />
          {t("Confirm different connector types")} · {from.kind} ↔ {to.kind}
        </label>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => api.dismissTopology(labId, item.id))}>
            {t("Dismiss")}
          </Button>
          <Button size="sm" disabled={busy || !from || !to || !available.has(fromId) || !available.has(toId) || (!!unusual && !approved)}
            onClick={() => run(async () => {
              await createCable({ fromPortId: fromId, toPortId: toId, topologyEvidenceId: item.id,
                physicalMode: true, confirmUnusual: approved });
              return api.getTopology(labId);
            })}>
            <Cable />{t("Create cable")}
          </Button>
        </div>
      </>}
    </article>
  );
}

export function TopologyDialog({ close }: { close: () => void }) {
  const { t } = useI18n();
  const inventory = useStore(s => s);
  const labId = inventory.lab.id;
  const writable = canEditInventory(inventory.currentUser, labId);
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<TopologyReview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [results, setResults] = useState<TopologyResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TranslationKey>();
  const [interfaceDevice, setInterfaceDevice] = useState("");
  const devices = new Map(inventory.devices.filter(d => d.labId === labId).map(d => [d.id, d]));
  const ports = new Map(inventory.ports.filter(p => devices.has(p.deviceId)).map(p => [p.id, p]));
  const available = new Set(data?.available);
  const switches = [...devices.values()].filter(d => deviceTypeBase(d.deviceType, inventory.deviceTypes) === "switch");
  const assignments = inventory.wifiClientAssociations.filter(a => devices.has(a.clientDeviceId) && devices.has(a.apDeviceId));
  const excluded = new Set(data?.excluded);
  const physical = new Set([...(data?.interfaces ?? []), ...excluded]);
  const configurable = new Set([...ports.values()].filter(p => physical.has(p.id)).map(p => p.deviceId));

  useEffect(() => {
    ref.current?.showModal();
    const controller = new AbortController();
    void api.getTopology(labId, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(() => { if (!controller.signal.aborted) setError("Unavailable"); });
    return () => controller.abort();
  }, [labId]);

  async function run(action: () => Promise<TopologyReview>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      setData(await action());
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409
        ? "Inventory changed. Refresh and try again." : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} aria-labelledby="review-title" onClose={close} onCancel={e => { if (busy) e.preventDefault(); }}
      className="m-auto max-h-[90dvh] w-[min(70rem,96vw)] overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--surface-1)] text-xs text-[var(--text-primary)] backdrop:bg-black/55">
      <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--surface-2)] p-4">
        <div>
          <div className="rk-kicker">{inventory.lab.name} · {t("Logical canvas")}</div>
          <h2 id="review-title" className="mt-1 text-base font-semibold">{t("Review links")}</h2>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={busy || (!data && !error)} onClick={() => void run(() => api.getTopology(labId))}>
            <RefreshCw />{t("Refresh")}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => ref.current?.close()}><X />{t("Close")}</Button>
        </div>
        {error && <p className="w-full text-[var(--danger)]" role="alert">{t(error)}</p>}
      </header>
      {!data && !error && <p className="p-5" role="status">{t("Loading...")}</p>}
      {data && <div className="grid gap-4 p-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <div className="space-y-4">
          <section className={panel}>
            <h3 className="flex items-center gap-2 text-sm font-medium"><Network size={16} />{t("SNMP inventory sync")}</h3>
            {!data.enabled && <p className="text-[var(--warning)]">{t("Disabled")} · <code>SNMP_INVENTORY_SYNC</code></p>}
            {data.enabled && writable && <p className="text-[var(--text-secondary)]">{t("Sync up to eight switches using their saved SNMP credentials.")}</p>}
            <div className="max-h-60 space-y-2 overflow-auto">
              {!switches.length && <span>{t("No results")}</span>}
              {switches.map(d => {
                const ready = data.configured.includes(d.id);
                const checked = selected.includes(d.id);
                return (
                  <div key={d.id} className="flex items-center justify-between gap-1">
                    <label className="flex min-w-0 items-center gap-2">
                      {writable && <input type="checkbox" checked={checked} disabled={busy || !ready || !data.enabled || (!checked && selected.length >= 8)}
                        onChange={() => setSelected(checked ? selected.filter(id => id !== d.id) : [...selected, d.id])} />}
                      <span className="truncate">{d.hostname}</span>
                    </label>
                    <Link className="text-[var(--accent-secondary)] underline" to={"/devices/" + encodeURIComponent(d.id) + "?tab=monitoring"}>
                      {ready ? t("Monitoring") : t("Unavailable")}
                    </Link>
                  </div>
                );
              })}
            </div>
            {writable && <Button size="sm" variant="secondary" disabled={busy || !selected.length || !data.enabled}
              onClick={() => void run(async () => {
                const snapshot = await api.syncTopology(labId, selected);
                setResults(snapshot.results);
                return snapshot;
              })}>{busy ? t("Refreshing...") : t("Run now")}</Button>}
            <div role="status" className="space-y-1">
              {results.map(r => <div key={r.deviceId} className={r.status === "ok" ? "" : "text-[var(--warning)]"}>
                {devices.get(r.deviceId)?.hostname} · {t(statusLabels[r.status])} · {r.count}
              </div>)}
            </div>
          </section>
          <section className={panel}>
            <h3 className="text-sm font-medium">{t("Exclude interfaces")} · {excluded.size}</h3>
            <select className={control} value={interfaceDevice} aria-label={t("Select device")} onChange={e => setInterfaceDevice(e.target.value)}>
              <option value="">{t("Select device")}</option>
              {[...devices.values()].filter(d => configurable.has(d.id)).map(d =>
                <option value={d.id} key={d.id}>{d.hostname}</option>)}
            </select>
            {interfaceDevice && <div className="max-h-56 space-y-2 overflow-auto">
              {[...ports.values()].filter(p => p.deviceId === interfaceDevice && physical.has(p.id)).map(p =>
                <label key={p.id} className="flex items-center gap-2">
                  <input type="checkbox" checked={excluded.has(p.id)} disabled={!writable || busy}
                    onChange={() => void run(() => api.excludeTopologyPort(labId, p.id, !excluded.has(p.id)))} />
                  {p.name}
                </label>)}
            </div>}
          </section>
          <details className={panel}>
            <summary className="cursor-pointer text-sm font-medium"><Wifi className="me-2 inline" size={15} />{t("Connected clients")} · {assignments.length}</summary>
            {assignments.map(a => <p key={a.clientDeviceId}>
              {devices.get(a.clientDeviceId)?.hostname} ↔ {devices.get(a.apDeviceId)?.hostname}
              {a.ssidId && " · " + (inventory.wifiSsids.find(s => s.id === a.ssidId)?.name ?? t("Unknown"))}
            </p>)}
          </details>
        </div>
        <div className="min-w-0 space-y-3">
          <h3 className="text-sm font-semibold">{t("Inferred links")} · {data.candidates.length}</h3>
          {writable && <p className="text-[var(--text-secondary)]">{t("Check both ports before creating a cable.")}</p>}
          {!data.candidates.length && <p className={panel}>{t("No results")}</p>}
          {data.candidates.map(item => <ReviewRow key={item.id} item={item} labId={labId}
            available={available} ports={ports} devices={devices} busy={busy} writable={writable} run={action => void run(action)} />)}
          <details className={panel}>
            <summary className="cursor-pointer text-sm font-medium">{t("Confirmed links")} · {inventory.portLinks.length}</summary>
            {inventory.portLinks.map(link => {
              const from = ports.get(link.fromPortId), to = ports.get(link.toPortId);
              return from && to && <p key={link.id}>
                {devices.get(from.deviceId)?.hostname} · {from.name} ↔ {devices.get(to.deviceId)?.hostname} · {to.name}
              </p>;
            })}
          </details>
        </div>
      </div>}
    </dialog>
  );
}
