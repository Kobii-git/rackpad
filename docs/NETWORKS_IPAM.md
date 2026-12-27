# Networks, VLANs, DHCP, and IPAM

Rackpad's Networks workspace is the shortest path for documenting common
homelab network layouts. It can create a VLAN, subnet, gateway/DNS records,
DHCP pool, and IP zones together, or it can document an untagged subnet without
forcing a VLAN record.

## Screenshots

### Consolidated Networks workspace

![Rackpad Networks workspace showing VLAN, subnet, gateway, DNS, DHCP, zone, and assignment context](./screenshots/networks.png)

### Duplicate MAC review

![Rackpad device review showing an unresolved cloned-VM MAC group and an explicitly ignored host-shared container group](./screenshots/devices-duplicate-macs.png)

### Management-IP mismatch review

![Rackpad device review showing an unmanaged environment sensor whose management IP differs from its recorded assignment](./screenshots/devices-ip-mismatches.png)

## Network segments

Name separate Layer 2 access networks under **Networks → Network segments**.
Select the segment when adding a tagged network or editing a VLAN. Each segment
can use the same VLAN numbers independently. Use the segment filter to browse
the associated VLANs and subnets. Select more segments to include them, then
remove individual choices or select **All segments**. Each column in **All VLANs**
also has a filter. Choose **Add network → VLAN only** to record a VLAN before
assigning a subnet.

In **Devices**, combine hosts, statuses and device types. Choices within a filter
are alternatives. A device must match each active filter. **Ports** lists assigned
addresses and the selected port's properties link each address to its subnet.

Existing VLANs and VLANs created by unscoped imports or range allocation use the
default segment. VLAN ranges plan capacity for the default segment. SNMP and
controller sync leave manually assigned VLANs and subnets in named segments
alone. Move a segment's VLANs before deleting the segment.

IPv4 CIDRs must still be unique and non-overlapping within each lab. Moving a
VLAN preserves its existing subnet and interface links.

## IPv6 and reconciliation

Open **Networks → IPv6 · DHCP · DNS review**. Use **New subnet** to name a
prefix and optionally link a VLAN in the same lab. **Assign IP** accepts
multiple unicast addresses per device. The device's **Network** tab lists
them alongside IPv4 addresses. Addresses are displayed in compressed form
with their scope. An optional hostname overrides the device name for DNS
matching. Remove addresses before deleting their prefix.

Prefixes cannot overlap within a lab. Address uniqueness is also lab-wide,
including link-local addresses. Use separate labs for reused link-local
addresses. Zone suffixes such as `%eth0` are unsupported. Existing IPv4
reports, management addresses, allocation pools and discovery targets
stay IPv4-only.

### Import DHCP and DNS observations

As a lab editor, export a snapshot from a DHCP controller or DNS zone and
paste the JSON under **Import**. Pick a stable, distinct `source` for each
feed. Rackpad prefixes pasted sources with `manual:` and stores no source
credentials. It never writes back to DHCP or DNS. Use the subnet list
beside the editor to replace `subnet_id` with a Rackpad IPv4 subnet or
IPv6 prefix ID. Replace the example timestamp with the actual collection
time including the UTC offset.

```json
{
  "source": "office-zone",
  "observedAt": "2026-01-14T12:00:00Z",
  "records": [
    { "kind": "dhcp.lease", "subjectId": "subnet_id",
      "value": { "ipAddress": "192.0.2.10", "macAddress": "02:00:00:00:00:10",
        "hostname": "host.example", "state": "bound", "expiresAt": "2026-01-14T14:00:00Z" } },
    { "kind": "dhcp.reservation", "subjectId": "subnet_id",
      "value": { "ipAddress": "192.0.2.10", "macAddress": "02:00:00:00:00:10" } },
    { "kind": "dns.record", "value": { "type": "A", "name": "host.example", "value": "192.0.2.10" } },
    { "kind": "dns.record", "value": { "type": "AAAA", "name": "host.example", "value": "2001:db8::10" } },
    { "kind": "dns.record", "value": { "type": "CNAME", "name": "app.example", "value": "host.example" } },
    { "kind": "dns.record", "value": { "type": "PTR", "name": "10.2.0.192.in-addr.arpa", "value": "host.example" } }
  ]
}
```

