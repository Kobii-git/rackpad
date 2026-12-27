import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod/v4";
import { db } from "../db.js";
import { writeAuditLogEntry } from "./audit-log.js";
import type { AuthUser } from "./auth.js";
import { fetchDocumentationTree, type ImportedPage } from "./documentation-github.js";
import { docPath, docSource, type DocPage, type DocSource } from "./documentation-model.js";
import { PAGE_QUERY, parsePageRow, updatePageProperties } from "./documentation-pages.js";
import { createId } from "./ids.js";
import { ValidationError } from "./validation.js";

type Source = DocSource & { id: string; treeSha: string };
type Tree = Awaited<ReturnType<typeof fetchDocumentationTree>>;
type Entry = {
  action: "create" | "adopt" | "update" | "move" | "unchanged" | "missing" | "conflict";
  path: string;
  pageId?: string;
  previousPath?: string;
  title: string;
  proposed?: ImportedPage;
};
type Change = { id: string; path: string; sha: string; page: ImportedPage; insert: boolean };
type Preview = {
  source: Source;
  actorId: string;
  state: string;
  expiresAt: number;
  changes: Change[];
  changedSource: boolean;
};

const previewInput = docSource.extend({
  token: z.string().trim().max(512).regex(/^[a-zA-Z0-9_]+$/).optional(),
  mapping: z.record(docPath.refine(Boolean), z.string().min(1).max(80)).default({}),
}).strict();
const previews = new Map<string, Preview>();
const active = new Set<string>();
const ttlMs = 10 * 60_000;
let generation = 0;

export function invalidateDocumentationPreviews() {
  generation++;
  previews.clear();
}

function hashPage(page: ImportedPage) {
  return createHash("sha256").update(JSON.stringify([
    page.title, page.content, page.folder, page.tags, page.pageType, page.derived, page.position,
  ])).digest("hex");
}

function labState(labId: string) {
  const hash = createHash("sha256");
  for (const sql of [PAGE_QUERY + " WHERE p.labId=? ORDER BY p.id",
    "SELECT * FROM documentationSources WHERE labId=? ORDER BY id"]) {
    for (const row of db.prepare(sql).iterate(labId)) hash.update(JSON.stringify(row));
  }
  return hash.digest("hex");
}

