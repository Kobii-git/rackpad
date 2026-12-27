# Proxmox Import

Rackpad can stage a Proxmox node inventory from a JSON file generated on the
Proxmox VE host. The importer is review-first: it shows the node, Linux bridges,
QEMU VMs, LXC containers, virtual NICs, VLAN data, MAC addresses, IPs, CPU,
memory, disks, boot flags, and notes before anything is written.

Nothing is imported until you review the wizard and click `Import selected`.
The Proxmox node does not need to exist in Rackpad first: the wizard can create
it, auto-match an existing host, or let you select the exact existing device the
VMs and containers should live under.

After import, the host's **Compute** tab keeps its capacity, virtual switches,
VMs, and containers together:

![Rackpad Proxmox host Compute tab showing capacity, virtual switches, virtual machines, and containers](./screenshots/device-compute.png)

## What Rackpad Can Import

- Proxmox node as a server device.
- Editable host staging, including host mapping, hostname, display name,
  vendor/model, OS, Proxmox version, kernel, CPU, RAM, and notes before import.
- QEMU VMs as VM device records with parent-host links.
- LXC containers as container device records with parent-host links.
- Workload power state mapped to Rackpad health.
- Proxmox VMID, node name, workload type, template flag, boot flag, uptime, and
  source tags in specs/notes.
- CPU, configured/max memory allocation, storage, disk controller, disk storage,
  and disk notes.
- Linux bridges and OVS-style bridge names as compute bridge records.
- QEMU and LXC network adapters as virtual ports.
- MAC addresses, bridge names, access VLAN tags, trunk VLANs, and virtual NIC
  model/type.
- Management IPs and additional IPAM assignments when matching Rackpad subnets
  exist.
- Host adapters and bridge IPs from the Proxmox node.

## Import with an API token

