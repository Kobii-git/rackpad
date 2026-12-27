# Data model and persistence

## Persistence model

Rackpad owns one SQLite database through `better-sqlite3`. `server/db.ts` enables
WAL and foreign keys, bootstraps `schemaVersion`, and applies numbered migrations
inside a transaction. Migrations are forward-only; old binaries are not guaranteed
to understand a newer database.

Major domains are:

- labs, rooms, racks, devices, ports, links, and templates;
- VLAN ranges/VLANs, subnets, DHCP scopes, IP zones, assignments, and services;
- users, sessions, OIDC identities, and per-lab grants;
- discovery records/schedules and import sources/links;
- controller integration connections, encrypted credentials, scopes, and sync
  schedules;
- monitors, SNMP credentials/traps, WiFi topology, and alert settings;
- storage drives, slots, pools/membership, documentation, images, and audit rows;
- immutable hardware-template definitions, per-device physical-layout snapshots,
  stable port bindings, and extended rack geometry.

Images and attachment-like data are stored as bounded base64 data URLs in SQLite.
The database is therefore the complete durable state. The logical JSON backup is
portable. Alert-delivery and Grandstream GWN secrets are redacted. Other controller integration
credentials are preserved only as encrypted ciphertext so connections survive
restore when the same `RACKPAD_SECRET_KEY` is retained.

## Invariants

- A non-admin user reads/writes only labs named by `userLabAccess`; admin bypasses
  lab scope. Grants reference both users and labs with cascading deletion.
- IPAM must prevent duplicate/conflicting ownership and keep assignments, DHCP
  scopes, zones, gateways, VLANs, ports, VMs, and containers in the same lab.
- Storage slots and pool membership cannot cross labs or install one drive twice.
- Devices, ports, and `portLinks` remain canonical inventory. A physical layout
  binds existing stable port IDs to snapshot-owned slot IDs; applying a template
  cannot silently replace, reorder, disconnect, or delete canonical ports.
- Built-in hardware templates are code-owned and immutable. Custom templates are
  global administrator data, while device snapshots remain valid if their source
  template is later changed or deleted.
- Physical faces may carry optional `shape: "round"` on a square 1000-unit
  canvas. Omission keeps rectangular behavior. Template and snapshot validation
  preserves shape through backup/restore without a SQL migration. Older binaries
  may discard this optional JSON metadata when rewriting layouts.
- Multi-row mutations and restore operations should be atomic.
- Direct SQL is parameterized. Dynamic identifiers/fragments must be selected
  from code-controlled allowlists.

## Migration rule

Physical faces also accept optional `skin` (`graphite`, `silver`, `ivory`) and
`rotation` (0/90/180/270). They are validated schema-v1 JSON metadata carried by
templates, device/member snapshots, portable templates and recovery. Missing
fields retain theme colors and zero rotation. Rotation changes presentation and
port anchors inside existing placement geometry; it never reallocates rack U or
columns. Older binaries may discard this metadata when rewriting layouts.

Append a new entry to `SCHEMA_MIGRATIONS` in `server/db.ts` and increment
`CURRENT_SCHEMA_VERSION` in `server/schema-version.ts`; never edit an applied
entry. Test supported legacy upgrade paths and failure atomicity. A new table or
restorable field also requires backup/export, restore ordering, integrity, and
schema-coverage decisions.

## Backup and restore

`server/routes/admin.ts` exports `rackpad-backup-v1` with app and schema versions.
Every application table must appear under `data` or be on the test’s short,
commented exclusion list. `schemaVersion` metadata, ephemeral `userSessions`
and personal `mcpTokens` are excluded, as are machine credentials, drafts and deliveries. Sessions and MCP tokens are deliberately
invalidated on restore.

Restore validates format/integrity, rejects snapshots from a newer schema,
deletes and re-inserts inside one transaction, restores `userLabAccess` only
after users/labs exist, and writes a restore audit row. Older v1 backups without
new optional arrays remain accepted. Portable backups remain sensitive because
they include account password hashes and infrastructure data.

