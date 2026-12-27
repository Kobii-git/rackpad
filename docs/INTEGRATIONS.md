# Controller integrations

Rackpad can connect directly to Proxmox VE, UniFi Network, TP-Link Omada,
Grandstream GWN, OPNsense, and Dockhand and pull live inventory over their HTTP APIs: devices,
VLANs, networks/subnets, DHCP ranges, and containers. Manual pulls stay
review-first. They produce a diff against the active lab. Imported inventory
changes only when an administrator applies it. Read-only observations such
as GWN wireless clients can refresh during preview. Opt-in schedules write automatically
without a per-run review.

![Rackpad Integrations workspace with provider tiles, a disabled credential-free UniFi example, sync scope, and an expanded UTC schedule](./screenshots/integrations.png)

The panel lives on the **Integrations** tab of the Imports page (the
existing collector and Docker imports keep their own **Imports** tab).
Adding a connection is a three-step flow: enter the URL and credentials,
click **Test & discover** to prove them and list what the controller offers,
then tick the sites (UniFi/Omada/GWN), cluster nodes (Proxmox), or environments
(Dockhand) to pull from — leaving everything unticked uses the provider's
default. Each provider shows its own pull checkboxes (for example Proxmox
"SDN VLANs" versus Omada "LAN VLANs") with hover text explaining exactly
what each brings in; Proxmox SDN VLANs live on the host overlay fabric and
may not correspond to your physical switch VLANs, which is why they are
labeled and described separately. Pulling inventory opens a preview dialog
with one tab per object type (VLANs, subnets, DHCP, devices) so large
controllers stay reviewable.

## External health and device bindings

**External health** keeps the last provider reading visible when it expires or
a collection fails. Use **Refresh** to get current readings before binding a
provider record or creating an external monitor. Existing monitors report
unknown while their readings are unavailable.

After a connection points to a different source, a provider record ID may be
reused. If Imports reports a conflict, open **External health** and review the
prior binding. Unbind it to allow a new import, or refresh and explicitly bind
the new record to an existing device. Unbinding preserves the local device.

## Requirements

- `RACKPAD_SECRET_KEY` must be set on the server before connections can be
  saved. Credentials are encrypted at rest with AES-256-GCM using the same
  key that protects SNMPv3 credentials (`openssl rand -hex 32` generates a
  good value). Rotating the key invalidates stored secrets — re-enter them
  after a change.
- The Rackpad server (or container) must be able to reach the controller on
  the LAN. Requests are DNS-pinned and refuse loopback, link-local, and other
  reserved destinations, the same policy as HTTP monitors.
- Self-signed controllers work: untick **Verify TLS certificate** on the
  connection. Prefer installing a trusted certificate where you can.
- When editing a connection with a stored credential, enter the credential
  again to change its URL, turn off certificate verification, or enable
  unencrypted NUT transport. **Test & discover** applies the same rule. Other
  settings can be edited while retaining the stored credential.

## Per-provider setup

### Proxmox VE

1. Create an API token: Datacenter → Permissions → API Tokens, e.g.
   `rackpad@pam!inventory` with **Privilege Separation** enabled.
2. Grant the backing user `rackpad@pam` read access at `/` with role
   `PVEAuditor` and propagation enabled. Then add an API Token Permission
   for `rackpad@pam!inventory` with the same path, role, and propagation.
   With Privilege Separation enabled, effective access is the intersection
   of the user and token permissions. A token cannot exceed its user’s rights.
   Missing permissions may yield empty VM lists; Rackpad warns when a pull sees no guests.
3. In Rackpad, add a Proxmox VE connection with the URL
   (`https://pve.example:8006`), the token ID (`rackpad@pam!inventory`), and
   the token secret.

