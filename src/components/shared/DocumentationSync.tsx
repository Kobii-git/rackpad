import { useEffect, useRef, useState } from "react";
import { GitBranch } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useI18n } from "@/i18n";
import { api } from "@/lib/api";
import { loadAll } from "@/lib/store";
import type { DocumentationPage, DocumentationSource, DocumentationSyncPreview } from "@/lib/types";

type Props = {
  labId: string;
  canEdit: boolean;
  pages: DocumentationPage[];
  dirty: boolean;
};

const labels = {
  create: "Create", update: "Update", move: "Move page", adopt: "Link",
  conflict: "Conflict", missing: "Missing", unchanged: "Unchanged",
} as const;
type Action = keyof typeof labels;

function parseMapping(text: string): Record<string, string> {
  const parsed: unknown = JSON.parse(text.trim() || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.values(parsed).some(id => typeof id !== "string")) throw Error();
  return parsed as Record<string, string>;
}

export function DocumentationSync({ labId, canEdit, pages, dirty }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [sources, setSources] = useState<DocumentationSource[]>([]);
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("main");
  const [root, setRoot] = useState("");
  const [token, setToken] = useState("");
  const [mapping, setMapping] = useState("");
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [preview, setPreview] = useState<DocumentationSyncPreview>();
  const [filter, setFilter] = useState<Action | "">("");
  const [mapped, setMapped] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [changed, setChanged] = useState<number>();

  useEffect(() => {
    let live = true;
    void api.getDocumentationSources(labId)
      .then(items => { if (live) { setSources(items); setLoadError(""); } })
      .catch(err => { if (live) setLoadError(err.message); });
    return () => { live = false; };
  }, [labId, changed]);

  function choose(source?: DocumentationSource) {
    setRepository(source?.repository ?? "");
    setBranch(source?.branch ?? "main");
    setRoot(source?.root ?? "");
    setToken("");
    setPreview(undefined);
    setMapping("");
    setError("");
    setChanged(undefined);
  }

  async function dryRun() {
    setBusy("preview");
    setError("");
    setPreview(undefined);
    setChanged(undefined);
    setFilter("");
    try {
      const result = await api.previewDocumentationSource({
        labId, repository: repository.trim(), branch: branch.trim(), root: root.trim(),
        token: token.trim() || undefined, mapping: parseMapping(mapping),
      });
      setMapped(mapping);
      setPreview(result);
    } catch (err) {
      setError(err instanceof SyntaxError || !(err instanceof Error && err.message) ? t("Error") + " · JSON" : err.message);
    } finally {
      setToken("");
      setBusy(null);
    }
  }

  async function apply() {
    if (!preview || mapping !== mapped) return;
    setBusy("apply");
    setError("");
    try {
      const result = await api.applyDocumentationSource(labId, preview.previewId);
      setChanged(result.changed);
      await loadAll(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Error"));
    } finally {
      setPreview(undefined);
      setMapping("");
      setBusy(null);
    }
  }

  function mapPage(path: string, id: string) {
    try {
      const updates = parseMapping(mapping);
      if (id) updates[path] = id;
      else delete updates[path];
      setMapping(JSON.stringify(updates, null, 2));
      setError("");
    } catch {
      setError(t("Error") + " · JSON");
    }
  }

  const entries = preview?.entries ?? [];
  const byId = new Map(pages.map(page => [page.id, page]));
  return (
    <>
      <Button className="mt-2 w-full" size="sm" variant="outline" disabled={canEdit && dirty} title={dirty ? t("Save") : undefined} onClick={() => {
        choose(sources[0]);
        dialog.current?.showModal();
      }}>
        <GitBranch /> {t("Git sync")}
      </Button>
      <dialog
        ref={dialog}
        aria-label={t("Git sync")}
        className="m-auto max-h-[90vh] w-[46rem] max-w-[95vw] space-y-4 overflow-y-auto rounded-lg border border-[var(--color-line)] bg-[var(--color-surface)] p-5 text-sm text-[var(--color-fg)] backdrop:bg-black/60"
        onCancel={event => { if (busy) event.preventDefault(); }}
        onClose={() => { setToken(""); setPreview(undefined); }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">{t("Git sync")}</h2>
          <Button disabled={Boolean(busy)} size="sm" variant="outline" onClick={() => dialog.current?.close()}>{t("Close")}</Button>
        </div>
        {loadError && <p role="alert">{loadError}</p>}
        {sources.length ? (
          <div className="space-y-1">
            <div className="rk-kicker">{t("Source")} · {t("Status")}</div>
            {sources.map(source => (
              <button key={source.id} disabled={!canEdit || Boolean(busy)} onClick={() => choose(source)}
                className="flex w-full flex-wrap justify-between gap-2 rounded border border-[var(--color-line)] p-2 text-left text-xs enabled:hover:bg-[var(--surface-hover)]">
                <span className="break-all">{source.repository} · {source.branch} / {source.root}</span>
                <span>{source.treeSha.slice(0, 8)} · {new Date(source.syncedAt).toLocaleString()}</span>
              </button>
            ))}
          </div>
        ) : !canEdit && <p>{t("No results")}</p>}
        {canEdit && (
          <fieldset disabled={Boolean(busy)} className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-3" onChange={() => { setPreview(undefined); setChanged(undefined); }}>
              <label>{t("GitHub repository")}<Input placeholder={t("owner/repository")} value={repository} onChange={e => setRepository(e.target.value)} /></label>
              <label>{t("Branch")}<Input value={branch} onChange={e => setBranch(e.target.value)} /></label>
              <label>{t("Path")}<Input placeholder={t("Optional")} value={root} onChange={e => setRoot(e.target.value)} /></label>
            </div>
            <label className="block text-xs text-[var(--color-fg-subtle)]">
              {t("Optional read-only token. Used once and never saved.")}
              <Input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} />
            </label>
            <label className="block text-xs text-[var(--color-fg-subtle)]">
              {t("Map paths to page IDs (JSON). Git replaces mapped pages. Conflicts and missing files are kept unchanged.")}
              <textarea className="rk-control mt-1 block min-h-14 w-full font-mono text-xs" value={mapping}
                placeholder="{}" onChange={event => setMapping(event.target.value)} />
            </label>
            <p className="text-xs">{t("Images and PDFs (up to 6 MiB each) increase SQLite and backup size. Git imports Markdown only.")}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={!repository.trim() || !branch.trim()} onClick={() => void dryRun()}>
                {busy === "preview" ? t("Previewing...") : t("Preview sync")}
              </Button>
              {preview && (
                <Button size="sm" disabled={mapped !== mapping} onClick={() => void apply()}>
                  {busy === "apply" ? t("Applying...") : t("Apply preview")}
                </Button>
              )}
            </div>
          </fieldset>
        )}
        {error && <div role="alert" className="text-[var(--color-err)]">{error}</div>}
        {changed !== undefined && <p role="status">{t("Success")} · {changed} {t("pages")}</p>}
        {canEdit && preview && (
          <section className="space-y-2">
            <h3 className="font-medium">{t("Preview")} · {preview.source.treeSha.slice(0, 8)}</h3>
            <div className="flex flex-wrap gap-1">
              <Button size="sm" variant={filter ? "outline" : "secondary"} onClick={() => setFilter("")}>{t("All")} · {entries.length}</Button>
              {(Object.keys(labels) as Action[]).map(action => {
                const count = entries.filter(entry => entry.action === action).length;
                return count ? (
                  <Button key={action} size="sm" variant={filter === action ? "secondary" : "outline"} onClick={() => setFilter(action)}>
                    {t(labels[action])} · {count}
                  </Button>
                ) : null;
              })}
            </div>
            <div className="max-h-72 overflow-y-auto">
              {entries.filter(entry => !filter || entry.action === filter).map(entry => {
                const original = entry.pageId && byId.get(entry.pageId);
                const next = entry.proposed;
                return (
                  <details key={entry.path} className="space-y-2 border-t border-[var(--color-line)] py-2 text-xs">
                    <summary className="cursor-pointer break-all">
                      <strong>{t(labels[entry.action])}</strong> · {entry.previousPath && entry.previousPath + " → "}{entry.path} · {entry.title}
                    </summary>
                    {entry.pageId && <p>{t("ID")} · {entry.pageId}</p>}
                    {next && (
                      <div className="grid gap-2 sm:grid-cols-2">
                        {original && <div><strong>{original.title}</strong><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{original.content}</pre></div>}
                        <div>
                          <strong>{entry.title}</strong>
                          <p>{[next.folder, next.pageType, next.tags?.join(", "), next.derived && t("Derived page")].filter(Boolean).join(" · ")}</p>
                          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{next.content}</pre>
                        </div>
                      </div>
                    )}
                    {["create", "adopt", "move", "conflict"].includes(entry.action) && (
                      <label className="block">{t("Link")}
                        <Input list="doc-git-targets" placeholder={t("ID")} disabled={Boolean(busy)}
                          onChange={event => mapPage(entry.path, event.target.value)} />
                      </label>
                    )}
                  </details>
                );
              })}
              <datalist id="doc-git-targets">
                {pages.filter(p => !p.sourceId || preview.source.id === p.sourceId).map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
              </datalist>
            </div>
          </section>
        )}
      </dialog>
    </>
  );
}
