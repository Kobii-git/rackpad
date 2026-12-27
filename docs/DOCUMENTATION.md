# Documentation And Images

Rackpad includes a Markdown documentation workspace for runbooks, notes, and
reference material, plus image attachments on individual device pages.

## Markdown Documentation

Open Rackpad -> `Docs`.

You can:

- Create one documentation page per runbook, room, rack, service, or procedure.
- Search by title, content, folder, type or tag. Search opens folders with matches.
- Open **Metadata** to set a folder such as `Operations/Network`, a numeric
  position within the folder, type and tags. Lower positions sort first.
- Choose **Create link** to append a stable page link. The destination lists
  incoming links under **Backlinks**. Renaming a page or changing its folder
  keeps the same page ID, device links, attachments and inbound links.
- Mark generated maps or indexes as **Derived page** to exclude them from
  missing-file reports.
- Edit Markdown and preview the rendered page side by side.
- Insert PNG, JPEG, WebP, or GIF images directly into the page.

Images inserted into Markdown are stored as data URLs in the documentation page.
Use them for diagrams, rack photos, room references, screenshots, or small
how-to images.

## Review a GitHub source

Lab editors can use **Docs → Git sync**. Save pending edits first. Enter a
GitHub repository as `owner/repository`, a branch, and optionally a directory
relative to the repository root without a trailing slash. Rackpad only reads
from GitHub.com. It never pushes, checks out code or runs hooks. For private
repositories or larger imports, provide a fine-grained token with read access
to contents of just that repository. Rackpad uses it during this preview only.
Public requests without a token are subject to GitHub's lower rate limit.

1. Select **Preview sync**. The server reads a
   [Git tree](https://docs.github.com/en/rest/git/trees#get-a-tree)
   and fetches changed Markdown [blobs](https://docs.github.com/en/rest/git/blobs#get-a-blob)
   by object ID. Preview leaves the database untouched.
2. Inspect paths and proposed text. **Link** associates an existing page
   with a file. Exact, unique title and body matches can be suggested
   automatically. Other matching local titles require review. Enter a page ID
   on the file row or paste a JSON mapping such as
   `{"device/switch.md":"doc_existing"}`. Paths are relative to the selected
   directory. Run the preview again after editing the mapping.
3. **Apply preview** saves the source and applies the reviewed changes to the
   current lab in one transaction. Git replaces mapped titles, content and
   page metadata. Device links and attachments remain on their original IDs.
   A preview is single-use, expires after ten minutes, and becomes invalid if
   the lab's pages change. Restarting Rackpad clears previews.
4. Reopen **Git sync** to see the last applied tree and timestamp. Select a
   source to preview it again. An identical repeat leaves pages unchanged.
   Each combination of repository, branch and directory is a distinct source.

The connector reads UTF-8 `.md` and `.markdown` files. It skips symlinks,
submodules and separate image or PDF files. The folder follows the file path.
Optional YAML frontmatter supports the following fields.

```markdown
---
title: Core switch
type: runbook
tags: [network, operations]
position: 20
derived: false
---
# Recovery steps
See [Inventory](../device/switch.md).
```

Title defaults to the first level-one heading or the file name. A title
starting with `[IDX]` defaults to derived. Relative Markdown links to known
pages become stable Rackpad page URLs. A unique unchanged file moved in Git
retains its page ID. If a file moved and changed, map its new path to the old
ID before applying. Review ambiguous moves and unresolved links explicitly.
Local edits to a tracked page cause a **Conflict**. To accept Git content
after review, map the path to that same ID and preview again. **Missing** and
unresolved **Conflict** entries remain untouched. Git sync never deletes pages.

A preview supports up to 1,000 Markdown files, 512 KiB per file and 12 MiB
combined. The recursive repository tree response is limited to 8 MiB.
Truncated trees, malformed metadata, incomplete reads and timeouts stop the
preview without a partial import. The overall GitHub read limit is two minutes.

The authenticated Docs API returns folder, position, type, tags, derived
state and source mapping on `GET /api/documentation?labId=…`.
`GET /api/documentation/git/sources?labId=…` lists applied sources.
Lab writers can POST `labId`, `repository`, `branch`, `root` (empty for the
whole repository), and optional `token` and `mapping` as JSON to
`/api/documentation/git/preview`. POST the returned `previewId` and the same
`labId` to `/api/documentation/git/apply` using the same account.

## PDF attachments

Open a saved Docs page and choose **Attach PDF**. Each file can be up to
6 MiB. Anyone with read access to the page's lab can download its PDFs. A
device linked to the page can open it from **Linked documentation**. Lab
editors can delete attachments, and deleting the page also deletes its files.

## Device Images

Open Rackpad -> `Devices`, choose a device, then open the `Images` tab.

You can attach reference images with:

- label
- original filename
- notes
- upload date

Good uses include rack-position photos, room-location photos, port labels,
wall-mount references, serial label photos, or before/after cabling shots.

## Limits

- Supported image types: PNG, JPEG, WebP, and GIF.
- Maximum size: 6 MiB per inserted image and 10,485,760 characters per Markdown page.
- Large images are stored in the Rackpad database, so keep routine reference
  images reasonably sized.

## Backups

Admin backups include:

- documentation pages, tree metadata, GitHub sources, file mappings and PDFs
- inline Markdown images
- device image attachments
- labels and notes

Inline images and PDFs are stored as base64 in SQLite and included in logical
and native backups. Allow roughly one third extra space over the original
binary file sizes. Large attachments increase both backup sizes. GitHub
tokens and uncommitted previews are excluded from backups. A logical restore
uploads the entire JSON snapshot and is subject to Rackpad's 20 MiB API body
limit.
Use a [native SQLite snapshot](../INSTALL.md#native-sqlite-snapshots-optional)
and [offline native restore](../INSTALL.md#offline-native-restore) for
installations whose logical backup exceeds that limit.

Before upgrades, download a backup from:

```text
Users -> Backup and release state -> Download backup
```

The seeded demo environment includes example documentation pages and device
images so the workflows are visible immediately after choosing demo data on
first run.