Both DHCP kinds require an IP and a unicast MAC. Include optional
`vlanNumber` (1–4094) and `ssid` when the source supplies them. Review
lists current leases without reservations and reservations without active
leases by subnet, address and MAC. A missing counterpart indicates a gap
in the imported data and may be expected. [Service token](MACHINE_API.md)
observations appear with the prefix `machine:` and are always partial.

Lease state defaults to
`active`. Supported states also include `bound`, `offered`, `expired`,
`released`, `declined` and `reserved`. Use a reverse DNS owner in
`in-addr.arpa` or `ip6.arpa` for PTR records. Alias chains must resolve
within the same feed. A cycle or a chain beyond 15 hops is flagged as a
conflict. For a target with more than four addresses, the alias has one
summary row and the A or AAAA records show individual addresses.

Imports are additive by default. For a **complete** DNS zone, add
`"completeDns": true` to retire absent DNS entries for that source. For a
**complete** lease collection add `"authoritativeSubnetIds": ["subnet_id"]`.
Missing leases in those subnets are retired even if `records` is empty.
Reservations are independent. Complete IPv4 lease snapshots contribute
to presence history, with technical addresses and discovery exclusions
filtered out. Presence events use the inventory subnet's VLAN and the
device's documented WiFi association. Reported VLANs and SSIDs stay in
the reconciliation table. Two consecutive misses are needed for a disappearance.
Never mark individual pages of a larger export as complete.

Each import allows up to 2,000 records, 100 complete subnets and 2 MiB.
The observation time must be within the lab retention window and at most
five minutes ahead. An invalid row or older conflicting import rejects the
whole batch. Replaying a snapshot at the same timestamp does not create
another revision or count another miss. A later identical reading advances
last seen. Changed leases and reservations keep their previous values
under **History**. The lab history policy defaults to 30 days. Each lab
retains up to 20,000 observations and 2,000 complete snapshot markers.
Old revisions are removed first. An import exceeding active capacity fails.

### Review discrepancies

Filter **Reconciliation** by status or search for an address, hostname,
MAC or source. Rackpad compares the address, planned hostname and MAC when
available. A short hostname can match the first label of a DNS name. A
planned hostname without DNS or a planned DHCP reservation without an
observed reservation is missing. Addresses without a plan are unplanned.
Expired, released or declined leases and observations older than 24 hours
are stale. Each observation shows its source, first and last seen times.

Use **Mark expected** with a reason to acknowledge a discrepancy. It remains
visible under **Expected** and **All**. Use **Remove exception** to undo it.
The exception is tied to the specific plan, observation and discrepancy.
A changed record requires another review. **Expected → History** lists
older exceptions for removal. Each lab can save up to 5,000 exceptions.
No action here alters inventory,
upstream configuration or an IPv4 assignment.

## Subnet integrity

Rackpad stores IPv4 CIDRs in canonical network form and rejects equivalent or
overlapping subnets inside the same lab. Legacy overlaps are preserved, marked
read-only, and shown in the administrator data-integrity panel. An administrator
must move a conflicted subnet to a non-overlapping CIDR or explicitly delete it;
Rackpad never merges or deletes legacy IPAM data automatically.

## Finding assigned IPs

Device inventory search includes every valid IP assignment attached directly to
the device, not just its management IP. When an assigned address matches the
search, Rackpad shows that address beneath the management IP so the result is
easy to identify.

Use the **IP mismatches** filter on `Devices` to find a conservative class of
inconsistency: a device has a management IP and one or more device-level IP
assignments, but none of those assignments records the management IP.
Interface assignments do not trigger this warning, and an extra device address
is allowed when a matching management assignment also exists. Choose
**Review** to open the device's Network tab and resolve the records manually;
Rackpad does not change either address automatically.

Global search also identifies the owning device for assigned IPs and opens its
Network tab directly. An assignment without an owning device continues to open
its containing subnet.

