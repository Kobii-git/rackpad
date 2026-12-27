import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import { useI18n } from "@/i18n";
import { api } from "@/lib/api";
import type { GwnWirelessSnapshot } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader, CardHeading, CardLabel, CardTitle } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/Tabs";

const provider = "Grandstream GWN";
const pageSize = 50;
function timestamp(value: string | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function GwnWireless({ labId }: { labId: string }) {
  const { t } = useI18n();
  const [snapshots, setSnapshots] = useState<GwnWirelessSnapshot[]>([]);
  const [params, setParams] = useSearchParams();
  const connectionId = params.get("gwn");
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const pending = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    try {
      const result = await api.getGwnWireless(labId, controller.signal);
      if (controller.signal.aborted) return;
      setSnapshots(result.snapshots);
      setFailed(false);
    } catch {
      if (!controller.signal.aborted) {
        setSnapshots([]);
        setFailed(true);
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [labId]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    return () => {
      clearInterval(timer);
      pending.current?.abort();
    };
  }, [refresh]);

  const current = connectionId ? snapshots.find(snapshot => snapshot.connectionId === connectionId) : snapshots[0];
  if (!current && !failed && (!connectionId || loading)) return null;

  return (
    <Card className="mb-4 min-w-0" data-testid="gwn-wireless">
      <CardHeader className="flex-wrap items-center">
        <CardTitle>
          <CardLabel>{provider}</CardLabel>
          <CardHeading>{t("Observations")}</CardHeading>
        </CardTitle>
        <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs">
          {(snapshots.length > 1 || (!current && snapshots.length > 0)) ? (
            <select className="rk-control max-w-full" aria-label={t("Connection")}
              value={current?.connectionId ?? ""} onChange={event => {
                const next = new URLSearchParams(params);
                next.set("gwn", event.target.value);
                setParams(next, { replace: true });
              }}>
              {!current && <option value="" disabled>{t("Connection")}</option>}
              {snapshots.map(snapshot => (
                <option key={snapshot.connectionId} value={snapshot.connectionId}>{snapshot.name}</option>
              ))}
            </select>
          ) : current && <strong className="break-all">{current.name}</strong>}
          {current ? (
            <span className="text-[var(--text-secondary)]">
              {t("Last successful collection")} · <time dateTime={current.observedAt}>{timestamp(current.observedAt)}</time>
            </span>
          ) : !failed && <span role="status">{t("No results")}</span>}
          {failed && <span role="alert" className="text-[var(--danger)]">{t("Unavailable")}</span>}
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void refresh()}>
            <RefreshCw className="size-3.5" />
            {t("Refresh")}
          </Button>
        </div>
      </CardHeader>
      {current && <WirelessTables key={current.connectionId} snapshot={current} />}
    </Card>
  );
}

function WirelessTables({ snapshot }: { snapshot: GwnWirelessSnapshot }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const search = query.trim().toLowerCase();
  const matches = (row: object) => !search || Object.values(row).some(
    value => value != null && String(value).toLowerCase().includes(search),
  );
  const apNames = new Map(snapshot.radios.map(radio => [JSON.stringify([radio.network, radio.apMac]), radio.name]));
  const apName = (network: string, mac: string) => apNames.get(JSON.stringify([network, mac]));
  const clients = snapshot.clients.filter(client => matches(client) ||
    apName(client.network, client.apMac)?.toLowerCase().includes(search));
  const radios = snapshot.radios.filter(matches);

  return (
    <CardBody>
      <Tabs defaultValue="clients" onValueChange={() => setLimit(pageSize)}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <TabsList aria-label={provider} className="max-w-full flex-wrap">
            <TabsTrigger value="clients">{t("Clients")} ({clients.length})</TabsTrigger>
            <TabsTrigger value="radios">{t("Radios")} ({radios.length})</TabsTrigger>
          </TabsList>
          <Input type="search" className="max-w-xs" aria-label={t("Search")} placeholder={t("Search...")}
            value={query} onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
        </div>
        {(["clients", "radios"] as const).map(tab => {
          const showClients = tab === "clients";
          const count = showClients ? clients.length : radios.length;
          const headers = showClients
            ? [t("Client"), t("IP addresses"), t("Network"), t("SSID"), t("VLAN"),
               t("Access point"), t("Band"), t("Channel"), t("Last seen")]
            : [t("Access point"), t("MAC address"), t("Network"),
               t("Channel") + " · " + t("2.4 GHz"), t("Channel") + " · " + t("5 GHz")];
          return (
            <TabsContent key={tab} value={tab}>
              {count === 0 ? <p className="text-sm text-[var(--text-secondary)]">{t("No results")}</p> : (
                <div className="max-h-80 overflow-auto" role="region" tabIndex={0}
                  aria-label={showClients ? t("Clients") : t("Radios")}>
                  <table className="w-full whitespace-nowrap text-start text-xs" aria-label={showClients ? t("Clients") : t("Radios")}>
                    <thead className="sticky top-0 bg-[var(--color-bg)]">
                      <tr>{headers.map(header => <th key={header} scope="col" className="p-2 text-start">{header}</th>)}</tr>
                    </thead>
                    <tbody className="[&_td]:p-2">
                      {showClients ? clients.slice(0, limit).map((client, index) => (
                        <tr key={index} className="border-t border-[var(--color-line)]">
                          <td>{client.hostname && <div>{client.hostname}</div>}<span className="font-mono">{client.mac}</span></td>
                          <td className="font-mono">
                            {client.ipAddress && <div>{client.ipAddress}</div>}
                            {client.ipv6 || (!client.ipAddress && "—")}
                          </td>
                          <td>{client.network}</td>
                          <td>{client.ssid}</td>
                          <td>{client.vlanNumber ?? "—"}</td>
                          <td>
                            <div>{apName(client.network, client.apMac)}</div>
                            <span className="font-mono">{client.apMac}</span>
                          </td>
                          <td>{client.band ? t(client.band) : "—"}</td>
                          <td>{client.channel ?? "—"}</td>
                          <td>{timestamp(client.lastSeen)}</td>
                        </tr>
                      )) : radios.slice(0, limit).map((radio, index) => (
                        <tr key={index} className="border-t border-[var(--color-line)]">
                          <td>{radio.name}</td>
                          <td className="font-mono">{radio.apMac}</td>
                          <td>{radio.network}</td>
                          <td>{radio.channel ?? "—"}</td>
                          <td>{radio.channel5g ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {count > limit && (
                <Button className="mt-2" variant="outline" size="sm" onClick={() => setLimit(limit + pageSize)}>
                  {t("Load more")}
                </Button>
              )}
            </TabsContent>
          );
        })}
      </Tabs>
    </CardBody>
  );
}
