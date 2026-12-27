# Discovery

Rackpad discovery scans a CIDR from the Rackpad server, records reachable hosts
in a review inbox, and lets you decide which rows become inventory devices. It
does not auto-import scheduled scan results.

## Manual scans

Open `Discovery` and choose one of these targets:

- an IPAM subnet
- all IPAM subnets
- a manually entered CIDR

By default, Rackpad uses ICMP reachability and best-effort enrichment from reverse DNS,
neighbor tables, `arp-scan`, or `nmap` when those are available in the runtime.
Gateway, DNS, reserved, infrastructure, imported, and dismissed rows are kept
out of the normal active queue where possible.

## Passive ARP on Linux

An administrator can select one IPv4 subnet configured in the active lab and
enter the **Passive ARP interface** for a manual scan or a schedule. Use the
interface name visible inside Rackpad, for example `eth0.42` for a VLAN
subinterface. The selected CIDR must be inside that interface's IPv4 network.
Leave this field blank for standard ICMP discovery. `DISCOVERY_MAC_SCAN_MODE=off`
disables passive ARP.

Passive mode reads complete Ethernet entries from `/proc/net/arp` only. It
sends no ICMP, ARP or DNS requests and requires no privilege or network
configuration changes. A container sees its own network namespace. The cache
can be stale or incomplete, especially in a bridged container. A cache entry
is evidence of recent presence, not an availability check. An unavailable
interface or incomplete read fails the scan without switching to active probes.

Open **Monitoring → Availability history** for observed IP, MAC, subnet VLAN,
known Wi-Fi association, source and first/last observation times. A unique MAC
identifies address changes within the same lab, subnet and source. Otherwise
the IP identifies a snapshot row. Only same-lab inventory can supply a device
link. Two complete scans without a prior address produce a disappearance
event. Repeated misses produce no further events until the host returns.
Reserved exclusions and technical addresses do not generate absence events.
The inbox still requires review before import.

The authenticated scan and schedule APIs accept optional `neighborInterface`.
For example, add `"neighborInterface": "eth0.42"` to the body with `labId` and
`cidr`. See [availability history](./SERVICES_AND_ALERTS.md#availability-history)
for the read API, retention and notifications.

## Excluding a reserved address

In **Networks**, open the subnet and choose **Allocate**. Select **Reserved**,
enter the IPv4 address, enable **Skip Discovery** and save. You can also change
this preference on an existing reserved address. It starts off by default.
Manual and scheduled Discovery in that lab omit the address, including when
the selected CIDR overlaps the subnet. Rackpad skips whole-range MAC collection
for affected blocks, so other hosts there may have less MAC information.
The setting leaves monitoring, integrations and existing results unchanged.

## Scheduled scans

Scheduled scans keep selected CIDRs refreshed without an external cron job.

From the `Scheduled scans` panel you can:

- add one schedule for an IPAM subnet or manual CIDR
- set the interval in minutes
- enable or pause the schedule
- run the schedule immediately
- delete the schedule

Schedules are per lab. They reuse the same scan path as manual discovery and
write results to the normal review inbox. They do not automatically import,
link, or delete devices.

Manual and scheduled scans share one bounded queue. Rackpad runs two scans
globally and one per lab by default, with up to 32 waiting jobs. Override these
limits with `DISCOVERY_SCAN_MAX_ACTIVE`,
`DISCOVERY_SCAN_MAX_ACTIVE_PER_LAB`, and `DISCOVERY_SCAN_MAX_QUEUED`. A full
queue returns HTTP 429 instead of starting unbounded subprocesses.

## Current scan limits

Manual and scheduled scans handle `/24` and smaller CIDRs directly. Larger
CIDRs are expanded into `/24` chunks, up to 16 chunks per run, so `/20` is the
largest accepted discovery range. Rackpad checks usable hosts in the
original accepted CIDR except for addresses excluded in that lab. Split anything larger into smaller scheduled or manual
scans.

Rackpad does not currently provide a long-lived discovery API token for external
schedulers. Use the built-in schedule list for this workflow.

## Docker, LXC, and MAC visibility

ICMP reachability can work even when MAC addresses are unavailable. MAC capture
depends on where Rackpad runs:

- Docker bridge networking may hide local layer-2 data.
- Docker Desktop, VPNs, and routed VLANs often prevent ARP/MAC collection.
- Docker-in-Proxmox deployments may need host networking and Linux
  capabilities for ARP-style tools. The first-party native LXC path instead
  starts with neighbor-only safe mode and requires an explicit, preflighted
  advanced-mode opt-in.

If scans find reachable hosts but no MAC addresses, review the deployment
guides:

- [Discovery deployment](./DISCOVERY_DEPLOYMENT.md)
- [Docker network discovery](./DOCKER_DISCOVERY.md)
- [Proxmox native LXC operations](./PROXMOX_NATIVE_LXC.md)

## Backup and restore

Admin backups include scheduled discovery scans. Restoring a backup restores the
schedule list along with the normal discovery inbox and inventory data.