// Convert relative Markdown links to Rackpad IDs at import time. A subsequent
// rename does not have to edit the referring page, even if that page is local.
function linkPages(content: string, path: string, ids: Map<string, string>) {
  let fence = "";
  return content.split("\n").map(line => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      return line;
    }
    if (fence) return line;
    return line.replace(/\x60[^\x60]*\x60|(?<!!)\[([^[]+?)\]\(([^)#?]{1,1024})(#[^)]{0,256})?\)/g,
      (match: string, text?: string, target?: string, anchor?: string) => {
        if (!target || target.startsWith("/") || target.includes(":")) return match;
        try {
          const id = ids.get(posix.join(posix.dirname(path), decodeURIComponent(target)));
          if (id) return "[" + text + "](/documentation?pageId=" + encodeURIComponent(id) + (anchor ?? "") + ")";
        } catch { /* Keep literal Markdown for malformed percent escapes. */ }
        return match;
      });
  }).join("\n");
}

function plan(source: Source, tree: Tree, mapping: Map<string, string>) {
  const rows = db.prepare(PAGE_QUERY + " WHERE p.labId=? ORDER BY p.id").all(source.labId).map(parsePageRow);
  const pages = new Map(rows.map(page => [page.id, page]));
  const tracked = rows.filter(page => page.sourceId === source.id);
  const existing = new Map(tracked.map(page => [page.sourcePath!, page]));
  const paths = new Set(tree.files.map(file => file.path));
  const missing = tracked.filter(page => !paths.has(page.sourcePath!));
  const assigned = new Set(mapping.values());
  const ids = new Map(tracked.map(page => [page.sourcePath!, page.id]));

  for (const [path, id] of mapping) {
    const page = pages.get(id);
    if (!paths.has(path) || !page || (page.sourceId && page.sourceId !== source.id) ||
        (existing.has(path) && existing.get(path) !== page) ||
        (page.sourcePath && page.sourcePath !== path && paths.has(page.sourcePath))) {
      throw new ValidationError("Invalid path or page mapping for this source.", 422);
    }
  }

  for (const file of tree.files) {
    const { path, sha } = file;
    const explicit = mapping.get(path);
    if (explicit) {
      ids.set(path, explicit);
      continue;
    }
    if (existing.has(path)) continue;
    const incoming = tree.pages.get(path)!;
    // Recognise a rename only when both sides are unique. A matching title
    // alone is not authority to take over a local page.
    const moves = missing.filter(page => page.blobSha === sha && !assigned.has(page.id));
    const local = rows.filter(page => !page.sourceId && page.title === incoming.title && !assigned.has(page.id));
    let match: DocPage | undefined;
    if (moves.length === 1 && tree.files.filter(item => item.sha === sha && !existing.has(item.path)).length === 1) {
      match = moves[0];
    } else if (moves.length === 0 && local.length === 1 && local[0].content === incoming.content &&
        !local[0].derived && !local[0].folder && !local[0].pageType && !local[0].position && !local[0].tags.length &&
        tree.files.filter(item => tree.pages.get(item.path)?.title === incoming.title).length === 1) {
      match = local[0];
    } else if (moves.length || local.length) {
      continue;
    }
    if (match) assigned.add(match.id);
    ids.set(path, match?.id ?? createId("doc"));
  }

  const entries: Entry[] = [];
  const changes: Change[] = [];
  const matched = new Set<string>();
  let bytes = 0;
  for (const { path, sha } of tree.files) {
    const id = ids.get(path);
    const incoming = tree.pages.get(path);
    if (!id) {
      entries.push({ action: "conflict", path, title: incoming!.title, proposed: incoming });
      continue;
    }
    const previous = pages.get(id);
    const summary = { path, pageId: id, title: incoming?.title ?? previous!.title };
    // A previously unresolved relative link may have gained a target even
    // when the referring file is cached and unchanged.
    const content = linkPages(incoming?.content ?? previous!.content, path, ids);
    if (!incoming && content === previous!.content) {
      entries.push({ ...summary, action: "unchanged" });
      continue;
    }
    const { title, folder, tags, pageType, derived, position } = incoming ?? previous!;
    const page = { title, content, folder, tags, pageType, derived, position };
    bytes += Buffer.byteLength(content);
    if (bytes > 16 * 1024 * 1024) throw new ValidationError("Linked pages exceed sync size limit.", 422);
    const moved = previous?.sourcePath && previous.sourcePath !== path;
    if (previous?.syncedHash && previous.syncedHash !== hashPage(previous) &&
        !mapping.has(path) && hashPage(page) !== hashPage(previous)) {
      entries.push({ ...summary, action: "conflict", proposed: page });
      continue;
    }
    if (!moved && previous?.blobSha === sha && hashPage(previous) === hashPage(page)) {
      entries.push({ ...summary, action: "unchanged" });
      continue;
    }
    matched.add(id);
    entries.push({
      ...summary, proposed: page, previousPath: moved ? previous.sourcePath! : undefined,
      action: !previous ? "create" : !previous.sourceId ? "adopt" : moved ? "move" : "update",
    });
    changes.push({ id, path, sha, page, insert: !previous });
  }
  for (const page of missing) {
    if (!page.derived && !matched.has(page.id)) {
      entries.push({ action: "missing", path: page.sourcePath!, pageId: page.id, title: page.title });
    }
  }
  return { changes, entries };
}

export async function previewDocumentation(body: unknown, actorId: string) {
  const result = previewInput.safeParse(body);
  if (!result.success) throw new ValidationError("Invalid GitHub repository, branch, path, token or page mapping.", 422);
  const { token, mapping, ...config } = result.data;
  if (!db.prepare("SELECT id FROM labs WHERE id=?").get(config.labId)) throw new ValidationError("Lab not found.", 404);
  if (new Set(Object.values(mapping)).size !== Object.keys(mapping).length) {
    throw new ValidationError("Each page can be mapped only once.", 422);
  }
  if (active.size >= 2 || active.has(actorId)) throw new ValidationError("Documentation sync is busy.", 429);
  active.add(actorId);
  try {
    const epoch = generation;
    const state = labState(config.labId);
    const saved = db.prepare("SELECT id, treeSha FROM documentationSources WHERE labId=? AND repository=? AND branch=? AND root=?")
      .get(config.labId, config.repository, config.branch, config.root) as { id: string; treeSha: string } | undefined;
    const cached = new Map<string, string>();
    if (saved) {
      for (const row of db.prepare(PAGE_QUERY + " WHERE m.sourceId=? AND p.labId=?").iterate(saved.id, config.labId)) {
        const page = parsePageRow(row);
        if (hashPage(page) === page.syncedHash) cached.set(page.sourcePath!, page.blobSha!);
      }
    }
    const tree = await fetchDocumentationTree(config, token, cached);
    if (epoch !== generation || state !== labState(config.labId)) throw new ValidationError("Documentation changed. Preview again.", 409);
    const source = { ...config, id: saved?.id ?? createId("docsrc"), treeSha: tree.treeSha };
    const { changes, entries } = plan(source, tree, new Map(Object.entries(mapping)));
    const previewId = randomUUID();
    const expiresAt = Date.now() + ttlMs;
    for (const [id, old] of previews) if (old.actorId === actorId || old.expiresAt <= Date.now()) previews.delete(id);
    if (previews.size >= 3) previews.delete(previews.keys().next().value!);
    previews.set(previewId, { source, state, changes, actorId, expiresAt, changedSource: saved?.treeSha !== tree.treeSha });
    setTimeout(() => previews.delete(previewId), ttlMs).unref();
    return { previewId, source, expiresAt, entries };
  } finally {
    active.delete(actorId);
  }
}

export function applyDocumentation(previewId: string, labId: string, user: AuthUser) {
  const preview = previews.get(previewId);
  if (!preview || preview.expiresAt <= Date.now() || preview.actorId !== user.id || preview.source.labId !== labId) {
    throw new ValidationError("Preview unavailable. Preview again.", 404);
  }
  previews.delete(previewId);
  const { source, changes } = preview;
  return db.transaction(() => {
    if (labState(labId) !== preview.state) throw new ValidationError("Documentation changed. Preview again.", 409);
    if (!changes.length && !preview.changedSource) return { changed: 0 };
    const now = new Date().toISOString();
    db.prepare("INSERT INTO documentationSources (id,labId,repository,branch,root,treeSha,syncedAt) " +
      "VALUES (@id,@labId,@repository,@branch,@root,@treeSha,@syncedAt) " +
      "ON CONFLICT(id) DO UPDATE SET treeSha=excluded.treeSha,syncedAt=excluded.syncedAt")
      .run({ ...source, syncedAt: now });
    const insert = db.prepare("INSERT INTO documentationPages (id,labId,title,content,createdAt,updatedAt) VALUES (?,?,?,?,?,?)");
    const update = db.prepare("UPDATE documentationPages SET title=?,content=?,updatedAt=? WHERE id=? AND labId=?");
    const track = db.prepare("UPDATE documentationPageMetadata SET sourceId=?,sourcePath=?,blobSha=?,syncedHash=? WHERE pageId=?");
    for (const { id, page, path, sha, insert: create } of changes) {
      if (create) insert.run(id, labId, page.title, page.content, now, now);
      else update.run(page.title, page.content, now, id, labId);
      updatePageProperties(id, page);
      track.run(source.id, path, sha, hashPage(page), id);
    }
    writeAuditLogEntry({
      user: user.username, action: "documentation.git.apply", entityType: "DocumentationSource",
      entityId: source.id, labIds: [labId], summary: "Applied Git documentation preview (" + changes.length + " pages changed)",
    });
    return { changed: changes.length };
  }).immediate();
}
