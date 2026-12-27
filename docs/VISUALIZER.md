# Visualizer

The Visualizer shows documented cable paths between physical racks and rooms.
Its **Logical canvas** layout also lets lab editors arrange hosts, guests,
network devices, VLANs and SSIDs on a shared map.

Open Rackpad -> `Visualizer`.

## Screenshots

| Topology and cable paths                                     | Selected cable inspector                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| ![Rackpad visualizer topology](./screenshots/visualizer.png) | ![Rackpad visualizer selected cable](./screenshots/visualizer-cables.png) |

| Health overlay                                                            | Pyramid layout                                                          |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| ![Rackpad visualizer health overlay](./screenshots/visualizer-health.png) | ![Rackpad visualizer pyramid layout](./screenshots/visualizer-pyramid.png) |

| Multi-hop trace preview                                                  | Loose devices below racks                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| ![Rackpad multi-hop cable trace preview](./screenshots/visualizer-trace.png) | ![Rackpad visualizer loose-device layout](./screenshots/visualizer-layout.png) |

Physical nodes reuse each device-owned front/rear layout so their visible ports
and cable endpoints match Rack Studio and Device settings.

![Rackpad Visualizer using physical hardware nodes](./screenshots/visualizer-physical.png)

The `Rack cabling` layout shows one room as bottom-aligned, full-height rack
elevations with cables attached to their exact physical ports.

![Rackpad rack cabling visualizer](./screenshots/visualizer-rack-cabling.png)

## Logical canvas

Open **Visualizer → Visualizer layout → Logical canvas**. On compact screens,
open **Actions** to reach the layout picker. Switch back to any physical layout
to inspect port paths. Moving cards leaves rack placement and cabling intact.

- Drag the background to pan. Scroll to zoom or use **Zoom in**, **Zoom out**
  and **Fit**. Filters and the viewport are local to the open view.
- As a lab editor or administrator, drag a card or focus it and press
  **Alt + arrow keys** to pin its position. Other browsers see saved positions
  on refresh. Positions follow the inventory record across renames and syncs.
  Selecting **Reset position** returns just that card to automatic placement.
  If another editor moved it first, use **Refresh** before retrying.
  Viewers can explore without changing the saved layout.
- Choose **Host**, **Room**, **Rack**, **VLAN** or **SSID** in **Group by**.
  Select a group name to focus on it and **All** to leave that group. The
  chevron folds its members. Folding a host also hides nested guests.
  Host counts describe direct children. SSID counts include associated
  clients, excluding the radios that broadcast the network.
- Search by name, hostname, management address or tag. Use the checkboxes
  to hide device kinds or unmanaged equipment. Docker imports and Proxmox LXC
  records identify managed containers. For manually documented containers,
  use the `docker` or `lxc` tag. Unclassified containers remain **Container**.
  Use the `iot` tag for connected appliances.
- Open a card for status, monitor counts, visible relationships and links to
  the device and its documentation. **Live status** refreshes status and
  positions every 30 seconds while the tab is visible. Offline and warning
  devices and failing monitors get an attention indicator.

Host links come from recorded parent devices. Cable links require a documented
port connection. Radio, client, VLAN and SSID relationships show membership.
Sharing a room or network never creates a cable. **Inferred links** starts off.
Where an inference source is available, its suggestions use dashed lines and an
**Inferred** label. Recorded relationships take priority, including a cable
explicitly hidden in the inventory.

### Review switch links