## Simple tagged VLAN network

Use this when a subnet lives on a tagged VLAN, such as `VLAN 20` for IoT or
`VLAN 100` for servers.

1. Open `Networks`.
2. Choose `Add network`.
3. Select `VLAN tagged`.
4. Enter the VLAN ID, name, subnet CIDR, gateway, and DNS servers.
5. Enable DHCP only if that subnet hands out dynamic leases.
6. Add static or reserved zones if you want Rackpad to keep those address ranges
   visually separate.
7. Save the network.

The created row shows the VLAN, subnet, gateway/DNS, DHCP scopes, zones, and
assignments together so you do not need to jump between separate VLAN and IPAM
screens for normal review.

## Simple untagged network

Use this for a default LAN, management subnet, or any subnet that should not
carry a VLAN tag in Rackpad.

1. Open `Networks`.
2. Choose `Add network`.
3. Select `No VLAN tag`.
4. Enter the subnet CIDR, name, gateway, and DNS servers.
5. Add DHCP and zones if needed.
6. Save the network.

Rackpad creates the subnet and IPAM data without creating a VLAN record.

## Address utilization

The utilization grid counts the subnet gateway as occupied once, even when a
DHCP scope or an assignment also documents that address. Click or tap a cell
to show its details. With a keyboard, Tab into the grid, use the arrow keys to
move between addresses, press Enter or Space to open details, and press Escape
to close them. For subnets larger than 256 addresses, use **Previous addresses**
and **Next addresses** to browse the ranges or search for an IP to jump directly
to its cell. The utilization summary covers the whole subnet.

## DHCP scopes, zones, and reservations

A DHCP scope documents the dynamic lease pool for a subnet. A DHCP reservation
is still an IP assignment, but it must reference a DHCP scope so Rackpad knows
which pool owns the reservation.

Good default pattern:

- Gateway and DNS: document on the subnet so they are protected as technical
  addresses.
- DHCP scope: document only the dynamic pool, for example
  `10.0.20.100-10.0.20.199`.
- Static zone: document server, switch, firewall, and appliance ranges that are
  manually assigned.
- Reserved zone: document addresses you do not want Rackpad to allocate.

If every client address is managed through DHCP reservations, create the DHCP
scope first, then create device assignments as `DHCP reservation`. Rackpad will
keep the assignment tied to the scope and reject host assignments inside a DHCP
pool when they are marked as plain static addresses.

When changing a device's management IP, Rackpad saves the device and its
management assignment together. An IP assigned to the same device's port can
be used as its management IP. Clearing or changing the management IP preserves
the port assignment. Choose **DHCP reservation** for a new management IP inside
a DHCP pool unless the IP is in a static zone.

### Interface addresses and reserved addresses

Select a port in **Devices** and choose **Assign address**. Check the subnet,
IPv4 address, allocation mode and port before saving. Repeat for additional
addresses on the same interface. The Interfaces table lists each port's
assigned addresses. Networks shows the port alongside its device.
Use the device editor to change a management IP.

To keep a particular address out of [Discovery](DISCOVERY.md#excluding-a-reserved-address),
choose **Allocate** in the subnet, select **Reserved**, enter the address and
enable **Skip Discovery**. This is a per-address preference in the current lab.
A normal reservation alone leaves discovery enabled.

## VLAN ranges

VLAN ranges are optional planning labels. They help group or reserve blocks of
VLAN IDs, but they do not create networks, subnets, DHCP scopes, or IP zones by
themselves.

Use VLAN ranges when you want:

- a planned block such as `10-49` for infrastructure or `100-199` for tenants
- a visual reservation for VLAN IDs that should not be reused
- a quick way to see which tags are already documented

Skip VLAN ranges when you only need a few one-off homelab VLANs. The `Add
network` flow can create single VLAN networks directly.

## Things intentionally not modeled yet

Rackpad does not yet model VRFs/routing domains or shared switch fabric
capacity. Subnet overlap is therefore forbidden within a lab, and report
capacity remains based on documented port links rather than chassis backplane
throughput.
