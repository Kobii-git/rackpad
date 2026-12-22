import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Button } from "@/components/ui/Button";
import { useI18n } from "@/i18n";
import { api } from "@/lib/api";
import { readFileAsDataUrl } from "@/lib/image-data-url";
import type { DocumentationAttachment } from "@/lib/types";

const MAX_PDF_BYTES = 6 * 1024 * 1024;

export function DocumentationAttachments({ pageId, canEdit }: {
  pageId: string;
  canEdit: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [attachments, setAttachments] = useState<DocumentationAttachment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void api.getDocumentationAttachments(pageId, controller.signal)
      .then(setAttachments)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : "");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [pageId]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("Error"));
    } finally {
      setBusy(false);
    }
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !canEdit) return;

    await perform(async () => {
      if (file.size > MAX_PDF_BYTES) {
        throw new Error(t("PDF files must be 6 MB or smaller."));
      }
      const dataUrl = await readFileAsDataUrl(file, t("Error"));
      const dataBase64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      const saved = await api.createDocumentationAttachment(pageId, file.name, dataBase64);
      setAttachments((current) => [saved, ...current]);
    });
  }

  async function download(attachment: DocumentationAttachment) {
    await perform(async () => {
      const { blob } = await api.downloadDocumentationAttachment(pageId, attachment.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.fileName;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  async function remove(attachment: DocumentationAttachment) {
    if (!canEdit || !window.confirm(t("Delete {title}?", { title: attachment.fileName }))) return;
    await perform(async () => {
      await api.deleteDocumentationAttachment(pageId, attachment.id);
      setAttachments((current) => current.filter((entry) => entry.id !== attachment.id));
    });
  }

  return (
    <section aria-label={t("PDF attachments")} className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="rk-kicker">{t("PDF attachments")}</h3>
        {canEdit && (
          <>
            <input
              ref={inputRef}
              type="file"
              accept="application/pdf,.pdf"
              hidden
              onChange={(event) => void upload(event)}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || busy}
              onClick={() => inputRef.current?.click()}
            >
              {t("Attach PDF")}
            </Button>
          </>
        )}
      </div>
      {error && <p className="mt-2 text-sm text-[var(--color-err)]" role="alert">{error}</p>}
      {loading && <p className="mt-2 text-sm" role="status">{t("Loading...")}</p>}
      {!loading && !error && attachments.length === 0 && (
        <p className="mt-2 text-xs text-[var(--text-tertiary)]">{t("No PDF attachments.")}</p>
      )}
      {attachments.length > 0 && (
        <ul className="mt-2 space-y-2">
          {attachments.map((attachment) => (
            <li key={attachment.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-2 py-1">
              <span className="min-w-0 break-all text-sm">{attachment.fileName}</span>
              <div className="flex flex-wrap gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={t("Download {label}", { label: attachment.fileName })}
                  disabled={busy}
                  onClick={() => void download(attachment)}
                >
                  {t("Download")}
                </Button>
                {canEdit && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t("Delete {title}?", { title: attachment.fileName })}
                    disabled={busy}
                    onClick={() => void remove(attachment)}
                  >
                    {t("Delete")}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