Integration connections and schedules are restorable application data.
Credential ciphertext is preserved without decrypting or exposing it; restore
compatibility depends on retaining the same `RACKPAD_SECRET_KEY`.
Proxmox scheduled and on-demand runs use lab-scoped `auditLog` entries for
history and update `devices.lastSeen` monotonically for uniquely matched hosts
and guests. Inventory writes, timestamp advances, and the successful run audit
entry share one transaction. Logical and native backups already cover both tables.

Hardware templates, device-type defaults, device physical-layout snapshots,
extended device geometry, and nullable shared room-canvas rack coordinates
participate in logical and native backup coverage. Restoring an older logical
backup without this data generates deterministic `legacy-auto-v1` snapshots and
automatic rack positions without changing restored port or link identities.

Rack Studio placement writes use a single lab-authorized action endpoint. Each
action supplies its expected canonical before-state; stale browser-session undo,
redo, and placement attempts are rejected instead of overwriting newer changes.
Schema 49 adds `rack-top` to the persisted `devices.rackMountKind` meaning and an
index on `(rackId, rackMountKind)`. Rack-top rows reuse the existing rack, face,
height, column, and column-span fields, leave U/shelf/side fields empty, and may
not overlap another rack-top column range on the same rack regardless of face.
No row rewrite is required. Because older binaries do not understand this enum
meaning, rollback after placing rack-top equipment requires the pre-upgrade
native backup or volume snapshot.

`portLinks` stores optional inspection metadata (`label`, `visible`) plus a
bounded JSON list of uniquely identified room/face canvas waypoints. Existing
rows migrate to visible with no manual points. Restore rejects duplicate or
occupied cable endpoints and waypoint rooms outside either endpoint lab.
Physical Patch mode still writes the canonical link row;
the metadata does not create a second cabling model. Link create, edit, bulk
edit, and delete authorize both endpoint labs, update endpoint state, and write
their audit entry in the same transaction. Logical backups parse waypoint JSON
and older backups default missing metadata safely.

Schema 50 adds `deviceMonitors.snmpCommunityEnc` and
`oidcIdentities.roleRecheckRequired`. Legacy plaintext communities are encrypted
inside the migration transaction, the plaintext column is cleared, old OIDC
sessions are revoked, and historical trap-source credentials are discarded.
Legacy logical restores apply the same conversion atomically; current snapshots
preserve encrypted values and the role-check marker. Native schema manifests include
both fields. A missing encryption key prevents a plaintext conversion from committing.

Schema 51 adds ordered `deviceStackMembers`, labelled `deviceStackMemberMacs`,
and `ports.stackMemberId`. Members belong to a logical `switch_stack` device or
its descendant type. Ports may reference only members of their own device.
Heights are member sums (empty stacks use 1U), with transactional placement and
reorder validation. Populated stack type/ancestry changes and referenced member
deletion are rejected. Stack layouts are derived from ordered members and canonical ports. Members
retain one shared monitoring identity and may have independent applied snapshots.
Logical/native restores validate all stack metadata and geometry atomically.
The native validator accepts genuine schema-50 snapshots for startup migration,
rejects inconsistent version markers, and retains the security cutoff at 50.
The geometry core accepts an explicit SQLite connection so snapshot validation
never reads the running database.

Schema 52 adds `portLinks.routeMode` and `routeGuides`. Legacy waypointed links
become manual; others become automatic. Guides carry bounded normalized device
positions, entry/exit faces and a declared room within an endpoint lab. Mounted
guide devices use their rack room. Transactional triggers remove references when
a guide device is deleted or leaves its declared room, without deleting cables.
Create/edit/bulk APIs and logical/native backups validate both fields. Inactive
guides and waypoints survive mode changes. Client placement/room mutations
refresh affected guide metadata from the server.

Schema 53 adds personal MCP token hashes and grants; logical/native backups exclude
these ephemeral credentials. MCP proposals are process-local, one-hour, same-user
review/apply drafts with live authorization and inventory revalidation.

