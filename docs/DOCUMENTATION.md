# Documentation And Images

Rackpad includes a Markdown documentation workspace for runbooks, notes, and
reference material, plus image attachments on individual device pages.

## Markdown Documentation

Open Rackpad -> `Docs`.

You can:

- Create one documentation page per runbook, room, rack, service, or procedure.
- Search documentation by title or content.
- Edit Markdown and preview the rendered page side by side.
- Insert PNG, JPEG, WebP, or GIF images directly into the page.

Images inserted into Markdown are stored as data URLs in the documentation page.
Use them for diagrams, rack photos, room references, screenshots, or small
how-to images.

## PDF attachments

Open a saved Docs page and choose **Attach PDF**. Each file can be up to
6 MB. Anyone with read access to the page's lab can download its PDFs. A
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
- Maximum size: 6 MB per image.
- Large images are stored in the Rackpad database, so keep routine reference
  images reasonably sized.

## Backups

Admin backups include:

- documentation pages and their PDF attachments
- inline Markdown images
- device image attachments
- labels and notes

PDF contents are included in logical and native backups. A logical restore
uploads the entire JSON snapshot and is subject to Rackpad's 20 MiB API body
limit. Base64 representation increases the size of PDF data in JSON.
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
