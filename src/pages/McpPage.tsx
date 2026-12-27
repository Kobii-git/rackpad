import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { KeyRound } from "lucide-react";
import { TopBar } from "@/components/layout/TopBar";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { api, type McpDeviceField, type McpDeviceUpdate, type McpProposalRecord, type McpTokenRecord } from "@/lib/api";
import { loadAll, useStore } from "@/lib/store";
import { useI18n } from "@/i18n";
import type { TranslationKey } from "@/i18n/translations";

const deviceFieldLabels: Record<McpDeviceField, TranslationKey> = {
  macAddress: "MAC address",
  managementIp: "Management IP",
  serial: "Serial",
  cpuCores: "CPU cores",
  memoryGb: "Memory (GB)",
  storageGb: "Storage (GB)",
  specs: "Specs",
};

function ProposalWarning({ warning }: { warning: string }) {
  const { t } = useI18n();
  const duplicate = /^Duplicate MAC address ([0-9a-f:]{17}) on (\d+) devices in this lab\.$/i.exec(warning);
  if (duplicate) {
    return <p role="alert">{t("Duplicate MAC addresses")} · <code>{duplicate[1]}</code> · {t("Devices")} {duplicate[2]}</p>;
  }
  if (warning === "Management IP changes leave IPAM allocations unchanged. Review these addresses in IPAM.") {
    return <p role="alert">{t("Management IP changes leave IPAM allocations unchanged. Review these addresses in IPAM.")}</p>;
  }
  return <p role="alert">{warning}</p>;
}