Schema 54 adds `deviceStackMemberLayouts`, keyed by immutable member ID with a
cascading member FK. Source-template identity is intentionally not a FK: library
removal must not erase an applied snapshot. Stored schema-v1 resolved layouts,
canonical bindings, status/fingerprint and timestamps participate in logical/native
recovery validation. Older snapshots omit member layouts and keep generic faces.
Preview/apply atomically assigns explicitly selected unassigned ports, creates
approved missing ports and accepts approved member-height changes. Other members'
ports are ineligible. Full member/device/template/port/link inputs enter the stale
fingerprint. Composition namespaces slots by member ID and scales into ordered
member footprints, preserving canonical port/link identities across reorder.
Optional per-face `artworkOrder` uses module-qualified template references and
flattened resolved references; validators reject duplicates and missing references.

Optional per-face `shape: "round"` metadata keeps schema-v1 templates and snapshots
on square 1000-unit canvases. Missing shape retains rectangular rendering. The
existing JSON storage and backup validators retain it without a SQLite migration;
older binaries may discard the field when rewriting layouts.

Schema 55 adds optional six-digit hex `rooms.headerColor` and `racks.headerColor`,
and `devices.labelPosition` (`upper-left` or `upper-right`, default upper-right).
Existing inventory retains theme headers and upper-right names. Lab-authorized
create/edit APIs validate these values; logical and native recovery preserve them.
Older logical backups default missing fields safely, and genuine schema-50–54
native snapshots remain accepted for startup migration. The settings do not
change physical layout snapshots, device geometry, ports, or cable anchors.
Rollback requires the prior image with its paired pre-upgrade database.

Schema 56 adds nullable `deviceServices.networkPort` (integer 1–65535) and
`transportProtocol` (`tcp`/`udp`). Both are null when no network port is recorded.
These document a service endpoint independently of the physical `portId`; they
do not create monitoring or listeners. Logical restore accepts older rows without
these fields and validates new endpoints before replacement. Native validation
checks endpoint integrity and rejects pre-56 markers with the new columns.
Rollback requires the previous image and its matching pre-upgrade database.


Schema 57 adds `deviceMonitors.pendingAlertKind`, `pendingAlertAt` and
`lastAlertAttemptAt`. Kind/time are paired, and attempt time belongs only to a
pending event. Migration initializes all three to null. Logical/native recovery
validates and preserves the state; older backups default it to empty. Any channel
success clears the event and advances `lastAlertAt`; total failure retains it.
New transitions supersede it, unknown observations defer it, and category changes
clear inapplicable events. No historical pending event is inferred at upgrade.

Alert settings include an ntfy topic URL and encrypted `ntfyTokenEnc`.
Administration accepts an omitted/preserve, null/clear or nonempty/replace
write-only `ntfyToken`, returning only `ntfyTokenConfigured`. Portable export and
restore redact ntfy credential fields. Native backups retain ciphertext requiring
the same `RACKPAD_SECRET_KEY`; other notification credential import semantics stay
compatible.

Schema 58 adds nullable JSON `auditLog.labIds` and an entity-history index. Scope
is captured by server audit writers and remains independent of later inventory
moves/deletion. The migration backfills history whose entities still resolve;
already-deleted or unknown subjects remain unscoped and admin-only. Deletion
handlers use synchronous transactions which capture the subject's scope before
cascading writes and commit the deletion event with the mutation. Previously
stored descendant scopes survive unchanged; unknown scopes are never reassigned
when an entity ID is reused.
Logical/native recovery validates and retains scope, including deleted lab IDs;
older logical snapshots backfill only resolvable subjects. Rollback requires the
previous binary/image with its paired pre-upgrade database snapshot.

Schema 59 adds nullable unique `publicReference` fields to devices and cables.
Explicit assignment uses 80 random bits with Bech32m and rpd/rpc prefixes;
references are immutable, do not replace primary keys, and are not backfilled.
Authenticated lookup checks all current subject lab grants. Logical/native
recovery validate canonical type/checksum/uniqueness; assignment/deletion audits
retain the reference. Rollback needs the pre-upgrade database/configuration/key.

Schema 60 adds `roomFloorplans` and `roomFloorplanMarkers`, independent of Rack
Studio and inventory geometry. Explicit backgrounds reference room images;
normalized markers reference one room-owned rack or device. Whole-room revisions
reject stale writes. Inventory room moves/deletion transactionally prune invalid
markers and advance the revision. Background deletion clears the selection while
preserving markers. Logical/native recovery validates ownership and coordinates;
rollback requires the preceding binary and paired pre-upgrade snapshot.

