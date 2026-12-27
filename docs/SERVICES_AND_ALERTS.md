# Services and email alerts

## Documenting a service

Open a device's **Services** tab. **Physical port** links the service to an
inventory interface. **Network port** is an optional numeric TCP or UDP port,
from 1 through 65535. A new port defaults to TCP; select UDP where appropriate.
The service summary shows the protocol and number separately from its URL and
notes. Clearing the number removes the documented network endpoint.

Use separate service entries for multiple endpoints. Recording a port does not
start a listener, probe the service or create a monitor. Existing monitor links
remain independent.

**Open service** opens an absolute HTTP/HTTPS URL in a separate tab. URLs with
embedded credentials, other schemes or invalid syntax remain plain text.
Rackpad does not infer a link from the device address or documented port.

Service endpoints are included in logical and native backups. Older logical
backups without endpoint fields restore with no network port. After upgrading
the database, rollback requires the previous image with its matching pre-upgrade
snapshot, rather than opening the migrated database in an older version.

## Availability history

Expand **Monitoring → Availability history** to see lab events and recent
results. Select a device or use its **Monitoring** tab for a device timeline.
Checks update hourly UTC buckets for each monitor and the resulting device
status. The 24-hour, 7-day and 30-day summaries include the current partial
hour. Uptime is the percentage of known samples that were online. Unknown
samples are excluded. Estimated downtime counts time from an offline sample
to the next check, capped at two check intervals or one hour, whichever is
shorter. A missing check supplies no further duration. Empty histories show
a dash. These are sampled summaries, not continuous measurements.

The timeline records monitor transitions (including degraded external health),
inventory additions and removals including guests and containers, IP changes,
port VLAN and Wi-Fi SSID changes, missing Docker containers and Proxmox guests,
and [discovery observations](./DISCOVERY.md#passive-arp-on-linux).
A monitor's existing alert and degraded-health options still control paging.
To receive inventory and presence events through the same configured channels,
enable notifications under **Admin → Alerting** and **Inventory alerts** under
**Monitoring → Availability history** for the relevant lab. This is opt-in.
Each inventory event has one delivery attempt. An interrupted attempt stays
marked failed. Check the event feed and audit log for the outcome.

On a device's **Monitoring** tab, writers can schedule one maintenance window
(up to 90 days), snooze for one hour, or clear the window. A device in
maintenance and its direct child devices continue collecting history but
suppress alerts. An outage that persists beyond the window may alert on a
later check.

An administrator can change retention from 30 days to any whole number of
days from 1 through 90 per lab. Reducing it immediately prunes older history.
Startup and hourly cleanup also keep at most 50,000 events and 20,000 latest
presence records per lab. The panel shows the last cleanup and cumulative
rows removed. Inventory and authentication sessions are unaffected. Logical
and native backups include this history. For rollback use the previous
version and its matching pre-upgrade backup.

### Authenticated API

- `GET /api/device-monitors/history?labId=…` requires lab read access.
  Optional `deviceId` and `monitorId` filter the timeline. Use `next` as the
  next request's `before` cursor for older events. A response includes at
  most 100 events and the latest 500 presence records along with summary
  statistics, policy and maintenance windows.
- `POST /api/device-monitors/history/settings` requires an administrator,
  `labId` and `retentionDays`. Optional `notifyInventory` controls notifications.
- `POST /api/device-monitors/history/maintenance` requires write access to the
  device's lab. Supply `deviceId`, optional `startsAt` and `endsAt` as ISO
  timestamps. Omit the start for immediate effect. Set `endsAt` to null to clear.

## Testing SMTP

In **Admin → Alerting**, enter the mail provider's hostname, port, sender,
recipients and credentials when required. Enable **Implicit TLS** for a provider
using TLS immediately on connection, usually port 465. Leave it off for STARTTLS,
usually port 587. The switch does not rewrite the port. Check **Enable
notifications**, then **Save notifications** before sending a test. Send test uses
the saved configuration; unsaved edits do not change its behavior. A disabled
saved configuration produces a clear diagnostic and a failed-test history entry
without contacting a provider.

TLS certificate verification stays enabled. Use the certificate's hostname and
ensure the server provides a trusted certificate chain. Do not disable
verification to bypass a certificate error.

Test failures distinguish connection, timeout, TLS, authentication, message
rejection and configuration problems. Responses and SMTP audit/log diagnostics
use sanitized categories instead of raw provider responses or credentials.
Inspect the alert history and mail server logs for further troubleshooting; share
only redacted evidence. A successful test confirms that configured delivery
completed, not that an external recipient has read or received it in an inbox.


## ntfy and channel outcomes

Enter the complete **ntfy topic URL** in Admin → Alerting. An optional access
token is encrypted with `RACKPAD_SECRET_KEY` and is never returned by the API.
Omitting the token preserves it; entering a replacement changes it; Delete and
Save clears it. Token-bearing URLs require HTTPS. Embedded credentials, query
strings, fragments and redirects are refused. Self-hosted private LAN addresses
remain subject to Rackpad's normal DNS-pinned destination checks.

Test sends report successful channels and warn about failures. Any successful
channel counts as delivery, so partial failures do not trigger duplicate messages
to working channels. Total monitor-delivery failures remain pending across
restart and retry through checks no faster than 60 seconds or the monitor
interval, whichever is greater. A newer online/offline transition supersedes a
pending event; unknown observations postpone it. Disabling notifications or an
individual category clears the corresponding pending event.

Only successful delivery advances the last-alert timestamp. Portable JSON
backups preserve pending events but redact ntfy tokens; re-enter the token after
restore. Native snapshots preserve ciphertext and require the matching secret
key. A missing or unreadable key produces a sanitized channel failure. Messages
are bounded to 4096 UTF-8 bytes, responses to 8192 bytes, and transport time to
eight seconds (in addition to bounded DNS resolution). These limits do not
confirm receipt on a subscriber's phone.
