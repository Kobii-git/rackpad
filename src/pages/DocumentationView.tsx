import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  FileText,
  ImagePlus,
  Plus,
  Printer,
  Save,
  Search,
  Trash2,
} from "lucide-react";
import { TopBar } from "@/components/layout/TopBar";
import { EmptyState } from "@/components/shared/EmptyState";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/Button";
import {
  Card,
  CardBody,
  CardHeader,
  CardHeading,
  CardLabel,
  CardTitle,
} from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { MarkdownPreview } from "@/components/shared/MarkdownPreview";
import { DocumentationAttachments } from "@/components/shared/DocumentationAttachments";
import { Mono } from "@/components/shared/Mono";
import {
  canEditInventory,
  createDocumentationPageRecord,
  deleteDocumentationPageRecord,
  linkDocumentationDeviceRecord,
  unlinkDocumentationDeviceRecord,
  updateDocumentationPageRecord,
  useStore,
} from "@/lib/store";
import { api } from "@/lib/api";
import type { DocumentationDeviceLink } from "@/lib/types";
import {
  defaultImageLabel,
  imageSizeLimitLabel,
  readImageFileAsDataUrl,
} from "@/lib/image-data-url";
import { DocumentationTree, linksToPage } from "@/components/shared/DocumentationTree";
import { DocumentationSync } from "@/components/shared/DocumentationSync";