Schema 61 adds four `integrationConnections` health polling/status fields,
`integrationRecordBindings`, `integrationLatestReadings` and
`externalMonitorMappings`. Latest values are bounded to 10,000 per connection;
there is no telemetry history. Stable provider identities bind explicitly to
same-lab inventory. Deletion, rebinding or lab movement disables and detaches
invalid external monitor mappings transactionally. Recovery validates scalar
readings, capabilities, ownership, mapping types and uniqueness before replacing
data, and marks restored readings refresh-required. Missing legacy fields default
to disabled polling (60-second interval) and empty new tables.

Schema 62 appends `integrationConnections.options`, a JSON object defaulting to
`{}`. NUT accepts `allowUnencrypted` and Proxmox accepts
`autoConfirmProxmoxChanges`. Both options require booleans. Routes and
recovery reject other keys. Option changes invalidate outstanding health
and preview completions. Genuine schema-61 snapshots remain valid for migration.

Schema 64 adds `documentationAttachments` as a page-owned PDF table with
cascading deletion. Backups preserve attachment metadata and the bounded
base64 content. Downloads resolve permissions through the parent page's lab.

Schema 63 appends nullable `ports.mtu` (68–65535) and
`ipAssignments.skipDiscovery` (0 by default, enabled only for reserved
addresses). A partial index supports per-lab exclusions. Native restore accepts
older records without either field and validates both when supplied.


Schema 66 adds `proxmoxObservations`. Each row links one VM device to a Proxmox
connection in the same lab and stores the source ID, VMID, guest UID, registration
time, latest successful provider name/node/time, and optional review reason.
Each source guest and VMID can be linked once per lab. Refresh writes only this
table. Removing the device or connection also removes the observation, as does
moving the device out of its lab or changing its type from VM. Logical and native
recovery preserve the row. Native snapshots from schema 65 and earlier migrate
to an empty table. Roll back with the pre-upgrade database or volume snapshot.

Schema 67 adds `proxmoxSyncRecords`. It stores the latest proposed and dismissed
field values and missing timestamp per connection, target lab, and device.
A complete collection can bind a stable provider identity within that scope.
Later complete collections from the same source can mark bound devices missing.
Device deletion, lab movement, type changes, custom type reparenting, and
connection deletion remove the affected records. Logical and native backups
preserve reviews and validate their lab, provider, device type, and field values.
Native validation also requires the review table's keys and scope triggers.
Older snapshots migrate to an empty table.

Proxmox automatic confirmation defaults off. Administrators can opt the
connection's own lab into applying the reviewed fields during scheduled and
on-demand runs. A policy change invalidates an in-flight collection while
preserving existing identity bindings, dismissals and reviews. Automatic
decisions require a previously bound device and fresh complete coverage.
Updates and audit entries share the Proxmox run transaction.

Schema 68 adds nullable `deviceMonitors.observedLinkSpeedMbps`. A linked
SNMP interface monitor records one speed from its most recent poll, timestamped
by `lastCheckAt`. Logical and native backups preserve both fields. Older
snapshots start with no observation, and `ports.speed` remains configured capacity.

Schema 69 adds nullable `dockerImportSources.autoImportHostDeviceId`. Selecting a
same-lab host allows scheduled creation of newly discovered containers. Legacy
sources keep status refresh and leave discovery off. Deleting or moving the host
clears the setting. Docker links reconcile by source and container ID first, then
by a unique provider name when the previous ID is absent. Recreating a container
changes the linked Docker ID while preserving the Rackpad device. Logical and
native backups preserve and validate the host setting.

Schema 71 adds optional JSON filters and network collection settings in
`dockerImportSources.inventoryOptions`. The latest observed addresses and port
mappings are stored in `dockerContainerLinks.networkObservations`. Both backup
paths validate these fields. A Dockhand source references a saved connection
and environment and does not store a second copy of credentials.