- **Test** reports the version, cluster name, node list, and workload counts.
- **Pull inventory** previews bridge/VLAN-interface subnets and Proxmox SDN
  vnets/subnets (including SDN DHCP ranges) for IPAM, plus a read-only list
  of nodes, VMs, containers, and bridges — and the Import tab carries the
  whole stack from the host down: nodes as server devices, bridges as
  virtual switches on them, and QEMU/LXC guests as virtual devices under
  their node with NICs, MACs, VLAN tags, virtual switch links, and IPs
  (from the guest agent or container interfaces). Templates are skipped,
  and OVS setups work: bridges are derived from their member ports when
  the node does not list the OVSBridge rows themselves.
  Host API imports also stage the node's IPv4 management address and actual
  network interfaces, including physical ports and virtual bridge/bond/VLAN
  interfaces. The default-gateway interface is preferred, then active interfaces
  and a stable name order. Missing MAC/speed/link metadata stays unknown; the
  API does not guarantee the collector's complete live hardware data. Synthetic
  OVS bridges remain virtual switches and do not invent host adapter ports.
  Physical Ethernet ports start as RJ45; review their connector media in inventory
  when the API does not identify it.
  Where available, the preview shows QEMU agent status. Device imports retain
  reported MTU and multiple eligible IPv4 addresses per interface. Review
  address conflicts in the import result and filter guests by host in Devices.
  Guests missing from a later pull remain in inventory.
  Reviewed pulls preserve existing devices, connector choices, port IDs and
  cables. Scheduled runs can update four fields when an administrator enables
  [automatic confirmation](#proxmox-sync-review). API permission failures
  remain visible in the preview.
  The offline `collect-proxmox.sh` upload on the Imports tab remains for
  hosts Rackpad cannot reach.

### UniFi Network

Two auth options:

- **API key** (recommended, UniFi OS consoles / Network 9+): create a key
  under Settings → Control Plane → Integrations, and use the console URL
  (`https://unifi.example`). Networks/VLANs over this API need Network 10+;
  on 9.x Rackpad imports devices and tells you to use username/password for
  networks.
- **Username / password**: a local view-only admin works against both UniFi
  OS consoles and classic self-hosted controllers (`https://host:8443`).
  Rackpad detects the flavor automatically and only issues read-only calls.

Pulls map corporate/VLAN-only networks to VLANs and subnets, DHCP server
ranges to preview-only scopes, and list switches, APs, and gateways with
model, MAC, IP, state, and firmware. WAN and VPN networks are excluded from
IPAM. **Test & discover** lists the console's sites; tick one or more to
pull from (default: the first site).

### Grandstream GWN

Use [API Developer Mode](https://documentation.grandstream.com/knowledge-base/gwn-management-platforms-user-guide/)
on a controller account with access to the intended networks. Enter its
regional HTTPS origin, app ID as client ID and secret key as client secret.
Use an account with the least available permissions. The provider requires
certificate verification and rejects redirects. The vendor's OAuth GET
includes the client secret in the query string. Avoid URL logging on any
proxy under your control.

1. Test and discover networks. Choose up to 25 networks. Leaving the list
   empty uses the first network returned. The connection test identifies
   the controller host, the first selected network and AP firmware when available.
   If a network disappears, use **Test & discover** to select a replacement.
   Saved schedules and previews stop until every saved selection is available.
2. Preview VLAN IDs reported for SSIDs and clients, AP inventory and SSIDs.
   Review and apply inventory changes or configure an opt-in merge schedule.
   GWN reports numbers only, so existing VLAN names are preserved in both
   sync modes.
3. With SSIDs enabled, open **WiFi** to see the latest successful observation
   of clients, their APs, IPs, SSIDs and channels. A successful empty list
   clears old associations. A failed refresh retains the previous timestamp
   and snapshot until the lab's history window expires. Observations stay
   with the connection's lab. Include that lab among schedule targets to
   refresh them automatically. Manual WiFi associations stay independent.

The [GWN API](https://doc.grandstream.dev/GWN-API/EN/) calls are limited to
OAuth and the v1.0.0 network, AP, SSID and client list operations. A run
allows 30 seconds, 100 requests and 16 MiB in total, with at most 2 MiB per
response and 50 pages per list. Select networks with at most 5,000 clients,
500 APs and 200 SSIDs in total. Larger inventories fail before applying
changes and keep the previous snapshot. The list operations do not supply
authoritative gateway interfaces,
lease expiry or static reservations. Use the separate DHCP observation
[API](MACHINE_API.md) or [JSON import](NETWORKS_IPAM.md#import-dhcp-and-dns-observations)
for those lease and reservation records.
A wireless association alone never claims an IP address or creates a lease.

### TP-Link Omada

1. Controller v5.15+ (software controller or OC300; the OC200 does not
   support the Open API).
2. Create an Open API client: Global View → Settings → Platform Integration →
   Open API → Add New App, mode **Client Credentials**, role **Viewer**.
3. Add the connection with the controller URL (`https://omada.example:8043`),
   the Client ID, and the Client Secret. The `omadacId` is discovered
   automatically.

Pulls map LAN networks/interfaces to VLANs and subnets, DHCP server ranges
to preview-only scopes, and list switches, gateways, and APs for every
selected site (**Test & discover** lists them; default: the first site).
If a controller build returns nothing from the per-site device endpoint,
Rackpad falls back to the controller-wide device list and says so in the
preview warnings.

### OPNsense

1. Create an API key: System → Access → Users → (user) → API keys. A
   dedicated user with only the relevant read privileges (or Viewer-style
   access) is recommended.
2. Add the connection with the firewall URL and the key/secret pair.

Pulls map VLAN definitions and interface IPv4 networks to VLANs and
subnets, and Kea DHCPv4 pools plus Dnsmasq ranges to preview-only scopes.
When the firewall reports a VLAN id for a subnet Rackpad already tracks
without a VLAN link, the preview offers the association and merge applies
it — existing subnets get connected to their VLANs instead of staying
orphaned. Legacy ISC
dhcpd does not expose its ranges over the API — Rackpad warns instead of
silently omitting them. Both pre- and post-25.7 API URL casings are handled.

### Dockhand

1. Dockhand v1.0.25+ with authentication enabled. Generate an API token on
   your profile page (Profile → API tokens → Generate API token; local users
   re-enter their password).
2. Add the connection with the Dockhand URL (`http://dockhand.example:3000`
   by default — Dockhand usually sits behind a reverse proxy if you use
   HTTPS) and the `dh_...` token as the API key.
3. **Test & discover** lists the Docker environments; tick the ones to
   pull from (default: all of them).

Pulls list each Docker environment as a host (online state, running/total
containers, stacks), every container (image, IP, state/health, compose
stack), and Docker networks with their drivers and subnets. Container
plumbing is deliberately kept out of IPAM — Docker networks appear as
read-only previews only. Offline environments are skipped with a warning
rather than reported as empty. On the free edition any valid token has admin
scope, so treat Dockhand tokens with the same care as the other credentials.

## Mixed environments (Omada/UniFi + OPNsense)

When VLANs live on the switching controller but networks terminate at the
firewall, use the per-connection pull toggles so each source owns what it
terminates:

- Switch controller connection: keep the VLAN checkbox on, subnets/DHCP off.
- OPNsense connection: keep subnets and DHCP on, VLANs off.

The preview reconciles both sources against IPAM by VLAN id and CIDR, so the
same VLAN or subnet reported by two controllers never creates duplicates, and
skipped record kinds are called out in the preview warnings.

## What runs automatically vs. manually

- **Automatic (background):** connection status. Every
  `INTEGRATION_STATUS_SYNC_INTERVAL_MS` (default 5 minutes, `0` disables)
  Rackpad re-runs each enabled connection's lightweight test call and updates
  the status badge, product/version summary, and last error on the
  Integrations panel. Disabled connections are skipped. [Docker / Portainer
  inventory sync](DOCKER_IMPORT.md#scheduled-sync) has its own loop
  (`DOCKER_STATUS_SYNC_INTERVAL_MS`) with per-source opt-in for new containers.
- **Automatic (opt-in): scheduled inventory sync.** See below.
- **Manual (default):** inventory. Pulling VLANs, subnets, DHCP ranges, and
  device previews — and applying them to IPAM — is a human action behind the
  review diff unless an administrator explicitly schedules a connection.

## Scheduled auto-sync (opt-in)

Each connection carries its own **Auto-sync** section (expand it with the
Auto-sync button on the connection row), structured as what to sync → when
to sync → where to sync to: the connection's pull toggles (editable inline),
its schedules, and each schedule's target-labs multi-select. Auto-sync is
off by default and only administrators can configure it, because scheduled
runs write without a per-run review.

- **Multiple schedules per connection:** each connection can have any number
  of named schedules, each with its own cadence, mode, and target labs — for
  example a nightly merge into a production lab plus an hourly skip-mode sync
  into a staging lab, both fed by the same controller.
- **Schedule:** pick a basic preset (every 15/30 minutes, hourly, every
  6 hours, daily, weekly) or switch to **Custom cron (advanced)** for a
  five-field cron expression (`minute hour day-of-month month day-of-week`).
  Cron expressions use UTC. The scheduler
  ticks once a minute and catches up runs missed by short stalls.
- **Mode** — the same two non-destructive modes are available in the preview
  dialog and schedules:
  - **Merge** adds missing network records only.
  - **Skip** adds and updates network records but skips deletions.
  Mirror is intentionally unavailable until Rackpad can track record provenance
  per connection without risking manual or other-controller inventory.
- **Target labs:** a checkbox multi-select. One schedule can populate
  several labs with the same controller data; the default is the
  connection's own lab. The same per-connection pull toggles apply, and
  when the connection's device or SSID pulls are enabled, scheduled runs
  also import new devices and SSIDs in either mode. Proxmox auto-sync
  advances Last seen for verified matches as described below.
- **Errors and retries:** the schedule shows the latest run status and
  diagnostic. Consecutive failures back off exponentially (5m, 10m,
  20m, ... capped at 6 hours) per schedule, runs are strictly sequential,
  and overlapping ticks are skipped, so a dead or slow controller cannot
  pile up work or hammer the network. Saving a schedule again clears its
  backoff, and **Run now** executes it immediately for testing.

### Proxmox run history and Last seen

In **Audit**, select `integration.proxmox.sync.run` in the action filter.
Each completed Proxmox auto-sync records the schedule, trigger, result, and
counts per target lab, including successful runs with zero inventory changes.
Collection warnings are counted. Failures record the stage and retry delay.
The latest result also appears under **Auto-sync** on the connection.

Both preset schedules and custom cron expressions use this history. For an
external cron job, use the same authenticated administrator endpoint as
**Run now** (`POST /api/integrations/schedules/{id}/run`). Audit identifies
these runs as on demand and records the authenticated user.

An existing host or guest uniquely matched in a target lab advances its
**Last seen** when Proxmox returns it. This includes a stopped guest that
appears in the inventory. The host and guest pull switches still apply.
Guests with a verified Proxmox identity can still match after a rename or move
between nodes. Other guests must resolve to their recorded host. Missing or
ambiguous records keep their previous timestamp. An older collection cannot
replace a newer timestamp.

### Proxmox sync review

Open **Proxmox sync review** on the saved connection in **Imports → Integrations**.
An administrator can compare Rackpad and Proxmox values for the hostname, CPU
cores, memory, and storage of a matched host or guest. **Apply changes** updates
the listed fields and writes an Audit entry. **Dismiss** keeps the Rackpad values
and suppresses that same proposal on later runs. Refresh after an external cron
run to load the latest reviews.

**Manual** is the default. To let future runs apply verified changes, an
administrator can check **Automatically apply verified changes during future
syncs in this lab** and select **Save changes**. The choice applies to all
scheduled and **Run now** jobs on this connection, in either network sync
mode, for the connection's own lab. Other target labs retain manual review.
Only administrators can edit the connection while this option is enabled.
Clear the checkbox and save to restore manual confirmation. Saving the
setting leaves existing proposals, dismissals and missing flags intact.

A first complete collection binds the device identity. A later complete
collection can confirm changes to hostname, CPU cores, memory and storage
for that same identity. Rackpad leaves new, returning, disputed or ambiguous
matches for review. It also skips automatic confirmation when a reviewed
field changed during collection, another Proxmox connection has a binding
for the device, or a saved VM observation conflicts with the match.
A dismissed proposal stays dismissed while the values match. An incomplete
collection cannot clear a previous dismissal or a missing flag. A returning
device needs a complete observation before later runs may apply edits automatically.
Neither mode removes missing devices or changes notes, ports or cables.

Filter **Audit** by `integration.proxmox.sync.policy` for setting changes
or `integration.proxmox.sync.auto-apply` for each device's previous and new
values. The run summary counts automatic updates. A write or audit failure
rolls the entire inventory run back and records the retry delay.

A complete sync establishes the identities of devices tracked by that
connection. A later successful, complete sync can flag a tracked device
**Missing**. Absence detection requires Proxmox VE 9.3 or later, a stable source
identity, online cluster members, consistent inventory, and sufficient read
permissions. An incomplete run can update positively matched devices and skips
new missing flags. A guest that moves outside the selected nodes or becomes a
template remains present in the cluster. A confirmed reappearance clears the
flag. Use the linked device record to review it and, if appropriate, delete it
manually in **Devices**.

## Device and WiFi import

Controllers that manage physical gear (UniFi, Omada, GWN, OPNsense) can import
those devices as real Rackpad device records — visible in **Devices** — not
just as read-only previews:

- **What comes in:** switches, gateways/routers, and access points from
  UniFi and Omada — each behind its own pull checkbox, so you can import
  just switches, just APs, or any mix — the OPNsense firewall itself, and
  from Proxmox the whole stack from the host down: the selected nodes as
  server devices plus their QEMU VMs and LXC containers (Hosts and
  VMs & containers checkboxes) with their NICs, MACs, VLAN tags, virtual
  switch links, and IPs. Model, MAC, IP, serial, firmware, and online
  status are captured when the controller reports them, and every MAC is
  stored in canonical uppercase colon-separated form regardless of how
  the controller writes it.
- **Switch ports with VLAN behavior:** the full port list comes in (name,
  RJ45/SFP/SFP+ media type, speed, link state), and when the controller
  exposes per-port VLAN configuration it is mapped onto Rackpad's port
  model: access ports get their untagged VLAN link, trunks get the list
  of VLANs carried on them (`allowedVlanIds`). UniFi resolves port
  profiles and per-port overrides ("native" → access, "all" → trunk
  carrying every site VLAN, "customize" → trunk with the explicit tagged
  list); Omada reads the port PVID and treats the built-in "All" profile
  as a trunk. VLAN links resolve against the lab’s default-segment VLANs by number, so
  apply the network preview first if the VLANs are new.
- **Placement:** imported physical devices land unracked ("loose gear")
  so nothing guesses at physical location — rack them afterwards from the
  Devices page. VMs and containers are created as virtual devices
  attached under their host, with each virtual NIC landing on its host's
  virtual switch.
- **Merge-only matching:** canonical MAC address is authoritative. Same-name
  records with different valid MACs remain distinct, while MAC-less guests are
  scoped by parent host, device type, and name. Hostname/display-name fallback
  is used only when both source and Rackpad candidates are unambiguous, so a
  unique manually entered device without a MAC remains protected. Existing
  devices are never modified.
- **Conflicts and dependencies:** the **Import** tab keeps every source record
  visible. Records that lack enough identity, or whose host is missing or
  ambiguous, are marked **Needs attention** and cannot be selected. Selecting a
  VM, container, or virtual switch also selects its new host; deselecting a host
  deselects those dependents. Apply rechecks current inventory, reports every
  record skipped after preview, and asks the user to pull again after resolving
  the listed reasons.
- **IP assignments:** when an imported device reports an IP
  that falls inside a subnet the lab already tracks, the import links it
  as an IP assignment on that subnet — so pulling networks first and
  devices second leaves switches, ports, VLANs, subnets, and addresses
  interconnected instead of sitting side by side. Existing assignments on
  an address are never touched. Matched manual devices are left unchanged,
  including their fields and IP assignments.
- **WiFi:** enabling the SSID pull creates a WiFi controller record for the
  connection, imports SSIDs (linked to VLANs when the ids match), and links
  imported access points to that controller.
- Imports are audited as `integration.sync.device.create`,
  `integration.sync.wifi.ssid.create`, and
  `integration.sync.wifi.controller.create`.

## Safety model

- Preview/apply reuses the SNMP inventory sync engine, but integration applies
  never delete records. **Merge** creates missing records; **Skip** may create
  or update network records but never deletes. Existing devices remain
  untouched in both modes.
- Controller DHCP scopes are preview-only in the integration workflow.
- Applying requires an administrator; editors can save connections, test, and
  preview. Viewers are read-only.
- Manual previews and device snapshots are represented by short-lived,
  single-use server tokens scoped to the user, connection, lab, and connection
  configuration. Device imports accept only provider record IDs marked for
  creation in that exact server-issued preview; already tracked and conflicted
  records cannot be submitted, and the browser cannot supply an authoritative
  inventory payload.
- Mutating syncs are serialized per connection. A concurrent manual apply gets
  `409 INTEGRATION_SYNC_BUSY`; a scheduled overlap is skipped without counting
  as a failure.
- All applies are written to the audit log as `integration.sync.*` entries.
- API responses are never trusted blindly: secrets never leave the server,
  list endpoints stop after 100 pages or 10,000 records, responses are capped at
  8 MiB, and connection URLs cannot carry embedded credentials. Redirects are
  limited to three same-origin hops and every hop is DNS-resolved and pinned
  again.

## Backup and recovery

Portable JSON backups include integration connections and schedules. For GWN,
both JSON and downloadable native snapshots omit the secret and transient
wireless observations. Enter the secret again after restore. Other stored
controller credentials remain encrypted ciphertext in the backup, so protect the
file as sensitive data and retain the matching `RACKPAD_SECRET_KEY`. Restore
loads labs before connections and connections before schedules. Before upgrading
across integration migrations, create and validate a native snapshot; rollback
requires restoring that pre-upgrade snapshot before starting the older image.
