import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useI18n } from "@/i18n";
import type { TranslationKey } from "@/i18n/translations";
import { api } from "@/lib/api";
import { loadAll } from "@/lib/store";
import type { ProxmoxSyncReview } from "@/lib/types";

const FIELD_LABELS: Record<ProxmoxSyncReview["changes"][number]["field"], TranslationKey> = {
  hostname: "Hostname",
  cpuCores: "CPU cores",
  memoryGb: "Memory GB",
  storageGb: "Storage GB",
};

interface Props {
  connectionId: string;
  enabled: boolean;
  lastRun: string;
  providerName: string;
  labName: string;
  automatic: boolean;
  savePolicy: (automatic: boolean) => Promise<void>;
}

export function ProxmoxSyncReviewPanel(props: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className="border-t border-[var(--color-line)] pt-2" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">{t("Proxmox sync review")}</summary>
      {open && <SyncReviews {...props} />}
    </details>
  );
}

function SyncReviews({ connectionId, enabled, lastRun, providerName, labName, automatic, savePolicy }: Props) {
  const { t } = useI18n();
  const [rows, setRows] = useState<ProxmoxSyncReview[]>();
  const [refresh, setRefresh] = useState(0);
  const [working, setWorking] = useState(false);
  const [choice, setChoice] = useState<boolean>();
  const [error, setError] = useState<string>();
  const request = useRef<AbortController | null>(null);
  const action = useRef<AbortController | null>(null);

  useEffect(() => () => action.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    void api.getProxmoxSyncReviews(connectionId, controller.signal).then(
      reviews => { if (!controller.signal.aborted) setRows(reviews); },
      () => { if (!controller.signal.aborted) setError(""); },
    );
    return () => controller.abort();
  }, [connectionId, lastRun, refresh]);

  async function decide(row: ProxmoxSyncReview, decision: "apply" | "dismiss") {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    request.current?.abort();
    setWorking(true);
    setError(undefined);
    try {
      await api.decideProxmoxSyncReview(connectionId, row.deviceId, decision, row.token, controller.signal);
      if (!controller.signal.aborted) {
        setRows(previous => previous?.filter(entry => entry.deviceId !== row.deviceId));
        if (decision === "apply") void loadAll();
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "");
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setWorking(false);
        setRefresh(previous => previous + 1);
      }
    }
  }

  async function save() {
    if (working || choice === undefined || choice === automatic) return;
    setWorking(true);
    setError(undefined);
    try {
      await savePolicy(choice);
      setChoice(undefined);
    } catch {
      setError(t("Something went wrong. Try again."));
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="space-y-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-line)] p-3">
        <div className="space-y-1">
          <label className="flex items-center gap-2">
            <input type="checkbox" disabled={working} checked={choice ?? automatic}
              onChange={event => setChoice(event.target.checked)} />
            {t("Automatically apply verified changes during future syncs in this lab")}
          </label>
          <p className="text-xs text-[var(--text-secondary)]">
            <bdi>{labName}</bdi> · {Object.values(FIELD_LABELS).map(label => t(label)).join(", ")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span role="status">{automatic ? t("Automatic") : t("Manual")}</span>
          <Button size="sm" disabled={working || choice === undefined || choice === automatic} onClick={() => void save()}>
            {t("Save changes")}
          </Button>
        </div>
      </div>
      <Button size="sm" variant="outline" disabled={working} onClick={() => {
        setError(undefined);
        setRefresh(previous => previous + 1);
      }}>{t("Refresh")}</Button>
      {error !== undefined && <p role="alert" className="text-[var(--danger)]">{error || t("Failed")}</p>}
      {!rows && error === undefined && <p role="status">{t("Loading...")}</p>}
      {rows?.length === 0 && <p>{t("No results")}</p>}
      <ul className="divide-y divide-[var(--color-line)]">
        {rows?.map(row => (
          <li key={row.deviceId} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Link to={`/devices/${encodeURIComponent(row.deviceId)}`} className="font-medium underline" dir="auto">{row.hostname}</Link>
              <span className="text-[var(--text-muted)]" dir="auto">{row.labName}</span>
              {row.missingSince && <>
                <Badge tone="warn">{t("Missing")}</Badge>
                <time dateTime={row.missingSince}>{new Date(row.missingSince).toLocaleString()}</time>
              </>}
            </div>
            {row.changes.length > 0 && <>
              <div className="overflow-x-auto">
                <table className="rk-table">
                  <thead><tr><th scope="col">{t("Name")}</th><th scope="col">{t("Rackpad")}</th><th scope="col">{providerName}</th></tr></thead>
                  <tbody>
                    {row.changes.map(change => (
                      <tr key={change.field}>
                        <th scope="row">{t(FIELD_LABELS[change.field])}</th>
                        <td dir="auto">{change.before ?? t("Unknown")}</td>
                        <td dir="auto">{change.after}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={working || !enabled} onClick={() => void decide(row, "apply")}>{t("Apply changes")}</Button>
                <Button size="sm" variant="outline" disabled={working || !enabled} onClick={() => void decide(row, "dismiss")}>{t("Dismiss")}</Button>
              </div>
            </>}
          </li>
        ))}
      </ul>
    </div>
  );
}
