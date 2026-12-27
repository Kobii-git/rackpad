import { parseDocument } from "yaml";
import { z } from "zod/v4";
import { docPath, docProperties, gitSha, type DocProperties, type DocSource } from "./documentation-model.js";
import { requestPinnedUrlWithBody } from "./net-guard.js";
import { ValidationError } from "./validation.js";

const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_FILES = 1000;
const fileSchema = z.object({
  path: docPath.refine(Boolean), sha: gitSha, size: z.number().int().nonnegative().max(MAX_MARKDOWN_BYTES),
});
type GitFile = z.output<typeof fileSchema>;
export type ImportedPage = DocProperties & { title: string; content: string };

const frontmatter = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  type: z.string().optional(),
  tags: z.union([z.string(), z.array(z.string())]).optional(),
  position: z.number().optional(),
  derived: z.boolean().optional(),
});

function parsePage(path: string, bytes: Buffer): ImportedPage {
  try {
    let content = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
    if (content.includes("\0")) throw Error();
    let fields: z.output<typeof frontmatter> = {};
    if (content.startsWith("---\n")) {
      const end = content.indexOf("\n---", 3);
      if (end < 0 || end > 8192 || (content[end + 4] && content[end + 4] !== "\n")) throw Error();
      const metadata = parseDocument(content.slice(4, end), { schema: "core" });
      if (metadata.errors.length || metadata.warnings.length) throw Error();
      fields = frontmatter.parse(metadata.toJS({ maxAliasCount: 0 }) ?? {});
      content = content.slice(end + 5);
    }
    const heading = /^# ([^\n]+)/m.exec(content)?.[1].trim();
    const title = fields.title || heading || path.split("/").at(-1)!.replace(/\.(md|markdown)$/i, "");
    if (!title || title.length > 160 || /\p{Cc}/u.test(title)) throw Error();
    const properties = docProperties.parse({
      folder: path.split("/").slice(0, -1).join("/"),
      pageType: fields.type,
      tags: typeof fields.tags === "string" ? fields.tags.split(",") : fields.tags,
      position: fields.position,
      derived: fields.derived ?? title.startsWith("[IDX]"),
    });
    return { ...properties, title, content };
  } catch {
    throw new ValidationError("Invalid UTF-8, frontmatter or page metadata in " + path, 422);
  }
}

// The caller chooses a GitHub repository, never a host, protocol or arbitrary URL.
// The credential lives only in this request. Neither snapshots nor errors include it.
export async function fetchDocumentationTree(source: DocSource, token: string | undefined, cached: Map<string, string>) {
  const deadlineMs = Date.now() + 120_000;
  async function read(path: string, maxResponseBytes: number) {
    try {
      const url = new URL("https://api.github.com/repos/" + source.repository + "/git/" + path);
      const response = await requestPinnedUrlWithBody(url, {
        method: "GET", maxRedirects: 0, maxResponseBytes, rejectUnauthorized: true,
        deadlineMs, timeoutMs: 15_000,
        headers: {
          Accept: "application/vnd.github+json", "User-Agent": "Rackpad",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      });
      if (response.statusCode !== 200) throw Error();
      return JSON.parse(response.bodyText) as Record<string, unknown>;
    } catch {
      throw new ValidationError("GitHub read failed. Check repository, branch, read access and API limits.", 502);
    }
  }

  const tree = await read("trees/" + encodeURIComponent(source.branch) + "?recursive=1", 8 * 1024 * 1024);
  const treeSha = gitSha.safeParse(tree?.sha);
  if (!treeSha.success || !Array.isArray(tree.tree) || tree.truncated !== false) {
    throw new ValidationError("Incomplete GitHub tree. Sync cancelled.", 422);
  }
  const prefix = source.root ? source.root + "/" : "";
  const files: GitFile[] = [];
  const paths = new Set<string>();
  let total = 0;
  for (const entry of tree.tree) {
    if (!entry || typeof entry.path !== "string" || typeof entry.type !== "string") {
      throw new ValidationError("Malformed GitHub tree.", 422);
    }
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode) ||
        !entry.path.startsWith(prefix) || !/\.(md|markdown)$/i.test(entry.path)) continue;
    const path = entry.path.slice(prefix.length);
    const file = fileSchema.safeParse({ ...entry, path });
    if (!file.success || paths.has(path) || files.length >= MAX_FILES || (total += file.data.size) > MAX_TOTAL_BYTES) {
      throw new ValidationError("Invalid path or Git sync limit exceeded (1000 pages, 512 KiB each, 12 MiB total).", 422);
    }
    files.push(file.data);
    paths.add(path);
  }

  const pages = new Map<string, ImportedPage>();
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const file = files[next++];
      if (cached.get(file.path) === file.sha) continue;
      const blob = await read("blobs/" + file.sha, 1024 * 1024);
      if (blob?.sha !== file.sha || blob.size !== file.size || blob.encoding !== "base64" ||
          typeof blob.content !== "string" || !/^[A-Za-z0-9+/=\n\r]*$/.test(blob.content)) {
        throw new ValidationError("Unexpected GitHub blob.", 502);
      }
      const bytes = Buffer.from(blob.content, "base64");
      if (bytes.length !== file.size) throw new ValidationError("Incomplete GitHub blob.", 502);
      pages.set(file.path, parsePage(file.path, bytes));
    }
  }
  const results = await Promise.allSettled(Array.from({ length: 4 }, async () => {
    try { await worker(); } catch (err) {
      next = files.length;
      throw err;
    }
  }));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return { treeSha: treeSha.data, files, pages };
}
