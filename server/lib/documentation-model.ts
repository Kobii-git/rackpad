import type Database from "better-sqlite3";
import { z } from "zod/v4";
import { ValidationError } from "./validation.js";

const shortId = z.string().min(1).max(80);
const plain = z.string().trim().max(64).refine(text => !/\p{Cc}/u.test(text));
export const gitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const docPath = z.string().max(768).refine(value => {
  if (!value) return true;
  const components = value.split("/");
  return !/[\\\p{Cc}]/u.test(value) && components.length <= 32 &&
    components.every(part => part && part === part.trim() && part !== "." && part !== "..");
});

export const docProperties = z.object({
  folder: docPath.default(""),
  position: z.number().int().min(0).max(1_000_000).default(0),
  tags: z.array(plain.refine(value => value.length > 0 && !value.includes(","))).max(32)
    .transform(tags => [...new Set(tags)]).default([]),
  pageType: plain.default(""),
  derived: z.boolean().default(false),
});

export type DocProperties = z.output<typeof docProperties>;
export type DocPage = DocProperties & {
  id: string;
  labId: string;
  title: string;
  content: string;
  sourceId: string | null;
  sourcePath: string | null;
  syncedHash: string | null;
  blobSha: string | null;
  updatedAt: string;
};

export const docSource = z.object({
  labId: shortId,
  repository: z.string().max(144).regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+$/i)
    .refine(value => ![".", ".."].includes(value.split("/")[1])).transform(value => value.toLowerCase()),
  branch: z.string().min(1).max(180).regex(/^[a-z0-9_][a-z0-9._/-]*$/i)
    .refine(value => !value.includes("..") && !value.endsWith("/") && !value.includes("//")),
  root: docPath,
});
export type DocSource = z.output<typeof docSource>;

const storedSource = docSource.extend({
  id: shortId, treeSha: gitSha, syncedAt: z.iso.datetime(),
});
const storedMetadata = docProperties.extend({
  pageId: shortId, derived: z.union([z.literal(0), z.literal(1)]),
  sourceId: shortId.nullable(), sourcePath: docPath.refine(Boolean).nullable(),
  blobSha: gitSha.nullable(), syncedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
});

export function validateStoredDocumentation(database: Database.Database) {
  const sources = new Map<string, string>();
  for (const row of database.prepare("SELECT * FROM documentationSources").iterate()) {
    const source = storedSource.parse(row);
    sources.set(source.id, source.labId);
  }
  const records = database.prepare(
    "SELECT m.*, p.labId FROM documentationPageMetadata m LEFT JOIN documentationPages p ON p.id = m.pageId",
  ).iterate() as Iterable<Record<string, unknown>>;
  for (const row of records) {
    const meta = storedMetadata.parse({ ...row, tags: JSON.parse(String(row.tags)) });
    const mapped = meta.sourceId !== null;
    if (!row.labId || (meta.sourceId && sources.get(meta.sourceId) !== row.labId) ||
       [meta.sourcePath, meta.blobSha, meta.syncedHash].some(value => (value !== null) !== mapped)) {
      throw new ValidationError("Invalid documentation source mapping.");
    }
  }
}
