import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { TopBar } from "@/components/layout/TopBar";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader, CardHeading } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { useI18n } from "@/i18n";
import { api, type IpamDifference, type IpamObservation, type IpamReviewData, type IPv6Address, type IPv6Prefix } from "@/lib/api";
import type { Device, Subnet, Vlan } from "@/lib/types";
import { scopeLabels } from "./ipv6";

type Props = {
  labId: string; deviceId: string | null; canEdit: boolean; devices: Device[]; subnets: Subnet[]; vlans: Vlan[];
};
const labels = { matched: "Match", unplanned: "Unplanned", missing: "Missing", stale: "Stale", conflict: "Conflict" } as const;
const tones = { matched: "ok", unplanned: "info", missing: "warn", stale: "neutral", conflict: "err" } as const;
const sampleAddress = "2001:db8::10";
const samplePrefix = "2001:db8::/64";
const select = "rk-control block h-8 w-full min-w-0 px-2 text-sm";
const detail = "text-[var(--text-secondary)] text-xs";
const timestamp = (iso: string) => new Date(iso).toLocaleString();

function Observation({ item }: { item: IpamObservation }) {
  const { t } = useI18n();
  const record = item.record;
  return record.kind === "dns.record" ? (
    <>
      <div className="font-mono">{record.value.name}</div>
      <div><Badge>{record.value.type}</Badge> <span className="font-mono">{record.value.value}</span></div>
    </>
  ) : (
    <>
      <div>{record.kind === "dhcp.lease" ? t("DHCP lease") : t("DHCP reservation")} · {record.value.state ?? t("Active")}</div>
      <div className="font-mono">{record.value.ipAddress} · {record.value.macAddress}</div>
      {record.value.hostname && <div>{record.value.hostname}</div>}
      {record.value.vlanNumber && <div>{t("VLAN")} {record.value.vlanNumber}</div>}
      {record.value.ssid && <div>{t("SSID")} {record.value.ssid}</div>}
      {record.value.expiresAt && <div className={detail}>{t("Expires")} {timestamp(record.value.expiresAt)}</div>}
    </>
  );
}

function Provenance({ item }: { item: IpamObservation }) {
  const { t } = useI18n();
  return <>
    <div className="font-mono">{item.source}</div>
    <div className={detail}>{t("First seen")} {timestamp(item.firstSeen)}</div>
    <div className={detail}>{t("Last seen")} {timestamp(item.lastSeen)}</div>
    {item.retiredAt && <div>{t("Removed")} {timestamp(item.retiredAt)}</div>}
  </>;
}