Open **Review links** on the logical canvas. Viewers can inspect results.
Lab editors and administrators can select up to eight configured switches
and choose **Run now**. The switch list shows the outcome for each device.
Opening this panel or refreshing the canvas only reads saved observations.
See [SNMP setup and matching rules](SNMP.md#switch-topology-review) for
credential assignment, interface bindings and limits.

- **Inferred links** shows the source, time and proposed ports. Check both
  ends against your equipment. Use the selectors to correct either port or
  change the peer. A device MAC alone leaves its port unknown.
- **Create cable** requires two free physical interfaces. The new cable
  appears in **Confirmed links** and the ordinary cable inventory. Its notes
  and audit record identify the evidence and any correction. Edit or remove
  it as you would any manually entered cable.
- **Dismiss** keeps the same endpoint pair out of future syncs. Correcting a
  suggestion also dismisses the original pair. **Exclude interfaces** skips
  the checked ports until you uncheck them and run another sync.
- **Connected clients** shows saved Wi-Fi associations separately. Wireless
  membership does not establish a wired connection.

## Physical layouts

- Rack-mounted equipment grouped in the left rack-elevation zone, with racks
  separated into their assigned Rooms.
- Loose, room, shelf, WiFi, hosted VM, and virtual-context devices grouped in
  the right zone with room context.
- Room/loose groups by Room first, then matching IPAM subnet when subnets exist,
  otherwise by device type or virtual host.
- Cable paths from existing `Cables` records, including cable color, type, and length.
- Device health from inventory status and enabled monitor targets.
- Port strips on device cards using the real port order from each device template.
- Direct neighbors, port context, and trace paths in the inspector.
- Full-height rack elevations that always show every U position, even when the
  rack is mostly empty.

Physical layouts do not infer hidden links. Add devices, ports, rack placement,
rooms, IPAM subnets, monitor targets, and cables first for the richest view.

## Physical layout controls

- `Health` recolors device stripes by monitor rollup: green online, amber warning, red down, neutral unknown.
- `Trace mode` lets you click two ports and highlights the documented L1 path between them.
- `Rack cabling` switches to a read-only room view using the physical elevations
  and port anchors configured in Rack Studio.
- The room selector scopes rack cabling to one or more rooms. `Front`, `Rear`,
  and `Both` control which physical faces are visible. The room-layout control
  offers **Auto** (ordered vertical sections), **Hub & spoke** (a selected room
  centered among the remaining rooms), and **Manual** placement. Drag a room
  header or use its arrow keys to nudge it; these room coordinates are personal
  to the active browser and lab. Manual layouts can be locked to disable pointer
  dragging and keyboard nudging. Switching to Auto or Hub & spoke, or using
  Reset, clears the lock without changing inventory, ports, or cables.
- `Smooth` draws readable curves across the available rack height. Cables may
  cross shelves and equipment artwork. `Orthogonal` changes the drawing style
  independently of the saved routing mode.
- Selecting a cable, port, rack, or device does not fit or otherwise move the
  viewport. Pan and zoom preserve the selection; only an unmoved background
  click or `Esc` clears it. Explicit Fit may include visible annotations.
- Cable routing modes are **Automatic** (direct on one rack face, managed between
  racks), **Direct** (short visible same-face paths, including between racks),
  **Managed** (ordered device guides and rack gutters), and **Manual** (saved
  room-coordinate waypoints). Changing modes retains inactive guides and points.
- In Studio's cable inspector, select **Managed**, add an installed brush panel
  or cable manager, choose entry/exit faces, and place the guide on its preview.
  Numeric X/Y controls use 0–1000 relative to that device face. Guides follow
  device movement and rotation. A front/rear passage is one cable and adds no
  ports, links, or trace hops. Smooth Managed routes pass through same-face
  guide anchors with continuous curves; Orthogonal Managed routes retain
  right-angle legs. Missing geometry displays **Incomplete route**.
- Click the inspector's endpoint buttons or Rack Cabling's continuation markers
  to reveal the opposite endpoint while keeping its cable selected. Matching
  cable identifiers connect continuation markers in Both view.
- **Compact** in Studio shows room racks side by side, quiets placement grids,
  and uses thin cables. Editing reveals placement guides. Compact, cable style,
  and label preferences are personal to this browser; SVG/PNG exports reproduce
  the selected presentation, artwork and routing.
- Front-to-rear cables without a documented guide passage use short continuation stubs at their visible
  ports. Selecting or hovering either segment labels both destinations with the
  device, port, and resolved rack face; `Labels` keeps these labels visible.
  Single-face views show the local stub and identify the hidden destination.
  Both-face views show both segments of the same cable. Markers also appear in
  SVG/PNG exports and do not create inventory records. Saved manual routes retain
  their existing presentation; brush-panel routing is not implemented.
- `Orthogonal` retains right-angle routing. Saved route preferences remain valid.
  `Labels` keeps every cable label visible; hovered and selected cables are
  always labeled. Manual room waypoints retain their coordinates and prevent
  automatic short-cord substitution, including in focused views.
- The loose-gear tray keeps room equipment outside racks collapsed by default.
  Expanding it shows device faceplates and their physical port anchors.
- Rack cabling search includes racks, physical ports, loose equipment, device
  addresses, MACs, and the visible room's cable metadata. Search results can be
  focused with the arrow keys and opened with `Enter`.
- `Loose below` places room loose-device groups below racks instead of beside
  them, which can reduce cable paths crossing through other devices.
- `No rack required` keeps rooms with only loose devices in the rack-elevation
  zone instead of the separate room/loose zone.
- Cable type filter limits the canvas to one cable type.
- Type chips fade non-matching devices and unrelated cables.
- Shift-click type chips to multi-select device types.
- Device names stay at 12 screen pixels while zooming and sit at the upper-right
  of the device by default. **Edit device → Device name position** selects the
  upper-left or upper-right corner for that device across physical canvases, Racks and
  Studio, including SVG/PNG exports. This is shared inventory metadata, saved
  independently of templates and device rotation. Long names truncate; hovering
  or focusing the device reveals its hostname, device type, distinct display name,
  manufacturer, model, management IP, MAC and placement when available, across
  classic racks, Studio and physical Visualizer layouts. Rack placement includes start U.
  **Hover details** in the Racks / Rooms and Visualizer actions selects the fields,
  including optional specs. Preferences belong to the signed-in user in this browser;
  Reset restores defaults. Unavailable browser storage keeps changes in memory.
  Long specs are limited to a short plain-text summary. Escape dismisses the details. When a device is too small to fit readable text, its persistent
  name is hidden; hover, keyboard focus or selection reveals it above the canvas.
  Rack/room SVG and PNG names use the same corner with stable export sizing,
  independent of the current viewport zoom.
- Search matches hostnames, IPs, MACs from discovery, cable color, cable notes, and cable endpoints.
- Click a device to isolate its direct neighborhood.
- Click a cable to highlight both endpoints and inspect metadata.
- Click a physical port to inspect its face, state, mode, and visible cable.
- Rack cabling inspection and the Visible links list remain scoped to the
  selected room, face, and cable-type filter.
- Click an empty area to clear the current selection.

## Physical layout keyboard shortcuts

- `/` focuses Visualizer search.
- `Enter` selects the top search match.
- `Up` / `Down` cycles search matches.
- `F` fits both zones to the viewport.
- `R` resets zoom to 100%.
- `1` toggles the health overlay.
- `2` toggles trace mode.
- `Esc` clears selection, exits trace mode, and closes search.

## Pan And Zoom

- Scroll the canvas background to zoom between 50% and 200%.
- Click-drag an empty canvas area to pan.
- Scrollable inspector panes keep normal vertical scrolling.

## Rack Elevations

- Rack panels honor the configured rack size, so a 42U rack renders as 42 U rows
  even if most of the rack is empty.
- Rack U spacing increases automatically when dense 1U devices have many ports,
  keeping switch and patch-panel cards readable instead of squeezing them into a
  tiny row.

## Cable Rendering

- Cable color comes from the documented cable color.
- Unknown colors fall back to neutral gray.
- Up links render thicker.
- Unknown, down, or disabled links render as thinner dashed paths.
- Cables between two online devices get a subtle low-contrast dash pulse.
- Hovering or selecting a cable fades unrelated cables and highlights endpoint devices.
- Rack cabling excludes invisible, virtual, WiFi, and aggregate relationships.
  Links whose other endpoint is in another room, on a hidden face, or lacks an
  available physical position end at a labeled handoff instead of implying a
  physical route.
  Cross-room handoffs use the nearest canvas edge, hidden-face handoffs use the
  rack edge, and unavailable port positions attach to the affected fallback
  equipment.
- Automatic same-room routes remain within their room section. Cross-room
  routes use free space and avoid entering unrelated room rectangles; Direct
  and Manual route semantics are unchanged.

## Link Aggregation

Rackpad keeps the physical and logical layers separate for bonds, LAGs, and
port channels. Cable each physical member port through its real patch-panel or
direct path. The aggregate port can have its own independent logical link to
the peer aggregate. Removing a member or deleting an unlinked aggregate does
not remove the member's physical cable.

Logical aggregate links use a distinct pattern and an Aggregate port badge in
Visualizer and Diagram inspectors. Cabling maps follow physical member paths
and annotate the aggregate membership.

## Port Strips

Each device card shows a compact port strip on the right edge:

- Linked ports are filled amber, or the actual cable color when available.
- Unlinked ports are outline-only.
- SFP, SFP+, QSFP, and fiber ports render as slot-like shapes.
- Hover a port for name, kind, speed, link state, VLAN summary, bridge membership, and patched destination.
- In trace mode, click a first port and then a second port to compute the documented path.

## Sidebar widths

Grouped and Rack Cabling desktop sidebars have a draggable separator. Each mode
remembers its own width in this browser, between 320 and 640 pixels and limited
by the available canvas space. Focus the separator and use Left/Right to adjust
10 pixels, Shift+Left/Right for 40 pixels, or Home/End for the minimum/maximum.
Mobile keeps the existing overlay inspector.

## Trace Mode

Trace mode follows documented `PortLink` records across rooms, racks, loose
devices, and hosted VMs. You can trace from `Room A -> Rack 1 -> Switch port 1`
to a port in another room as long as each hop is documented as a cable or
patch-panel handoff. Patch panels also bridge matching front/rear ports with
the same port name and kind. This is read-only: it does not create cables or
modify port records.

The device/port picker is available whenever trace mode is on in Grouped and
Rack Cabling, including in the mobile overlay before a canvas selection. Picker
and canvas actions use the same trace handlers. Rack Cabling choices follow its
room, face, and cable filter inspection scope, including eligible continuation
endpoints. Scope changes clear invalid choices; an empty scope disables submit.
Trace actions wrap below the heading so they remain reachable in narrow panels
and translated interfaces.

If no path exists, Rackpad shows that no documented path was found. Usually this
means one or more cable links or patch-panel pass-through records are missing.

When a path is available, the trace summary can be copied, downloaded as text,
previewed in Rackpad, or downloaded as a standalone PNG. The responsive,
scrollable preview shows the same localized SVG used to create the PNG and
keeps **Download image** available inside the dialog. The image groups
patch-panel front and rear ports into one device card, preserves documented
cable colors and lengths, adds the device-type icon to each card, and includes
the available room, rack, face, and U-position context. Preview and PNG colors
automatically match the active Rackpad light or dark theme.

Rackpad calculates the total when every physical cable has a recognized metric
or imperial length, including conversions between `mm`, `cm`, `m`, `km`, `in`,
`ft`, and `yd`. Missing lengths show **Unknown**. Unsupported free-form values
remain visible as an expression rather than being partially or incorrectly
calculated.

## Physical layout empty states

- If no devices exist, the Visualizer shows links to `Racks` and `Cables`.
- If devices exist but no cables are documented, the devices still render and a dismissible banner explains how to add links.
- Loading uses skeleton zone panels instead of a spinner.

## Current Limits

- Edit inventory records, existing port links and rack geometry in their own workspaces.
- The Visualizer does not scan the network or create cables automatically.
- SVG rendering is intended for current homelab and small lab datasets. Very large deployments may need future virtualization.

## Room and rack header colors

In **Racks / Rooms**, edit a room or rack and choose **Header color**, then save.
Rack Cabling fills that room or rack's entire header with the chosen color.
The Racks / Rooms navigation panel also colors the full name-and-count row;
its descriptions and capacity bars retain their theme backgrounds. Both use
black or white text for readable contrast. Each room and rack has its own
setting; matching a cable color is optional and manual. **Reset**, followed by
save, restores the theme's default header. Colors persist across reloads and
logical/native backups. Viewing the canvas does not require write access;
changing colors requires inventory write access to the relevant lab.