function DeviceUpdateReview({ updates }: { updates: McpDeviceUpdate[] }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3" data-testid="mcp-review-device-updates">
      {updates.map((device) => (
        <div key={device.id} className="overflow-x-auto rounded-md bg-[var(--surface-2)] p-3">
          <h3 id={`mcp-review-device-${encodeURIComponent(device.id)}`}
            className="mb-2 flex flex-wrap items-baseline gap-x-2 break-all text-sm">
            <Link to={`/devices/${encodeURIComponent(device.id)}`} className="font-semibold underline">{device.hostname}</Link>
            <code className="text-xs text-[var(--text-secondary)]">{device.id}</code>
          </h3>
          <table className="w-full table-fixed text-left text-sm"
            aria-labelledby={`mcp-review-device-${encodeURIComponent(device.id)}`}>
            <thead>
              <tr className="text-[var(--text-secondary)]">
                <th scope="col" className="w-1/4 pb-1 pr-2">{t("Name")}</th>
                <th scope="col" className="pb-1 pr-2">{t("From")}</th>
                <th scope="col" className="pb-1">{t("To")}</th>
              </tr>
            </thead>
            <tbody>
              {device.changes.map(({ field, before, after }) => (
                <tr key={field} className="border-t border-[var(--border-subtle)] align-top">
                  <th scope="row" className="break-words py-1 pr-2 font-medium">{t(deviceFieldLabels[field])}</th>
                  <td className="whitespace-pre-wrap break-words py-1 pr-2">{before ?? t("None")}</td>
                  <td className="whitespace-pre-wrap break-words py-1">{after ?? t("None")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

export default function McpPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { id: reviewId } = useParams<{ id: string }>();
  const labs = useStore((state) => state.labs);
  const user = useStore((state) => state.currentUser);
  const [tokens, setTokens] = useState<McpTokenRecord[]>([]);
  const [proposals, setProposals] = useState<McpProposalRecord[]>([]);
  const [loadedReview, setReview] = useState<McpProposalRecord | null>(null);
  const review = loadedReview?.id === reviewId ? loadedReview : null;
  const [name, setName] = useState("");
  const [capability, setCapability] = useState<"read" | "write">("read");
  const [labIds, setLabIds] = useState<string[]>([]);
  const [expiresInDays, setExpiresInDays] = useState(30);
  const [issuedToken, setIssuedToken] = useState<{ id: string; token: string } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const tokenGeneration = useRef(0);
  const refreshTokens = useCallback(async () => {
    const generation = ++tokenGeneration.current;
    const next = await api.listMcpTokens();
    if (generation === tokenGeneration.current) setTokens(next);
  }, []);
  const refresh = useCallback(async () => {
    await Promise.all([refreshTokens(), api.listMcpProposals().then(setProposals)]);
  }, [refreshTokens]);

  useEffect(() => {
    void refresh().catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)));
  }, [refresh]);

  useEffect(() => {
    if (!reviewId) { setReview(null); return; }
    let current = true;
    void api.getMcpProposal(reviewId).then((proposal) => {
      if (current) setReview(proposal);
    }).catch((caught: unknown) => {
      if (!current) return;
      setReview(null);
      setError(caught instanceof Error ? caught.message : String(caught));
    });
    return () => { current = false; };
  }, [reviewId]);

  const allowedLabs = labs.filter((lab) => capability === "read" || user?.role === "admin" ||
    user?.labAccess?.some((entry) => entry.labId === lab.id && entry.role === "editor"));

  async function createToken() {
    setBusy(true);
    setError("");
    try {
      const { token: credential, ...record } = await api.createMcpToken({ name, capability, labIds, expiresInDays });
      tokenGeneration.current++;
      setIssuedToken({ id: record.id, token: credential });
      setShowHistory(false);
      setTokens(current => [{ ...record, revokedAt: null }, ...current.filter(item => item.id !== record.id)]);
      setName("");
      await refreshTokens();
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setBusy(false); }
  }

  async function revokeToken(id: string) {
    setBusy(true);
    setError("");
    try {
      await api.revokeMcpToken(id);
      tokenGeneration.current++;
      setTokens(current => current.map(token => token.id === id ? { ...token, revokedAt: new Date().toISOString() } : token));
      setIssuedToken(current => current?.id === id ? null : current);
      await refreshTokens();
    }
    catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setBusy(false); }
  }

  async function apply() {
    if (!review) return;
    setBusy(true);
    setError("");
    try {
      await api.applyMcpProposal(review.id);
      setReview(null);
      navigate("/mcp");
      await loadAll(true);
      await refresh();
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setBusy(false); }
  }

  const inactive = (token: McpTokenRecord) => Boolean(token.revokedAt) || Date.parse(token.expiresAt) <= Date.now();
  const visibleTokens = tokens.filter(token => showHistory ? inactive(token) : !inactive(token));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TopBar title={t("MCP")} subtitle={t("Lab access")} />
      <main className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 xl:p-6">
        {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
        {reviewId && (
          <section className="rk-panel space-y-3 rounded-[var(--radius-md)] p-4" data-testid="mcp-review">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold">{t("MCP")} · {t("Review")}</h2>
              <Link to="/mcp" className="text-sm underline">{t("Close")}</Link>
            </div>
            {review && <>
              <div className="text-xs text-[var(--text-secondary)]">
                {t("Lab")}: {labs.find((lab) => lab.id === review.labId)?.name ?? review.labId} · {review.expiresAt}
              </div>
              {review.summary.deviceUpdates ? <DeviceUpdateReview updates={review.summary.deviceUpdates} /> : (
                <>
                  <div className="grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
                    <span>{t("Racks")}: {review.summary.racks.length}</span>
                    <span>{t("Devices")}: {review.summary.devices.length}</span>
                    <span>{t("Ports")}: {review.summary.ports.length}</span>
                    <span>{t("Connections")}: {review.summary.connections.length}</span>
                  </div>
                  <pre tabIndex={0} aria-label={t("Review")}
                    className="max-h-80 overflow-auto rounded bg-[var(--surface-2)] p-3 text-xs"
                    data-testid="mcp-review-batch">
                    {JSON.stringify(review.batch, null, 2)}
                  </pre>
                </>
              )}
              {review.summary.warnings.map((warning) => <ProposalWarning key={warning} warning={warning} />)}
              {!!review.summary.existingIpamAddresses?.length && (
                <p>{t("IPs allocated")} · {review.summary.existingIpamAddresses.join(", ")}</p>
              )}
              <Button onClick={() => void apply()} disabled={busy || user?.role === "viewer"} data-testid="mcp-apply">
                {busy ? t("Applying...") : t("Apply")}
              </Button>
            </>}
          </section>
        )}
        <section className="rk-panel space-y-3 rounded-[var(--radius-md)] p-4">
          <h2 className="flex items-center gap-2 font-semibold"><KeyRound className="size-4" /> {t("MCP")}</h2>
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_9rem_7rem_auto]">
            <label className="space-y-1 text-xs"><span>{t("Name")}</span>
              <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} />
            </label>
            <label className="space-y-1 text-xs"><span>{t("Lab permissions")}</span>
              <select className="rk-control h-10 w-full" value={capability} onChange={(event) => {
                setCapability(event.target.value as "read" | "write"); setLabIds([]);
              }}>
                <option value="read">{t("Viewer")}</option>
                <option value="write" disabled={user?.role === "viewer"}>{t("Editor")}</option>
              </select>
            </label>
            <label className="space-y-1 text-xs"><span>{t("Days")}</span>
              <Input type="number" min={1} max={30} value={expiresInDays}
                onChange={(event) => setExpiresInDays(Number(event.target.value))} />
            </label>
            <Button className="self-end" disabled={busy || !name.trim() || !labIds.length}
              onClick={() => void createToken()}>{t("Create")}</Button>
          </div>
          <p className="text-xs text-[var(--text-secondary)]">{t("Enter a name and select at least one lab.")}</p>
          <fieldset className="flex flex-wrap gap-3">
            <legend className="mb-2 text-xs">{t("Labs")}</legend>
            {allowedLabs.map((lab) => <label key={lab.id} className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={labIds.includes(lab.id)} onChange={(event) => setLabIds((current) =>
                event.target.checked ? [...current, lab.id] : current.filter((id) => id !== lab.id))} />{lab.name}
            </label>)}
          </fieldset>
          {issuedToken && <div className="rounded border border-[var(--accent-primary-border)] p-3" data-testid="mcp-issued-token">
            <p className="mb-2 text-xs">{t("MCP")} · {t("Copy")}</p>
            <code className="block break-all text-xs">{issuedToken.token}</code>
            <div className="mt-2 flex gap-2"><Button size="sm" onClick={() => void navigator.clipboard.writeText(issuedToken.token)}>{t("Copy")}</Button>
              <Button size="sm" variant="outline" onClick={() => setIssuedToken(null)}>{t("Close")}</Button></div>
          </div>}
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={showHistory}
            onChange={event => setShowHistory(event.target.checked)} />{t("History")}</label>
          <div className="space-y-2">{visibleTokens.map((token) => <div data-testid="mcp-token-row" key={token.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-sm">
            <span>{token.name} · {token.capability === "read" ? t("Viewer") : t("Editor")} · {token.expiresAt}{inactive(token) && <> · {token.revokedAt ? t("Revoked") : t("Expired")}</>}</span>
            {!inactive(token) && <Button size="sm" variant="outline" disabled={busy} onClick={() => void revokeToken(token.id)}>{t("Revoke")}</Button>}
          </div>)}</div>
        </section>
        <section className="rk-panel space-y-2 rounded-[var(--radius-md)] p-4">
          <h2 className="font-semibold">{t("MCP")} · {t("Review")}</h2>
          {proposals.length === 0 && <p className="text-xs text-[var(--text-tertiary)]">{t("No results")}</p>}
          {proposals.map((proposal) => <div key={proposal.id} className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-sm">
            <span>{labs.find((lab) => lab.id === proposal.labId)?.name ?? proposal.labId} · {proposal.expiresAt}</span>
            <Button size="sm" asChild><Link to={proposal.reviewLink}>{t("Review")}</Link></Button>
          </div>)}
        </section>
      </main>
    </div>
  );
}