Schema 70 adds nullable `dockerContainerLinks.stackKind` and `stackName`.
A successful Docker import or sync stores a validated Compose project or Swarm
stack label on the existing link. Missing containers retain the last group.
Compute renders groups under the existing parent device, scoped to the saved
Docker source. Logical and native backups preserve the pair. Legacy links
upgrade with both fields null and acquire a group from their next observation.

Schema 75 stores one optional `storageSources` reading per device and explicit
`storageDiskMappings` to lab-owned drives. A null mapping suppresses automatic
serial matching. Changing device lab clears its source. Logical restore disables
polling and discards credentials. Drive and pool inventory remain manual.

Schema 78 adds lab-owned `ipv6Prefixes`, `ipv6Addresses`, `ipamObservations`,
`ipamSnapshotMarks` and `ipamExceptions`. IPv4 tables and reports keep their
existing address family. A device move clears its IPv6 addresses and VLAN
moves unlink prefixes. Removing or changing a subnet retires its live DHCP
evidence. Complete per-source snapshots advance a watermark, while partial
observations never imply absence. Observation retention uses the lab's
availability policy and caps each lab at 20,000 records. Exceptions are
manual records keyed by discrepancy. Native and portable backups validate
scope, canonical addresses and evidence. Older databases start empty in
these tables. Roll back with the pre-upgrade database and paired image.

Schema 74 adds lab-owned `documentationSources` and page-owned
`documentationPageMetadata`. Folder, position, tags, type and derived state
are independent of page identity. A source-relative path maps to one page in
the same lab. The Git blob ID and last applied page hash support idempotent
updates and local edit detection. Existing pages retain their IDs and default
to the root. Logical and native restore validate metadata and same-lab mapping.
Tokens and preview plans are transient. Roll back with the pre-upgrade
database and paired image.

Schema 73 adds `logicalCanvasPositions`. Each pin has exactly one unique owner
in `devices`, `vlans` or `wifiSsids`. Its lab follows that record and deletion
cascades. The authenticated canvas routes check lab scope and compare the
expected coordinates before an audited move or reset. Sync and automatic
placement never write pins. Logical and native backups validate ownership and
bounded integer coordinates. Older inventories start with no pins.

Schema 72 adds per-lab `availabilityPolicy`, per-device
`availabilityMaintenance`, ordered `availabilityEvents`, hourly
`monitorAvailability` and `deviceAvailability`, and latest `discoveryPresence`
per lab, CIDR, source and identity. Schedules have a nullable
`neighborInterface`. Inventory triggers emit transitions inside the originating
transaction. Event device IDs survive inventory removal. Rollups cascade
with subjects and moving a device clears its rollups, presence links and
maintenance. Lab deletion cascades all history. Cleanup defaults to 30 days
and is configurable per lab for 1–90 days. Logical restore discards synthetic
rebuild events and pending inventory notifications. Legacy snapshots start
with empty history and retain ICMP schedules.

Schema 79 adds `gwnWireless`, one replaceable set of observed client and radio
data per Grandstream connection. Lab access follows its owner. Changed source
settings clear the snapshot. Pruning uses the lab history window. JSON and
downloadable native backups omit this cache and the GWN secret. Restore
requires entering that secret again and collecting a fresh snapshot.

Schema 77 adds `topologyEvidence` and `topologyExclusions`. Evidence references
a switch port and a same-lab peer with an optional port for FDB observations.
Only an explicit sync of selected credentialed switches collects evidence.
Dismissals suppress the same physical pair across subsequent syncs. Exclusions
follow port IDs. Owner removal cascades and identity changes or cable creation
clear stale suggestions. Confirmation uses the ordinary audited `portLinks`
transaction and records provenance in cable notes. Logical and native backups
validate topology owners. Legacy snapshots start with empty tables.

Schema 76 adds `machineTokens`, `machineObservations`, `machineProposals`,
`machineWebhooks` and `machineDeliveries`. Service token hashes and encrypted
webhook settings are omitted from portable and downloadable native backups.
Drafts and delivery work are authority-bound and also excluded. Restore drops
these records, including when the source is a raw SQLite copy. Historical
observations keep their lab, source, token ID, subject, collection and receipt
times, digests and conflict link. History is pruned by the per-lab availability
policy and a 50,000-row ceiling. Delivery rows cascade with retained events.
