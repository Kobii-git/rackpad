import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useI18n } from "@/i18n";
import { api, ApiError, MACHINE_OPENAPI_PATH, type MachineCapability, type MachineOverview, type ServiceObservation } from "@/lib/api";

type Kind = "tokens" | "webhooks";
type Result = { token?: string; secret?: string; id?: string };

export function MachineAccess({ labId, labName }: { labId: string; labName: string }) {
  const { t, language } = useI18n();
  const [overview, setOverview] = useState<MachineOverview>();
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState(false);
  const [source, setSource] = useState("");
  const [days, setDays] = useState("90");
  const [grants, setGrants] = useState<MachineCapability[]>(["read"]);
  const [destination, setDestination] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState("");
  const access: Record<MachineCapability,string> = {
    read: t("Read inventory"), ingest: t("Ingest observations"), propose: t("Propose inventory"), apply: t("Apply changes"),
  };
  const channels = { delivered: t("Success"), pending: t("Queued"), failed: t("Failed") };
  const date = (value: string | null) => value ? new Date(value).toLocaleString(language) : t("Never");
  const section = "space-y-3 border-t border-[var(--color-line)] pt-3";
  const row = "flex flex-wrap items-center gap-2";
  const blocked = busy || Boolean(secret);

  async function reload(change?: () => Promise<Result>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setConfirm("");
    try {
      if (change) {
        const result = await change();
        setSecret(result.token ?? result.secret ?? "");
        setCopied(false);
      }
      setOverview(await api.getMachineOverview(labId));
    } catch (err) {
      setError(err instanceof ApiError && err.status === 426 ? t("Use HTTPS to create or rotate credentials.")
        : err instanceof Error ? err.message : t("Failed"));
    } finally {
      setBusy(false);
    }
  }

  function controls(type: Kind, id: string) {
    const remove = type === "tokens" ? t("Revoke") : t("Delete");
    const rotating = confirm === "rotate:" + id;
    if (rotating || confirm === "remove:" + id) {
      return <div className={row}>
        <Button size="sm" variant="destructive" disabled={blocked} onClick={() => void reload(() => rotating
          ? api.rotateMachineCredential(labId, type, id, Number(days)) : api.removeMachineCredential(labId, type, id))}>
          {rotating ? t("Rotate") : remove} · {t("Apply")}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setConfirm("")}>{t("Cancel")}</Button>
      </div>;
    }
    return <div className={row}>
      <Button size="sm" variant="outline" disabled={blocked} onClick={() => setConfirm("rotate:" + id)}>{t("Rotate")}</Button>
      <Button size="sm" variant="outline" disabled={blocked} onClick={() => setConfirm("remove:" + id)}>{remove}</Button>
    </div>;
  }

  function observations(rows: ServiceObservation[]) {
    return rows.length ? <div className="max-h-56 space-y-2 overflow-auto">
      {rows.map(item => <details key={item.id}>
        <summary className="cursor-pointer break-words">{item.source} · {item.kind} · {item.subjectId} · {date(item.observedAt)}</summary>
        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(item, null, 2)}</pre>
      </details>)}
    </div> : <p className="text-[var(--color-fg-subtle)]">{t("No results")}</p>;
  }

  return <details className="min-w-0 space-y-4 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--surface-1)] p-4 text-xs"
    onToggle={event => {
      if (event.currentTarget.open) void reload();
      else { setSecret(""); setDestination(""); setConfirm(""); }
    }}>
    <summary className="cursor-pointer text-sm font-semibold">{t("Service tokens")} · {t("Webhooks")} · {labName}</summary>
    <div className={row}>
      <code>{MACHINE_OPENAPI_PATH}</code>
      <Button size="sm" variant="outline" disabled={blocked} onClick={() => void reload()}>{t("Refresh")}</Button>
    </div>
    <p className="text-[var(--color-fg-subtle)]">{t("Use HTTPS to create or rotate credentials.")}</p>
    {error && <p className="text-[var(--color-err)]" role="alert">{error}</p>}
    {secret && <section className="space-y-2 rounded border border-[var(--color-accent)] p-3">
      <strong>{t("Copy this secret now. It is shown only once.")}</strong>
      <code className="block select-all break-all">{secret}</code>
      <div className={row}>
        <Button size="sm" onClick={async () => {
          try { await navigator.clipboard.writeText(secret); setCopied(true); }
          catch { setError(t("Failed")); }
        }}>{copied ? t("Copied") : t("Copy")}</Button>
        <Button size="sm" variant="outline" onClick={() => setSecret("")}>{t("Close")}</Button>
      </div>
    </section>}
    {overview && <>
      <section className={section}>
        <h3 className="text-sm font-medium">{t("Service tokens")}</h3>
        <form className="space-y-3" onSubmit={event => {
          event.preventDefault();
          void reload(async () => {
            const issued = await api.createServiceToken(labId, source, grants, Number(days));
            setSource("");
            return issued;
          });
        }}>
          <div className={row}>
            <label className="flex-1">{t("Source")}
              <Input value={source} onChange={e => setSource(e.target.value)} required maxLength={64}
                pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" autoComplete="off" />
            </label>
            <label>{t("Days")}<Input type="number" min={1} max={365} required className="w-20"
              value={days} onChange={e => setDays(e.target.value)} /></label>
          </div>
          <div className={row}>
            {(Object.keys(access) as MachineCapability[]).map(grant => <label key={grant}>
              <input type="checkbox" checked={grants.includes(grant)} onChange={e =>
                setGrants(e.target.checked ? [...grants,grant] : grants.filter(value => value !== grant))} /> {access[grant]}
            </label>)}
            <Button size="sm" type="submit" disabled={blocked || !grants.length || !source}>{t("Create")}</Button>
          </div>
        </form>
        {overview.tokens.map(token => <div key={token.id} className="flex flex-wrap justify-between gap-2">
          <div className="space-y-1 break-all">
            <strong>{token.source}</strong> · {token.capabilities.map(key => access[key]).join(", ")}
            <div>{t("Expires")} · {date(token.expiresAt)} · {t("Last used")} · {date(token.lastUsedAt)}</div>
          </div>
          {token.revokedAt ? <span>{t("Disabled")}</span> : controls("tokens",token.id)}
        </div>)}
      </section>
      <section className={section}>
        <h3 className="text-sm font-medium">{t("Webhooks")}</h3>
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          void reload(async () => {
            const issued = await api.createWebhook(labId, name, destination);
            setDestination("");
            setName("");
            return issued;
          });
        }}>
          <label>{t("Name")}<Input required value={name} onChange={e => setName(e.target.value)} maxLength={80} /></label>
          <label className="flex-1">{t("URL")}<Input type="url" autoComplete="off" required maxLength={2048}
            value={destination} onChange={e => setDestination(e.target.value)} /></label>
          <Button size="sm" type="submit" disabled={blocked || !name || !destination}>{t("Create")}</Button>
        </form>
        {overview.webhooks.map(hook => <div key={hook.id} className={row + " justify-between"}>
          <strong>{hook.name} · {date(hook.createdAt)}</strong>{controls("webhooks",hook.id)}
        </div>)}
        <details><summary className="cursor-pointer">{t("Deliveries")}</summary>
          <div className="max-h-56 overflow-auto">
            <table className="rk-table min-w-[520px]">
              <thead><tr><th>{t("Name")}</th><th>{t("Events")}</th><th>{t("Status")}</th><th>{t("Attempts")}</th>
                <th>{t("Last run")}</th><th>{t("Retry")}</th></tr></thead>
              <tbody>{overview.deliveries.map(delivery => <tr key={delivery.webhookId + ":" + delivery.eventId}>
                <td>{delivery.name}</td><td>{delivery.kind}</td>
                <td>{channels[delivery.state]} {delivery.statusCode}</td><td>{delivery.attempts}</td>
                <td>{date(delivery.lastAttemptAt)}</td><td>{delivery.nextAttemptAt && date(delivery.nextAttemptAt)}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </details>
      </section>
      <section className={section}>
        <h3 className="text-sm font-medium">{t("Conflicts")}</h3>
        {observations(overview.conflicts)}
        <details><summary className="mb-2 cursor-pointer">{t("Observations")}</summary>{observations(overview.observations)}</details>
      </section>
      <section className={section}>
        <h3 className="text-sm font-medium">{t("Inventory preview")}</h3>
        {!overview.proposals.length && <p>{t("No results")}</p>}
        {overview.proposals.map(draft => <details key={draft.id}>
          <summary className="cursor-pointer">{draft.source} · {draft.kind} · {t("Expires")} · {date(draft.expiresAt)}</summary>
          <pre className="my-2 max-h-60 overflow-auto whitespace-pre-wrap break-all">
            {JSON.stringify({ batch: draft.batch, summary: draft.summary }, null, 2)}
          </pre>
          {draft.appliedAt ? <p>{t("Success")} · {date(draft.appliedAt)}</p> :
            <Button size="sm" disabled={blocked} onClick={() => void reload(() => api.applyMachineProposal(labId, draft.id))}>
              {t("Apply preview")}
            </Button>}
        </details>)}
      </section>
    </>}
  </details>;
}
