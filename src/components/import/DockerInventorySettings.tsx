import { useEffect, useState } from "react";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { api } from "@/lib/api";
import type { DockerImportSource, IntegrationConnection, IntegrationScope } from "@/lib/types";

const DOCKHAND_LABEL = "Dockhand";
const ALLOW_EXAMPLE = "web-*, db";
const IGNORE_EXAMPLE = "web-test";

type InventoryOptions = DockerImportSource["inventoryOptions"];

export function DockerInventorySettings({ source, disabled, onSave }: {
  source?: DockerImportSource;
  disabled: boolean;
  onSave: (options: InventoryOptions) => void;
}) {
  const { t } = useI18n();
  const [allow, setAllow] = useState(source?.inventoryOptions?.allow.join(", ") ?? "");
  const [ignore, setIgnore] = useState(source?.inventoryOptions?.ignore.join(", ") ?? "");
  const [observeNetwork, setObserveNetwork] = useState(source?.inventoryOptions?.observeNetwork ?? false);
  const split = (text: string) => text.split(/[,\s]+/).filter(Boolean);
  return (
    <div className="space-y-3 pt-2">
      <div className="grid items-end gap-2 md:grid-cols-2">
        <label className="text-xs">{t("Allow names")}
          <Input disabled={disabled} value={allow} placeholder={ALLOW_EXAMPLE} onChange={event => setAllow(event.target.value)} />
        </label>
        <label className="text-xs">{t("Ignore names")}
          <Input disabled={disabled} value={ignore} placeholder={IGNORE_EXAMPLE} onChange={event => setIgnore(event.target.value)} />
        </label>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" disabled={disabled} checked={observeNetwork}
            onChange={event => setObserveNetwork(event.target.checked)} />
          {t("Record IP addresses and port mappings")}
        </label>
        <Button size="sm" type="button" disabled={disabled}
          onClick={() => onSave({ allow: split(allow), ignore: split(ignore), observeNetwork })}>
          {source ? t("Save changes") : t("Add")}
        </Button>
      </div>
      {source?.observations?.map(item => (
        <div key={item.name + item.lastSyncedAt} className="grid gap-1 break-all border-t border-[var(--color-line)] py-2 text-xs md:grid-cols-4">
          <strong>{item.name}</strong>
          <span>{t("IP addresses")} · {item.addresses.join(", ") || "—"}</span>
          <span>{t("Ports")} · {item.ports.join(", ") || "—"}</span>
          <span>{t("Last seen")} · {new Date(item.lastSyncedAt).toLocaleString()}</span>
        </div>
      ))}
    </div>
  );
}

export function DockhandSourceForm({ labId, hosts, onAdded }: {
  labId: string;
  hosts: { id: string; hostname: string }[];
  onAdded: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [connections, setConnections] = useState<IntegrationConnection[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [scopes, setScopes] = useState<IntegrationScope[]>([]);
  const [environment, setEnvironment] = useState("");
  const [host, setHost] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const fallback = t("Docker status refresh failed.");
  useEffect(() => {
    let active = true;
    void api.getIntegrationConnections({ labId }).then(rows => {
      if (active) setConnections(rows.filter(row => row.provider === "dockhand" && row.enabled && row.hasSecret));
    }).catch(() => { if (active) setError(fallback); });
    return () => { active = false; };
  }, [labId, fallback]);

  async function selectConnection(id: string) {
    setConnectionId(id);
    setEnvironment("");
    setScopes([]);
    setError("");
    if (!id) return;
    setBusy(true);
    try {
      const { scopes } = await api.discoverIntegrationScopes({ connectionId: id });
      const connection = connections.find(row => row.id === id);
      const refs = connection?.scopeRefs.length ? connection.scopeRefs : [connection?.siteRef].filter(Boolean);
      const allowed = scopes.filter(scope => !refs.length || refs.some(ref =>
        ref === scope.id || ref?.toLowerCase() === scope.label.toLowerCase()));
      setScopes(allowed);
      if (!allowed.length) setError(t("No results"));
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  }
  async function add(inventoryOptions: InventoryOptions) {
    setBusy(true);
    setError("");
    try {
      await api.addDockhandSource({ labId, connectionId, environmentId: Number(environment),
        autoImportHostDeviceId: host, inventoryOptions });
      await onAdded();
      await selectConnection("");
      setHost("");
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  }
  if (!connections.length) return error ? <p role="alert">{error}</p> : null;
  return (
    <details className="border-t border-[var(--color-line)] pt-3">
      <summary className="cursor-pointer text-sm font-medium">{t("Add")} · {DOCKHAND_LABEL}</summary>
      <fieldset disabled={busy} className="mt-3 grid gap-2 md:grid-cols-3">
        <select className="rk-control" aria-label={t("Connection")} value={connectionId}
          onChange={event => void selectConnection(event.target.value)}>
          <option value="">{t("Connection")}</option>
          {connections.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
        <select className="rk-control" aria-label={t("Environments")} value={environment}
          onChange={event => setEnvironment(event.target.value)}>
          <option value="">{t("Environments")}</option>
          {scopes.map(scope => <option key={scope.id} value={scope.id}>{scope.label}</option>)}
        </select>
        <select className="rk-control" aria-label={t("Host")} value={host} onChange={event => setHost(event.target.value)}>
          <option value="">{t("Auto-import host")}</option>
          {hosts.map(row => <option key={row.id} value={row.id}>{row.hostname}</option>)}
        </select>
      </fieldset>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <DockerInventorySettings key={connectionId} disabled={busy || !environment || !host} onSave={options => void add(options)} />
    </details>
  );
}