const DOC_PRINT_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export default function DocumentationView() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const currentUser = useStore((s) => s.currentUser);
  const lab = useStore((s) => s.lab);
  const pages = useStore((s) => s.documentationPages);
  const devices = useStore((s) => s.devices);
  const canEdit = canEditInventory(currentUser);
  const [pageLinks, setPageLinks] = useState<DocumentationDeviceLink[]>([]);
  const [linkDeviceId, setLinkDeviceId] = useState("");
  const [query, setQuery] = useState("");
  const [metadata, setMetadata] = useState({ folder: "", position: 0, pageType: "", tags: "", derived: false });
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  const selectedPageId = searchParams.get("pageId") ?? "";
  const filteredPages = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return pages;
    return pages.filter((page) =>
      [page.title, page.content, page.folder, page.pageType, ...(page.tags ?? [])]
        .some(value => value?.toLowerCase().includes(normalized)),
    );
  }, [pages, query]);

  const selectedPage =
    pages.find((page) => page.id === selectedPageId) ?? pages[0];
  const backlinks = useMemo(() => selectedPage ? pages.filter(page =>
    page.id !== selectedPage.id && linksToPage(page.content, selectedPage.id)) : [], [pages, selectedPage]);
  const printStamp = DOC_PRINT_DATE_FORMAT.format(new Date());

  useEffect(() => {
    if (!selectedPage) return;
    if (selectedPage.id !== selectedPageId) {
      setSearchParams({ pageId: selectedPage.id }, { replace: true });
      return;
    }
    setDraftTitle(selectedPage.title);
    setMetadata({
      folder: selectedPage.folder ?? "", position: selectedPage.position ?? 0, pageType: selectedPage.pageType ?? "",
      tags: selectedPage.tags?.join(", ") ?? "", derived: selectedPage.derived ?? false,
    });
    setDraftContent(selectedPage.content);
    setError("");
  }, [selectedPage, selectedPageId, setSearchParams]);

  useEffect(() => {
    if (!selectedPage) {
      setPageLinks([]);
      return;
    }
    void api
      .getDocumentationLinks({ pageId: selectedPage.id })
      .then(setPageLinks)
      .catch(() => setPageLinks([]));
  }, [selectedPage]);

  const linkableDevices = useMemo(
    () => devices.filter((device) => device.labId === lab.id),
    [devices, lab.id],
  );

  async function handleLinkDevice() {
    if (!selectedPage || !linkDeviceId || !canEdit) return;
    const created = await linkDocumentationDeviceRecord(
      selectedPage.id,
      linkDeviceId,
    );
    setPageLinks((current) => [...current, created]);
    setLinkDeviceId("");
  }

  async function handleUnlinkDevice(deviceId: string) {
    if (!selectedPage || !canEdit) return;
    await unlinkDocumentationDeviceRecord(selectedPage.id, deviceId);
    setPageLinks((current) =>
      current.filter((link) => link.deviceId !== deviceId),
    );
  }

  async function handleCreate() {
    if (!canEdit) return;
    setSaving(true);
    setError("");
    try {
      const created = await createDocumentationPageRecord({
        title: "New documentation",
        content: "",
      });
      setSearchParams({ pageId: created.id });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to create documentation.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleSave() {
    if (!selectedPage || !canEdit) return;
    setSaving(true);
    setError("");
    try {
      const updated = await updateDocumentationPageRecord(selectedPage.id, {
        title: draftTitle.trim() || "Untitled documentation",
        ...(draftContent === selectedPage.content ? {} : { content: draftContent }),
        ...metadata,
        tags: metadata.tags.split(",").map(value => value.trim()).filter(Boolean),
      });
      if (updated) setSearchParams({ pageId: updated.id }, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save changes.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!selectedPage || !canEdit) return;
    if (!window.confirm(t("Delete {title}?", { title: selectedPage.title })))
      return;
    setDeleting(true);
    setError("");
    try {
      await deleteDocumentationPageRecord(selectedPage.id);
      const nextPage = pages.find((page) => page.id !== selectedPage.id);
      if (nextPage) {
        setSearchParams({ pageId: nextPage.id }, { replace: true });
      } else {
        setSearchParams({}, { replace: true });
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to delete documentation.",
      );
    } finally {
      setDeleting(false);
    }
  }

  async function handleImageSelected(file: File | undefined) {
    if (!file || !canEdit) return;
    setError("");
    try {
      const dataUrl = await readImageFileAsDataUrl(file);
      const imageMarkdown = `\n\n![${defaultImageLabel(file.name)}](${dataUrl})\n\n`;
      const editor = editorRef.current;
      if (!editor) {
        setDraftContent((current) => `${current}${imageMarkdown}`);
        return;
      }
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      setDraftContent(
        (current) =>
          `${current.slice(0, start)}${imageMarkdown}${current.slice(end)}`,
      );
      window.requestAnimationFrame(() => {
        editor.focus();
        const nextCursor = start + imageMarkdown.length;
        editor.setSelectionRange(nextCursor, nextCursor);
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to insert image.");
    } finally {
      if (imageInputRef.current) imageInputRef.current.value = "";
    }
  }

  return (
    <>
      <TopBar
        subtitle={lab.name}
        title={t("Documentation")}
        meta={
          <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--color-fg-subtle)]">
            {pages.length} {t("pages")}
          </span>
        }
        actions={
          <>
            {selectedPage && (
              <Button
                variant="default"
                size="sm"
                onClick={() => window.print()}
              >
                <Printer className="size-3.5" />
                {t("Print / PDF")}
              </Button>
            )}
            {canEdit ? (
              <>
                {selectedPage && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => imageInputRef.current?.click()}
                  >
                    <ImagePlus className="size-3.5" />
                    {t("Insert image")}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCreate()}
                  disabled={saving}
                >
                  <Plus className="size-3.5" />
                  {t("New page")}
                </Button>
                {selectedPage && (
                  <Button
                    size="sm"
                    onClick={() => void handleSave()}
                    disabled={saving}
                  >
                    <Save className="size-3.5" />
                    {saving ? t("Saving...") : t("Save")}
                  </Button>
                )}
              </>
            ) : null}
          </>
        }
      />

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(event) => void handleImageSelected(event.target.files?.[0])}
      />

      <div className="docs-page flex flex-1 overflow-hidden">
        <aside className="screen-only flex w-64 shrink-0 flex-col border-r border-[var(--color-line)] bg-[var(--color-bg-2)]/40">
          <div className="border-b border-[var(--color-line)] p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-fg-faint)]" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("Search documentation...")}
                className="pl-7"
              />
            </div>
            <DocumentationSync key={lab.id} labId={lab.id} canEdit={canEdit} pages={pages}
              dirty={Boolean(selectedPage && (draftTitle !== selectedPage.title || draftContent !== selectedPage.content ||
                metadata.folder !== (selectedPage.folder ?? "") || metadata.position !== (selectedPage.position ?? 0) ||
                metadata.pageType !== (selectedPage.pageType ?? "") || metadata.tags !== (selectedPage.tags?.join(", ") ?? "") ||
                metadata.derived !== (selectedPage.derived ?? false)))} />
          </div>
          <div className="flex-1 overflow-auto py-2">
            <DocumentationTree pages={filteredPages} selectedId={selectedPage?.id} searching={Boolean(query.trim())}
              onSelect={pageId => setSearchParams({ pageId })} />
            {filteredPages.length === 0 && (
              <div className="px-4 py-8 text-sm text-[var(--color-fg-subtle)]">
                {t("No matching pages.")}
              </div>
            )}
          </div>
        </aside>

        <main className="flex-1 overflow-y-auto px-4 py-4 xl:overflow-hidden">
          {!selectedPage ? (
            <Card className="mx-auto mt-16 max-w-xl">
              <CardHeader>
                <CardTitle>
                  <CardLabel>{t("Documentation")}</CardLabel>
                  <CardHeading>{t("No pages yet")}</CardHeading>
                </CardTitle>
              </CardHeader>
              <CardBody>
                {canEdit ? (
                  <EmptyState
                    icon={FileText}
                    title={t("No pages yet")}
                    action={
                      <Button onClick={() => void handleCreate()}>
                        <Plus className="size-3.5" />
                        {t("New page")}
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    icon={FileText}
                    title={t("No pages yet")}
                    description={t("Nothing documented yet.")}
                  />
                )}
              </CardBody>
            </Card>
          ) : (
            <div className="grid min-h-0 grid-cols-12 gap-4 xl:h-full">
              <section
                className="docs-editor-pane screen-only col-span-12 flex min-h-0 xl:col-span-6 xl:h-full"
                data-testid="documentation-editor"
              >
                <Card className="flex min-h-0 w-full flex-col">
                  <CardHeader>
                    <CardTitle>
                      <CardLabel>{t("Markdown")}</CardLabel>
                      <CardHeading>{t("Edit page")}</CardHeading>
                    </CardTitle>
                    {canEdit && (
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => void handleDelete()}
                        disabled={deleting}
                      >
                        <Trash2 className="size-3.5" />
                        {deleting ? t("Deleting...") : t("Delete")}
                      </Button>
                    )}
                  </CardHeader>
                  <CardBody className="flex min-h-0 flex-1 flex-col gap-3 xl:overflow-y-auto">
                    {error && (
                      <div className="rounded-[var(--radius-sm)] border border-[var(--color-err)]/30 bg-[var(--color-err)]/10 px-3 py-2 text-sm text-[var(--color-err)]">
                        {error}
                      </div>
                    )}
                    <Input
                      aria-label={t("Edit page")}
                      value={draftTitle}
                      onChange={(event) => setDraftTitle(event.target.value)}
                      disabled={!canEdit}
                    />
                    <details className="space-y-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] p-3 text-xs">
                      <summary className="cursor-pointer break-words">
                        {t("Metadata")} · {[metadata.folder || "/", metadata.pageType, metadata.tags,
                          metadata.derived && t("Derived page")].filter(Boolean).join(" · ")}
                      </summary>
                      <fieldset disabled={!canEdit} className="grid grid-cols-2 gap-2">
                        <label>{t("Folder")}
                          <Input placeholder={t("Optional")} value={metadata.folder}
                            onChange={e => setMetadata({ ...metadata, folder: e.target.value })} />
                        </label>
                        <label>{t("Position")}
                          <Input type="number" min={0} max={1000000} value={metadata.position}
                            onChange={e => setMetadata({ ...metadata, position: Number(e.target.value) })} />
                        </label>
                        <label>{t("Type")}
                          <Input value={metadata.pageType} onChange={e => setMetadata({ ...metadata, pageType: e.target.value })} />
                        </label>
                        <label>{t("Tags (comma-separated)")}
                          <Input value={metadata.tags} onChange={e => setMetadata({ ...metadata, tags: e.target.value })} />
                        </label>
                        <label className="col-span-2 flex items-center gap-2">
                          <input type="checkbox" checked={metadata.derived}
                            onChange={e => setMetadata({ ...metadata, derived: e.target.checked })} />
                          {t("Derived page")}
                        </label>
                      </fieldset>
                      <p className="break-all">{t("ID")} · {selectedPage.id}</p>
                      {selectedPage.sourcePath && <p className="break-all">{t("Source")} · {selectedPage.sourcePath}</p>}
                      {canEdit && pages.length > 1 && (
                        <select aria-label={t("Create link")} className="rk-control w-full" value=""
                          onChange={event => {
                            const target = pages.find(page => page.id === event.target.value);
                            if (!target) return;
                            const label = target.title.replace(/[\x5b\x5d\n]/g, " ");
                            setDraftContent(text => text + "\n[" + label + "](/documentation?pageId=" + encodeURIComponent(target.id) + ")\n");
                          }}>
                          <option value="">{t("Create link")}</option>
                          {pages.filter(page => page.id !== selectedPage.id).map(page =>
                            <option key={page.id} value={page.id}>{page.folder && page.folder + " / "}{page.title}</option>)}
                        </select>
                      )}
                    </details>
                    {backlinks.length > 0 && (
                      <div className="flex flex-wrap gap-2 text-xs">
                        <strong>{t("Backlinks")}</strong>
                        {backlinks.map(page => (
                          <button key={page.id} className="text-[var(--color-accent)] hover:underline"
                            onClick={() => setSearchParams({ pageId: page.id })}>{page.title}</button>
                        ))}
                      </div>
                    )}
                    {canEdit && (
                      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] p-3">
                        <div className="rk-kicker">{t("Linked devices")}</div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {pageLinks.length === 0 ? (
                            <span className="text-xs text-[var(--text-tertiary)]">
                              {t("No linked devices yet.")}
                            </span>
                          ) : (
                            pageLinks.map((link) => {
                              const device = devices.find(
                                (entry) => entry.id === link.deviceId,
                              );
                              return (
                                <div
                                  key={link.id}
                                  className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] px-2 py-1 text-xs"
                                >
                                  <span>
                                    {device?.hostname ?? link.deviceId}
                                  </span>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                      void handleUnlinkDevice(link.deviceId)
                                    }
                                  >
                                    {t("Unlink documentation")}
                                  </Button>
                                </div>
                              );
                            })
                          )}
                        </div>
                        <div className="mt-3 flex flex-wrap items-end gap-2">
                          <label className="min-w-48 flex-1 space-y-1 text-sm">
                            <span className="text-[var(--text-secondary)]">
                              {t("Link device")}
                            </span>
                            <select
                              className="rk-control w-full"
                              value={linkDeviceId}
                              onChange={(event) =>
                                setLinkDeviceId(event.target.value)
                              }
                            >
                              <option value="">{t("Select a device")}</option>
                              {linkableDevices.map((device) => (
                                <option key={device.id} value={device.id}>
                                  {device.hostname}
                                </option>
                              ))}
                            </select>
                          </label>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!linkDeviceId}
                            onClick={() => void handleLinkDevice()}
                          >
                            {t("Link device")}
                          </Button>
                        </div>
                      </div>
                    )}
                    <p className="text-xs text-[var(--color-fg-subtle)]">
                      {t("Images and PDFs (up to 6 MiB each) increase SQLite and backup size. Git imports Markdown only.")}
                    </p>
                    <DocumentationAttachments
                      key={selectedPage.id}
                      pageId={selectedPage.id}
                      canEdit={canEdit}
                    />
                    <textarea
                      ref={editorRef}
                      aria-label={t("Markdown")}
                      value={draftContent}
                      onChange={(event) => setDraftContent(event.target.value)}
                      disabled={!canEdit}
                      className="rk-control rk-textarea min-h-[36rem] flex-1 resize-none font-mono text-xs leading-5 text-[var(--color-fg)] xl:min-h-64"
                    />
                    <div className="flex items-center justify-between gap-3">
                      <Mono className="text-[10px] text-[var(--color-fg-subtle)]">
                        {t("Images up to")}
                        {imageSizeLimitLabel()}
                      </Mono>
                      {canEdit && (
                        <Button
                          size="sm"
                          onClick={() => void handleSave()}
                          disabled={saving}
                        >
                          <Save className="size-3.5" />
                          {saving ? t("Saving...") : t("Save")}
                        </Button>
                      )}
                    </div>
                  </CardBody>
                </Card>
              </section>

              <section
                className="docs-print-preview col-span-12 flex min-h-0 xl:col-span-6 xl:h-full"
                data-testid="documentation-preview"
              >
                <Card className="flex min-h-0 w-full flex-col">
                  <CardHeader className="screen-only">
                    <CardTitle>
                      <CardLabel>{t("Preview")}</CardLabel>
                      <CardHeading>
                        {draftTitle || selectedPage.title}
                      </CardHeading>
                    </CardTitle>
                  </CardHeader>
                  <CardBody
                    tabIndex={0}
                    className="min-h-[36rem] flex-1 overflow-y-auto xl:min-h-0"
                  >
                    <div className="docs-print-header print-only">
                      <h1>{draftTitle || selectedPage.title}</h1>
                      <p>
                        {t("{lab} | generated {stamp}", {
                          lab: lab.name,
                          stamp: printStamp,
                        })}
                      </p>
                    </div>
                    <MarkdownPreview content={draftContent} />
                  </CardBody>
                </Card>
              </section>
            </div>
          )}
        </main>
      </div>
    </>
  );
}
