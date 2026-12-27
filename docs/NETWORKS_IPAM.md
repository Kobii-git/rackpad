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