In **Imports → Integrations**, use the Proxmox VE connection to pull and review
nodes and guests. When the token can read the data, new node imports include
CPU, memory, and the version reported by each Proxmox VE node. New QEMU and LXC imports include CPU,
configured memory, storage, configured OS type, and notes. If IPAM already
documents a reported management address in the lab, Rackpad imports the device
with an empty management IP and reports the address conflict. Reviewed pulls
preserve existing devices. [Proxmox auto-sync](INTEGRATIONS.md#proxmox-run-history-and-last-seen)
records run history and advances Last seen on matched hosts and guests.
Use [Proxmox sync review](INTEGRATIONS.md#proxmox-sync-review) to review
changes or investigate devices flagged missing by a complete sync. Manual
review is the default. Administrators can opt into automatic confirmation of
verified hostname and capacity changes in the connection's own lab.

Where available, check the agent status for QEMU guests and the VMID, tags,
uptime, disk details and interface addresses. Filter Devices by parent host to
review guests. If a guest disappears from a later API pull, the saved inventory
record remains. Review that record manually before retiring it.

Use the on-host JSON collector for runtime-only interfaces, the physical chassis model and host OS
distribution, or to review fields unavailable to the token. For a comparison,
import the same node into separate empty labs and compare each device after
applying the preview.

## Observe a linked QEMU guest

In **Imports → Integrations**, expand **Proxmox observations** on a saved
connection. Enter the VMID, choose **Preview**, review the reported name and node,
then select an existing Rackpad VM in that lab and choose **Bind device**. Lab
readers can see the observations. Lab editors can link, refresh, and unlink them.

This workflow requires Proxmox VE 9.3 or later with a visible cluster or
standalone node ID and a guest UID and registration time. Use a read-only token
with `Sys.Audit` on `/` and `VM.Audit` on the relevant guests, such as a
propagated `PVEAuditor` grant. See the Proxmox documentation for
[cluster IDs](https://pve.proxmox.com/pve-docs/chapter-pvecm.html#guest_identity_cluster_id)
and [guest identities](https://pve.proxmox.com/pve-docs/chapter-vzdump.html#guest_identity).

**Refresh** fetches the guest's current provider name and node. A rename or
move between in-scope nodes can update that observation if the source ID,
VMID, guest UID, and registration time all match. If the source changed, the
VMID points to a different guest, or Proxmox returns incomplete data, Rackpad
keeps the last successful observation and shows the issue. To link a different
guest, unlink the old observation and review a new preview.

Observations leave the canonical Rackpad VM and its host, status, and
configuration under manual control. Logical and native backups preserve the
link and last observation. **Pull inventory** continues to work independently,
including against older Proxmox installations.

## 1. Collect Inventory On The Proxmox Node

Download the collector from Rackpad -> `Imports` -> `Download` in the Proxmox
card, or copy [../scripts/collect-proxmox.sh](../scripts/collect-proxmox.sh) to
the Proxmox node.

Then run it on the Proxmox node:

```bash
chmod +x ./collect-proxmox.sh
sudo ./collect-proxmox.sh --output ./rackpad-proxmox-inventory.json
```

The collector uses local Proxmox and Linux commands only: `pvesh`, `pct`, `ip`,
and `pveversion`. For LXC containers it can fall back to `pct list`,
`pct config`, and `pct status`; for running LXC containers it can also use
`pct exec ... ip -j address show` to collect live IPs. It does not send data
anywhere.

Expected output:

```text
Rackpad Proxmox inventory written to ./rackpad-proxmox-inventory.json
```

The JSON file is safe to inspect before upload, but it may contain internal host
names, IP addresses, MAC addresses, bridge names, VM/container notes, and source
tags.

### Collector Options

```bash
./collect-proxmox.sh --help
./collect-proxmox.sh --node pve01 --output ./rackpad-proxmox-inventory.json
./collect-proxmox.sh --no-guest-network --output ./rackpad-proxmox-inventory.json
./collect-proxmox.sh --no-host-adapters --output ./rackpad-proxmox-inventory.json
```

Use `--no-guest-network` when you only want config-derived IPs and do not want
the collector to ask the QEMU guest agent or run `ip address` inside running LXC
containers.

## 2. Import In Rackpad

1. Open `Imports` in Rackpad.
2. Upload `rackpad-proxmox-inventory.json`.
3. In the host panel, choose where the import should attach:
   - `Auto match or create` to let Rackpad match by node name/FQDN or create a new server.
   - An existing Rackpad device if the node already exists under a different name.
4. Edit the staged host fields if needed:
   - Hostname and display name
   - Manufacturer and model
   - OS and OS version
   - CPU cores and memory
   - Notes or missing info
5. Choose the categories to import:
   - Host record
   - Workloads
   - CPU, RAM, disks, and OS/spec notes
   - IPs
   - Virtual switches/bridges
   - Ports (host adapters and guest NICs)
   - VLANs
6. Review every QEMU VM and LXC container, then fill in anything Proxmox could
   not report.
7. Click `Import selected`.

If `Host record` is checked, Rackpad creates or updates the selected/matched
host record. If `Host record` is unchecked, the selected/matched host is only
used as the parent for VMs, containers, and virtual switches.

### Host networking

The host panel stages collected host and adapter IPv4 addresses. An existing host
keeps its management IP; a new host preselects an address only when one eligible
candidate is unambiguous. Choose the address before importing when several exist.
Addresses need a healthy documented subnet and must not belong to another device;
blocked choices explain the reason. DHCP scopes and static zones keep the normal
IPAM rules. Gateway/DNS and reserved/infrastructure addresses cannot be selected
as normal host management assignments; DHCP candidates must meet the documented
DHCP-zone rules. None leaves an existing management address unchanged.

With **Host record** and **Ports** enabled, select the host adapters to import.
Matching interface names update existing ports without replacing their IDs,
connector choice or cable links. Conflicting MACs or ambiguous names are skipped
and reported. A MAC alone never merges interfaces: bonds and bridges can share it.
Known bridges use virtual ports; an unknown physical connector uses Other. MAC,
speed, MTU, state and reported interface details are retained when available.
With IPs and Ports enabled, eligible IPv4 addresses on selected adapters link to
their ports, including a matching management address. A port can have several
IPAM assignments. Check the import log for skipped addresses.

Reimporting does not delete absent or manual ports. Per-adapter failures are
reported while other selected adapters continue. Disabling IPs preserves management
addresses; disabling Ports prevents host and guest port writes. These host controls
also apply to Hyper-V collector JSON. Retain a consistent backup before importing
into an important inventory; the import is a sequence of reported writes, not an
all-or-nothing batch rollback.

## Review Wizard Checklist

Before importing, check:

- The Proxmox node target is correct: auto-create, auto-match, or manually
  select an existing Rackpad host.
- Workload hostnames are clean and unique.
- LXC containers are expected to import as `container` device types.
- Primary IPs are in Rackpad IPAM subnets if you want assignments created
  automatically.
- Any IP conflict badges are intentional. Rackpad skips conflicting primary IPs
  instead of overwriting existing IPAM assignments.
- Bridge names, MAC addresses, access tags, and trunk VLANs look right.
- RAM values reflect the configured/max allocation. Live memory usage from the
  collection moment is kept as separate review metadata when available.
- The selected category toggles match what you want imported this pass.

## Recommended Import Order

For a clean first import:

1. Create or import VLAN ranges and IPAM subnets first if you already know them.
2. Run the Proxmox collector on the node.
3. Import the host, bridges, workloads, specs, ports, VLANs, and IPs.
4. Open `Compute` to review host/VM/container relationships and bridges.
5. Open `Ports` to review virtual NICs and VLAN mode.
6. Open `IPAM` to review created assignments.

You can rerun the collector later and re-import. Existing devices are matched by
hostname/display name and updated rather than duplicated.

## Notes And Limits

- QEMU guest IPs require the QEMU guest agent to be installed, enabled, and
  reachable from Proxmox.
- LXC live IPs are collected from running containers with `pct exec ... ip -j
  address show`. Stopped containers usually only expose static IPs from their
  config.
- IPs are only written into IPAM when they fall inside an existing Rackpad
  subnet. If a subnet is missing, create it first or keep the IP in the staged
  notes.
- VLAN ranges such as `1-4094` are recorded in port notes but are not expanded
  into thousands of VLAN records. Discrete VLAN IDs are imported.
- Existing host, VM, and container devices are matched by hostname/display name
  and updated rather than duplicated. The host selector can override the
  automatic host match when your Rackpad record uses a different name.
- The collector targets one Proxmox node at a time. Run it once per node when
  you want to stage a whole cluster.

## Troubleshooting

### `pvesh` is missing

Run the script on a Proxmox VE node. The collector depends on local Proxmox
commands and is not meant to run from your desktop.

### QEMU VMs have no guest IPs

Install and enable the QEMU guest agent in the VM, enable the guest agent option
in Proxmox, then rerun the collector. You can also type the primary IP manually
in the import wizard before importing.

### LXC containers have no live IPs

Stopped containers usually do not expose live interface data. Start the
container and rerun the collector, or keep the IP from the container config if
it is static.

### The node name does not match

Pass the Proxmox node name explicitly:

```bash
sudo ./collect-proxmox.sh --node pve01 --output ./rackpad-proxmox-inventory.json
```
