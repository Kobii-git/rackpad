import { db } from "../db.js";
import { type DocPage, type DocProperties } from "./documentation-model.js";

export const PAGE_QUERY = "SELECT p.*, COALESCE(m.folder,'') AS folder, COALESCE(m.position,0) AS position, " +
  "COALESCE(m.pageType,'') AS pageType, COALESCE(m.tags,'[]') AS tags, COALESCE(m.derived,0) AS derived, " +
  "m.sourceId, m.sourcePath, m.syncedHash, m.blobSha " +
  "FROM documentationPages p LEFT JOIN documentationPageMetadata m ON m.pageId=p.id";

export function parsePageRow(raw: unknown): DocPage {
  const row = raw as Omit<DocPage, "tags" | "derived"> & { tags: string; derived: number };
  return { ...row, tags: JSON.parse(row.tags), derived: Boolean(row.derived) };
}

export function publicPage(raw: unknown) {
  const { syncedHash: _syncedHash, blobSha: _blobSha, ...page } = parsePageRow(raw);
  return page;
}

export function updatePageProperties(pageId: string, data: DocProperties) {
  db.prepare(
    "INSERT INTO documentationPageMetadata(pageId,folder,position,pageType,tags,derived) VALUES(?,?,?,?,?,?) " +
    "ON CONFLICT(pageId) DO UPDATE SET folder=excluded.folder,position=excluded.position," +
    "pageType=excluded.pageType,tags=excluded.tags,derived=excluded.derived",
  ).run(pageId, data.folder, data.position, data.pageType, JSON.stringify(data.tags), Number(data.derived));
}
