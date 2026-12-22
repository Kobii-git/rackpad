import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useI18n } from "@/i18n";
import type { TranslationKey } from "@/i18n/translations";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import type { IntegrationConnection, ProxmoxGuestObservation, ProxmoxObservation } from "@/lib/types";

const REVIEW_LABELS: Record<NonNullable<ProxmoxObservation["reviewReason"]>, TranslationKey> = {
  "source-changed": "The Proxmox source changed.",
  "guest-changed": "The Proxmox guest identity changed or is ambiguous.",
  "guest-missing": "The guest is missing from the Proxmox inventory.",
  incomplete: "Proxmox did not return a complete observation for this guest.",
  unavailable: "Proxmox inventory is unavailable.",
};

interface Props {
  connection: IntegrationConnection;
  canEdit: boolean;
}

export function ProxmoxObservationsPanel(props: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className="border-t border-[var(--color-line)] pt-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">{t("Proxmox observations")}</summary>
      {open && <Observations key={props.connection.id} {...props} />}
    </details>
  );
}

function Observations({ connection, canEdit }: Props) {
  const { t } = useI18n();
  const devices = useStore((state) => state.devices);
  const [observations, setObservations] = useState<ProxmoxObservation[]>();
  const [vmid, setVmid] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [preview, setPreview] = useState<ProxmoxGuestObservation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const requestScope = useRef<AbortController | null>(null);
  const { id, enabled, labId } = connection;
  const localVms = devices.filter((device) => device.labId === labId && device.deviceType === "vm");
  const numericVmid = Number(vmid);
  const validVmid = /^\d+$/.test(vmid) && numericVmid >= 100 && numericVmid <= 999_999_999;

  useEffect(() => {
    const controller = new AbortController();
    requestScope.current = controller;
    void api.getProxmoxObservations(id, controller.signal).then(
      (rows) => { if (!controller.signal.aborted) setObservations(rows); },
      () => { if (!controller.signal.aborted) setError(""); },
    );
    return () => controller.abort();
  }, [id]);

  async function run<T>(request: (signal: AbortSignal) => Promise<T>, accept: (data: T) => void) {
    const signal = requestScope.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await request(signal);
      if (!signal.aborted) accept(result);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : "");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="space-y-3 pt-2">
      {error !== undefined && <p role="alert" className="text-sm text-[var(--danger)]">{error || t("Failed")}</p>}
      {!observations && error === undefined && <p role="status" className="text-sm">{t("Loading...")}</p>}
      {observations?.length === 0 && <p className="text-sm">{t("No linked Proxmox guests.")}</p>}
      {observations?.map((row) => (
        <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <div>
            <Link to={`/devices/${row.deviceId}`} className="font-medium underline">
              {localVms.find((device) => device.id === row.deviceId)?.hostname ?? row.deviceId}
            </Link>
            <p dir="auto">{row.guestName} · {row.node} · {t("Proxmox VMID")} {row.vmid}</p>
            <p className="text-xs text-[var(--text-tertiary)]">
              {t("Last successful collection")} · <time dateTime={row.collectedAt}>{new Date(row.collectedAt).toLocaleString()}</time>
            </p>
            {row.reviewReason && <p role="status" className="text-[var(--danger)]">{t(REVIEW_LABELS[row.reviewReason])}</p>}
          </div>
          {canEdit && <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy || !enabled} onClick={() => void run(
              (signal) => api.refreshProxmoxObservation(id, row.id, signal),
              (updated) => setObservations((previous) => previous?.map((entry) => entry.id === updated.id ? updated : entry)),
            )}>{t("Refresh")}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(
              (signal) => api.unlinkProxmoxObservation(id, row.id, signal),
              () => setObservations((previous) => previous?.filter((entry) => entry.id !== row.id)),
            )}>{t("Unbind")}</Button>
          </div>}
        </div>
      ))}
      {canEdit && enabled && observations && (
        <div className="flex flex-wrap items-end gap-2 text-sm">
          <label className="space-y-1">
            <span className="block">{t("Proxmox VMID")}</span>
            <Input type="text" inputMode="numeric" maxLength={9} value={vmid} disabled={busy}
              onChange={(event) => { setVmid(event.target.value); setPreview(undefined); }} />
          </label>
          <Button size="sm" variant="outline" disabled={!validVmid || busy} onClick={() => {
            setPreview(undefined);
            void run((signal) => api.previewProxmoxObservation(id, numericVmid, signal), setPreview);
          }}>{t("Preview")}</Button>
          {preview && <>
            <p role="status" dir="auto">{preview.guestName} · {preview.node}</p>
            <label className="space-y-1">
              <span className="block">{t("Select device")}</span>
              <select className="rk-control h-8 px-2" disabled={busy} value={deviceId}
                onChange={(event) => setDeviceId(event.target.value)}>
                <option value="">{t("Select device")}</option>
                {localVms.filter((device) => !observations.some((row) => row.deviceId === device.id))
                  .map((device) => <option value={device.id} key={device.id}>{device.hostname}</option>)}
              </select>
            </label>
            <Button size="sm" disabled={!deviceId || busy} onClick={() => void run(
              (signal) => api.linkProxmoxObservation(id, preview, deviceId, signal),
              (row) => {
                setObservations((previous) => [...(previous ?? []).filter((entry) => entry.id !== row.id), row]
                  .sort((a, b) => a.vmid - b.vmid));
                setVmid("");
                setDeviceId("");
                setPreview(undefined);
              },
            )}>{t("Bind device")}</Button>
          </>}
        </div>
      )}
    </div>
  );
}
