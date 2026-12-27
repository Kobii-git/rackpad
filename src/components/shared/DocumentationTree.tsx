import { useMemo } from "react";
import { Folder, GitBranch } from "lucide-react";
import { useI18n } from "@/i18n";
import type { DocumentationPage } from "@/lib/types";
import { relativeTime } from "@/lib/utils";

type Branch = { folders: Map<string, Branch>; pages: DocumentationPage[]; active: boolean };

function branch(): Branch {
  return { folders: new Map(), pages: [], active: false };
}

function tree(pages: DocumentationPage[], selectedId?: string) {
  const root = branch();
  for (const page of pages) {
    let parent = root;
    for (const part of page.folder?.split("/").filter(Boolean) ?? []) {
      const child = parent.folders.get(part) ?? branch();
      parent.folders.set(part, child);
      if (selectedId === page.id) child.active = true;
      parent = child;
    }
    parent.pages.push(page);
  }
  return root;
}

type Props = {
  pages: DocumentationPage[];
  selectedId?: string;
  searching: boolean;
  onSelect: (id: string) => void;
};

export function DocumentationTree({ pages, selectedId, searching, onSelect }: Props) {
  const { t } = useI18n();
  const root = useMemo(() => tree(pages, selectedId), [pages, selectedId]);
  function render(node: Branch) {
    return (
      <>
        {[...node.folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, child]) => (
          <details key={name} open={searching || child.active}>
            <summary className="cursor-pointer rounded px-2 py-2 text-xs font-medium hover:bg-[var(--surface-hover)]">
              <Folder aria-hidden className="mx-1 inline size-3.5 text-[var(--color-fg-subtle)]" />
              <span className="break-all">{name}</span>
            </summary>
            <div className="ml-3 min-w-36 border-l border-[var(--color-line)]">{render(child)}</div>
          </details>
        ))}
        {[...node.pages].sort((a, b) => (a.position ?? 0) - (b.position ?? 0) ||
          a.title.localeCompare(b.title) || a.id.localeCompare(b.id)).map(page => (
          <button
            key={page.id}
            aria-current={page.id === selectedId ? "page" : undefined}
            title={page.title}
            onClick={() => onSelect(page.id)}
            className="w-full border-l-2 border-transparent px-3 py-2 text-left hover:bg-[var(--surface-hover)] aria-[current=page]:border-[var(--color-accent)] aria-[current=page]:bg-[var(--color-surface)]"
          >
            <div className="truncate text-xs font-medium text-[var(--color-fg)]">{page.title}</div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-[var(--color-fg-subtle)]">
              {page.sourceId && <GitBranch aria-hidden className="size-3" />}
              {page.derived && <span>{t("Derived page")}</span>}
              <span>{relativeTime(page.updatedAt)}</span>
            </div>
          </button>
        ))}
      </>
    );
  }
  return <nav aria-label={t("Documentation")}>{render(root)}</nav>;
}

export function linksToPage(content: string, id: string) {
  let fenced = false;
  for (const line of content.split("\n")) {
    if (line.trimStart().startsWith("\x60\x60\x60")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line.includes("/documentation?")) continue;
    for (const match of line.matchAll(/\x60[^\x60]*\x60|(?<!!)\[[^[]+?\]\((\/documentation\?[^)#]+)(?:#[^)]*)?\)/g)) {
      if (match[1] && new URLSearchParams(match[1].slice("/documentation?".length)).get("pageId") === id) return true;
    }
  }
  return false;
}