function EvidenceTable({ data, canEdit, change }: {
  data: IpamReviewData; canEdit: boolean;
  change: (key: string, reason: string | null) => void;
}) {
  const { t } = useI18n();
  const [filter,setFilter] = useState("");
  const [query,setQuery] = useState("");
  const [limit,setLimit] = useState(75);
  const [mark,setMark] = useState("");
  const history = filter === "history";
  const current = useMemo(() => {
    const text = query.trim().toLowerCase();
    const matches = (row: IpamDifference | IpamObservation) => !text || JSON.stringify(row).toLowerCase().includes(text);
    return history ? data.history.filter(matches) : data.rows.filter(row => {
      if (filter && (filter === "expected" ? !row.expected : row.status !== filter || row.expected)) return false;
      return matches(row);
    });
  },[data,query,filter,history]);

  return <Card>
    <CardHeader className="flex flex-wrap items-center gap-3">
      <CardHeading>{t("Reconciliation")} · {current.length}</CardHeading>
      <div className="flex flex-wrap gap-2">
        <Input type="search" aria-label={t("Search")} placeholder={t("Search...")} className="max-w-56"
          value={query} onChange={event => { setQuery(event.target.value); setLimit(75); }} />
        <select aria-label={t("Status")} className={select + " max-w-52"} value={filter}
          onChange={event => { setFilter(event.target.value); setLimit(75); }}>
          <option value="">{t("All")}</option>
          {Object.entries(labels).map(([key,label]) => <option key={key} value={key}>{t(label)}</option>)}
          <option value="expected">{t("Expected")}</option>
          <option value="history">{t("History")} · {data.history.length}</option>
        </select>
      </div>
    </CardHeader>
    <CardBody className="space-y-3">
      <div className={detail}>{t("Retention (days)")} {data.retentionDays} · {t("Stale after 24 hours or lease expiry.")}</div>
      {!current.length ? <div className="py-6 text-center">{t("No results")}</div> :
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={t("Reconciliation")}>
          <table className="w-full min-w-[720px] table-fixed text-left text-xs">
            <thead className={detail}><tr>
              {!history && <th className="w-[24%] py-2">{t("IP assignments")}</th>}
              <th>{t("DHCP")} · {t("DNS records")}</th><th>{t("Source")}</th>
              {!history && <th className="w-[20%]">{t("Status")}</th>}
            </tr></thead>
            <tbody>
              {current.slice(0,limit).map((entry,index) => {
                if (!("issueKey" in entry)) return <tr key={index} className="border-t border-[var(--border-default)] align-top [overflow-wrap:anywhere]">
                  <td className="space-y-1 py-3 pr-2"><Observation item={entry} /></td>
                  <td className="space-y-1 py-3"><Provenance item={entry} /></td>
                </tr>;
                const { issueKey,plan,observation,ipAddress,status,expected } = entry;
                return <tr key={issueKey} className="border-t border-[var(--border-default)] align-top [overflow-wrap:anywhere]">
                  <td className="space-y-1 py-3 pr-2">
                    <div className="font-mono">{ipAddress ?? "—"}</div>
                    {plan?.deviceId ? <Link className="underline" to={`/devices/${encodeURIComponent(plan.deviceId)}`}>
                      {plan.hostname ?? t("Device")}
                    </Link> : <span>{plan?.hostname}</span>}
                    {plan?.macAddress && <div className="font-mono">{plan.macAddress}</div>}
                    {plan?.allocationMode === "dhcp-reservation" && <div>{t("DHCP reservation")}</div>}
                  </td>
                  <td className="space-y-1 py-3 pr-2">{observation ? <Observation item={observation} /> :
                    entry.kind === "dns.record" ? t("DNS records") : entry.kind === "dhcp.reservation" ? t("DHCP reservation") : "—"}</td>
                  <td className="space-y-1 py-3 pr-2">{observation ? <Provenance item={observation} /> : "—"}</td>
                  <td className="space-y-2 py-3">
                    <Badge tone={expected ? "neutral" : tones[status]}>{t(labels[status])}</Badge>
                    {status === "missing" && observation && entry.kind !== observation.record.kind &&
                      <div>{entry.kind === "dhcp.lease" ? t("DHCP lease") : t("DHCP reservation")}</div>}
                    {expected && <div>{t("Expected")} · {expected}</div>}
                    {canEdit && status !== "matched" && (mark === issueKey ?
                      <form className="space-y-2" onSubmit={event => {
                        event.preventDefault();
                        const reason = String(new FormData(event.currentTarget).get("reason")).trim();
                        if (reason) { change(issueKey,reason); setMark(""); }
                      }}>
                        <Input name="reason" aria-label={t("Notes")} placeholder={t("Notes")} maxLength={200} required />
                        <Button size="sm">{t("Save")}</Button>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setMark("")}>{t("Cancel")}</Button>
                      </form> :
                      <Button variant="link" size="sm" className="block h-auto px-0 text-left whitespace-normal"
                        onClick={() => expected ? change(issueKey,null) : setMark(issueKey)}>
                        {expected ? t("Remove exception") : t("Mark expected")}
                      </Button>)}
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>}
      {limit < current.length && <Button size="sm" variant="outline" onClick={() => setLimit(limit + 75)}>{t("Load more")}</Button>}
      {filter === "expected" && data.inactiveExceptions.length > 0 && <details>
        <summary className="cursor-pointer text-xs">{t("Expected")} · {t("History")} · {data.inactiveExceptions.length}</summary>
        {data.inactiveExceptions.map(item => <div className="flex flex-wrap items-center gap-2 text-xs" key={item.issueKey}>
          <span>{timestamp(item.createdAt)} · {item.reason}</span>
          {canEdit && <Button variant="link" size="sm" onClick={() => change(item.issueKey,null)}>{t("Remove exception")}</Button>}
        </div>)}
      </details>}
    </CardBody>
  </Card>;
}

export function IpamReview({ labId, deviceId, devices, subnets, vlans, canEdit }: Props) {
  const { t } = useI18n();
  const [data,setData] = useState<IpamReviewData>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [result,setResult] = useState<Awaited<ReturnType<typeof api.importIpam>>>();
  const [prefix,setPrefix] = useState<IPv6Prefix | null>();
  const [address,setAddress] = useState<IPv6Address | null | undefined>(deviceId && canEdit ? null : undefined);
  const [batch,setBatch] = useState("");
  const hosts = useMemo(() => new Map(devices.map(row => [row.id,row.hostname])),[devices]);
  const names = useMemo(() => new Map(data?.prefixes.map(row => [row.id,row.name])),[data]);
  const importLabel = [t("DHCP"),t("DNS records"),"JSON"].join(" · ");
  const example = useMemo(() => JSON.stringify({
    source: "zone.example", observedAt: new Date().toISOString(),
    records: [
      { kind: "dns.record", value: { type: "AAAA", name: "host.example", value: sampleAddress } },
      { kind: "dhcp.lease", subjectId: subnets[0]?.id ?? "subnet_id",
        value: { ipAddress: "192.0.2.10", macAddress: "02:00:00:00:00:10", hostname: "host.example", state: "bound" } },
    ],
  }, null, 2),[subnets]);

  useEffect(() => {
    const controller = new AbortController();
    api.ipamReview(labId,controller.signal).then(setData).catch((err: Error) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  },[labId]);

  async function update(operation?: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      await operation?.();
      setData(await api.ipamReview(labId));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Error"));
    } finally {
      setBusy(false);
    }
  }
  function remove(kind: "addresses" | "prefixes", id: string, title: string) {
    if (window.confirm(t("Delete {title}?",{ title }))) void update(async () => {
      await api.removeIpv6(kind,labId,id);
      if (kind === "addresses" && address?.id === id) setAddress(undefined);
      if (kind === "prefixes" && prefix?.id === id) setPrefix(undefined);
    });
  }
  return <>
    <TopBar title={t("IPv6 · DHCP · DNS review")} subtitle={t("IPAM")} actions={<>
      <Button variant="outline" size="sm" asChild><Link to="/networks"><ArrowLeft />{t("Networks")}</Link></Button>
      <Button variant="outline" size="sm" disabled={busy} aria-label={t("Refresh")} onClick={() => void update()}><RefreshCw /></Button>
    </>} />
    <div className="flex-1 space-y-4 overflow-y-auto p-4 text-sm xl:p-6">
      {error && <div className="sticky top-0 z-10 rounded border bg-[var(--surface-1)] p-3 text-[var(--danger)]" role="alert">{error}</div>}
      {!data && !error && <p role="status">{t("Loading...")}</p>}
      {data && <>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[2fr_3fr]">
          <Card className="min-w-0">
            <CardHeader>
              <CardHeading>{t("IPv6 prefixes")} · {data.prefixes.length}</CardHeading>
              {canEdit && <Button size="sm" variant="outline" onClick={() => setPrefix(null)}>{t("New subnet")}</Button>}
            </CardHeader>
            <CardBody className="space-y-3">
              {prefix !== undefined && canEdit && <form key={prefix?.id ?? "new"} className="grid gap-2 sm:grid-cols-2"
                onSubmit={event => {
                  event.preventDefault();
                  const values = new FormData(event.currentTarget);
                  void update(async () => {
                    await api.savePrefix({ labId,id:prefix?.id,name:String(values.get("name")),cidr:String(values.get("cidr")),
                      vlanId:String(values.get("vlan")) || null });
                    setPrefix(undefined);
                  });
                }}>
                <label>{t("Subnet name")}<Input name="name" defaultValue={prefix?.name} required maxLength={200} /></label>
                <label>{t("CIDR")}<Input name="cidr" placeholder={samplePrefix} defaultValue={prefix?.cidr} required /></label>
                <label>{t("VLAN")}<select className={select} name="vlan" defaultValue={prefix?.vlanId ?? ""}>
                  <option value="">{t("None")}</option>
                  {vlans.map(row => <option key={row.id} value={row.id}>{row.vlanId} · {row.name}</option>)}
                </select></label>
                <div className="flex flex-wrap items-end gap-1">
                  <Button size="sm" disabled={busy}>{t("Save")}</Button>
                  <Button size="sm" type="button" variant="ghost" onClick={() => setPrefix(undefined)}>{t("Cancel")}</Button>
                </div>
              </form>}
              {!data.prefixes.length && <p className={detail}>{t("No results")}</p>}
              <div className="max-h-72 divide-y divide-[var(--border-default)] overflow-auto"
                tabIndex={0} role="region" aria-label={t("IPv6 prefixes")}>
                {data.prefixes.map(item => {
                  const vlan = vlans.find(row => row.id === item.vlanId);
                  return <div className="flex flex-wrap items-center justify-between gap-2 py-2" key={item.id}>
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <div>{item.name} {vlan && <Badge>{vlan.vlanId} · {vlan.name}</Badge>}</div>
                      <div className="font-mono text-xs">{item.cidr}</div>
                    </div>
                    {canEdit && <div>
                      <Button size="sm" variant="ghost" onClick={() => setPrefix(item)}>{t("Edit")}</Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => remove("prefixes",item.id,item.cidr)}>{t("Delete")}</Button>
                    </div>}
                  </div>;
                })}
              </div>
            </CardBody>
          </Card>
          <Card className="min-w-0">
            <CardHeader>
              <CardHeading>{t("IPv6 addresses")} · {data.addresses.length}</CardHeading>
              {canEdit && <Button size="sm" variant="outline" disabled={!data.prefixes.length || !devices.length}
                onClick={() => setAddress(null)}>{t("Assign IP")}</Button>}
            </CardHeader>
            <CardBody className="space-y-3">
              {address !== undefined && canEdit && data.prefixes.length > 0 && <form key={address?.id ?? "new"}
                className="grid gap-2 sm:grid-cols-2" onSubmit={event => {
                  event.preventDefault();
                  const values = new FormData(event.currentTarget);
                  void update(async () => {
                    await api.saveIpv6Address({ labId,id:address?.id,prefixId:String(values.get("prefix")),
                      deviceId:String(values.get("device")),ipAddress:String(values.get("ip")),
                      hostname:String(values.get("hostname")).trim() || null });
                    setAddress(undefined);
                  });
                }}>
                <label>{t("Subnet")}<select className={select} name="prefix" required defaultValue={address?.prefixId}>
                  {data.prefixes.map(row => <option key={row.id} value={row.id}>{row.name} · {row.cidr}</option>)}
                </select></label>
                <label>{t("Device")}<select className={select} name="device" required defaultValue={address?.deviceId ?? deviceId ?? ""}>
                  <option value="">{t("Select a device")}</option>
                  {devices.map(row => <option key={row.id} value={row.id}>{row.hostname}</option>)}
                </select></label>
                <label>{t("IP address")}<Input name="ip" placeholder={sampleAddress} defaultValue={address?.ipAddress} required /></label>
                <label>{t("Hostname")}<Input name="hostname" defaultValue={address?.hostname ?? ""} placeholder={t("Optional")} /></label>
                <div className="flex items-center gap-1">
                  <Button size="sm" disabled={busy}>{t("Save")}</Button>
                  <Button size="sm" type="button" variant="ghost" onClick={() => setAddress(undefined)}>{t("Cancel")}</Button>
                </div>
              </form>}
              {!data.addresses.length && <p className={detail}>{t("No results")}</p>}
              <div className="max-h-72 divide-y divide-[var(--border-default)] overflow-auto"
                tabIndex={0} role="region" aria-label={t("IPv6 addresses")}>
                {data.addresses.map(item => <div className="flex flex-wrap items-center justify-between gap-2 py-2" key={item.id}>
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <Link className="underline" to={`/devices/${encodeURIComponent(item.deviceId)}`}>{hosts.get(item.deviceId)}</Link>
                    <span> · {names.get(item.prefixId)} </span><Badge>{t(scopeLabels[item.scope])}</Badge>
                    <div className="font-mono text-xs">{item.ipAddress} {item.hostname}</div>
                  </div>
                  {canEdit && <div>
                    <Button size="sm" variant="ghost" onClick={() => setAddress(item)}>{t("Edit")}</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => remove("addresses",item.id,item.ipAddress)}>{t("Delete")}</Button>
                  </div>}
                </div>)}
              </div>
            </CardBody>
          </Card>
        </div>

        {canEdit && <Card>
          <CardBody>
            <details>
              <summary className="cursor-pointer font-medium">{t("Import")} {importLabel}</summary>
              <p className={detail + " my-2"}>{t("Read-only import. Only declare complete snapshots when all records are present.")}</p>
              <div className="grid gap-3 lg:grid-cols-2">
                <div className="space-y-2">
                  <textarea className="rk-control w-full p-2 font-mono text-xs" aria-label={importLabel} rows={10}
                    value={batch} onChange={event => setBatch(event.target.value)} spellCheck={false} />
                  <Button size="sm" disabled={busy || !batch.trim()} onClick={() => void update(async () => {
                    let parsed: unknown;
                    try { parsed = JSON.parse(batch); } catch { throw new Error(t("Invalid JSON")); }
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("Invalid JSON"));
                    setResult(await api.importIpam(labId,parsed as Record<string,unknown>));
                  })}>{t("Import")}</Button>
                  {result && <p role="status">{t("Imported")} {result.inserted} · {t("Unchanged")} {result.unchanged} · {t("Removed")} {result.retired}</p>}
                </div>
                <div className="space-y-2 overflow-hidden">
                  <pre tabIndex={0} className="max-h-48 overflow-auto rounded bg-[var(--surface-2)] p-3 text-xs">{example}</pre>
                  <details>
                    <summary className="cursor-pointer text-xs">{t("Subnet")} · <code>subjectId</code></summary>
                    {[...subnets,...data.prefixes].map(row => <p key={row.id} className={detail}>{row.name} · {row.cidr} · <code>{row.id}</code></p>)}
                  </details>
                </div>
              </div>
            </details>
          </CardBody>
        </Card>}

        <EvidenceTable data={data} canEdit={canEdit && !busy}
          change={(key,reason) => void update(() => api.expectIpam(labId,key,reason))} />
      </>}
    </div>
  </>;
}
