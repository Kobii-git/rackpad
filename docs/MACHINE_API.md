# Machine API v1

Use this opt-in interface for collectors and scripts. The application runs it
inside the existing Rackpad process. Start with one read-only credential and a
test lab. No service credentials or webhook subscriptions exist by default.

## Connect a collector

1. Terminate HTTPS at the trusted reverse proxy. Set `TRUST_PROXY` to the
   explicit proxy IP or CIDR, overwrite forwarded headers at that proxy, and
   restrict direct access to the application port. Credential issuance,
   rotation and every machine request require Rackpad to see HTTPS.
2. Select the intended lab. In **Admin → Service tokens**, enter a unique
   collector source such as `home-agent`. Use 1–64 letters, digits, dots,
   underscores or hyphens, beginning with a letter or digit.
3. Select only the required permissions and an expiry of 1–365 days
   (default 90). Choose **Create** and save the one-time secret in the
   collector's secret store. The server retains a hash only.
4. Send the token in the `Authorization` header using the Bearer scheme.
   Never put it in URLs, inventory fields, command history or logs. Check
   `GET /api/v1/me` for the source, lab ID and permissions. Fetch the authenticated
   OpenAPI 3.1 document from `GET /api/v1/openapi.json` with the same header.

A service token belongs to a single lab. Browser sessions, personal MCP tokens
and service credentials are separate. Rotating immediately invalidates the old
credential and preserves the service identity. The **Days** field controls the
new expiry. Revoking disables the identity and drops unapplied drafts. The
administrator can review the last use and expiry. Creation, rotation,
revocation and each matched machine request are audited without request
payloads or credentials. Up to 64 non-revoked tokens are allowed per lab.

## Capabilities and routes

All resource paths below start with `/api/v1/labs/{labId}`. Each grant is
independent. A collector can propose a batch without permission to apply it.

| Grant | Method and path | Result |
| --- | --- | --- |
| `read` | `GET /inventory?resource=devices` | Page of devices, rooms, racks, ports, connections, subnets, vlans, monitors or drives |
| `read` | `GET /events` | Newest lab events, including the maintenance flag |
| `read` | `GET /observations` | Newest observations with source, token ID, collection and receipt times |
| `read` | `GET /observations?conflicts=true` | Conflicting values and their original values while retained |
| `ingest` | `POST /observations` | One typed observation, up to 16 KiB |
| `propose` | `POST /proposals` | An inventory draft, up to 128 KiB |
| `read` | `GET /proposals` | Current lab drafts with inputs, summaries and warnings |
| `apply` | `POST /proposals/{id}/apply` | Atomic application of a reviewed draft |

For inventory use `next` as the next request's `after` ID. For events and
observations use `next` as the `before` cursor. Each page accepts `limit` of
1–100, default 100. A null `next` marks the last page.

## Submit observations

Send `Content-Type: application/json` and a stable, unique `Idempotency-Key`
per observation. Use 1–128 letters, digits, dots, underscores, colons or
hyphens, beginning with a letter or digit. Retry the exact same observation
with the same key. Replace the example subnet ID and timestamp with the
collector's actual values.

```json
{
  "source": "home-agent",
  "kind": "dhcp.lease",
  "subjectId": "subnet-id",
  "observedAt": "2026-12-27T12:30:00.000Z",
  "value": {
    "ipAddress": "10.0.0.22",
    "macAddress": "02:11:22:33:44:55",
    "hostname": "printer"
  }
}
```

The token fixes the source. Use UTC timestamps with milliseconds. The
observation must fall within the lab's retention period, with up to five
minutes of clock skew into the future. Supply the subject ID from inventory.

| Kind | Subject | Value fields |
| --- | --- | --- |
| `dhcp.lease` | Subnet | `ipAddress` in the subnet, unicast `macAddress`, optional `hostname`, `vlanNumber`, `ssid` and `expiresAt` |
| `dhcp.reservation` | Subnet | Same as lease without expiry |
| `container.state`, `vm.state` | Matching device | `state` of `running`, `stopped`, `paused`, `restarting`, `missing` or `unknown` |
| `monitor.result` | Monitor | `result` of `online`, `offline`, `degraded` or `unknown` and optional `latencyMs` |
| `storage.snapshot` | Device without a configured Unraid endpoint | Full host snapshot with identity, state, health, parity, disks, pools and datasets. See OpenAPI for the field definitions. Only a newer reading updates the Storage overview. These readings expire under the lab’s history policy. |
| `storage.health` | Drive | `health` of `healthy`, `degraded`, `failed` or `unknown` and optional `temperatureC` |

A new value returns HTTP 201 with its ID. Retrying the same value with its
original key returns 200 and `replay` set to true. Reusing a key for
different content or sending a second key for the same source, subject,
kind and timestamp returns 409, even if the value is identical. DHCP also
matches by address. Rackpad preserves the conflicting observation separately
with `conflictWith` pointing to the original. Review these in **Admin →
Service tokens → Conflicts**. Observation ingestion does not directly change
inventory, monitor state or IP ownership. Accepted DHCP entries appear
in [IPAM reconciliation](NETWORKS_IPAM.md#ipv6-and-reconciliation) under
`machine:<source>`. Individual readings are partial and cannot retire
other leases or establish that a host disappeared.

The [lab history policy](SERVICES_AND_ALERTS.md#availability-history) governs
retention by receipt time, default 30 days and configurable from 1 to 90.
Hourly cleanup also keeps the newest 50,000 observations per lab. Replay
protection is tied to retained history. Avoid retrying a delayed batch
indefinitely.

## Propose and apply inventory

Send a `kind` of `create` or `device-update` and a `batch` matching the OpenAPI
schema. The same domain validation and preview rules used for
[MCP inventory drafts](MCP.md) apply. The batch lab ID must match the path.
For example, a proposal to create one device looks like this.

```json
{
  "kind": "create",
  "batch": {
    "labId": "lab-id",
    "devices": [
      {"key": "printer", "hostname": "printer", "deviceType": "server"}
    ]
  }
}
```

Review the generated IDs, changed fields and warnings with the read grant or
in **Admin → Service tokens → Inventory preview**. A service with `apply` or a
lab administrator can apply by ID. Changed inventory or newly derived warnings
reject the whole batch with 409. Make a new proposal and review it again.
Retried application returns the previous result while the draft is retained.
Drafts persist through restarts for one hour, with a maximum of 32 per lab.
An expired or revoked proposing token cannot authorize a pending draft.

## Signed webhooks

Configure `RACKPAD_SECRET_KEY` on the server before creating a webhook.
In **Admin → Webhooks**, enter a recognizable name and an HTTPS endpoint.
Rackpad accepts at most eight per lab. Supply no credentials, query string or
fragment. The destination and signing secret are encrypted. Save the one-time
signing secret in your receiver and use **Rotate** to replace it.

A subscription starts with subsequent lab events. A background loop reads
the retained event feed, skips maintenance-suppressed events and posts a JSON
object containing `version` 1 and `event`. The OpenAPI document describes the
event shape. Receiver unavailability never delays the inventory write.

- Verify `X-Rackpad-Signature` against `sha256=` followed by the lowercase
  hexadecimal HMAC-SHA256 of the ASCII `X-Rackpad-Timestamp`, a literal dot,
  and the unmodified request body bytes. Use the displayed secret as UTF-8
  text. Compare signatures in constant time.
- Check the Unix timestamp in seconds against your clock, reject stale
  messages and deduplicate `X-Rackpad-Event-Id` against the signed event ID.
  Delivery is at least once while retries remain. Respond with 2xx after
  accepting an event.
- Rackpad validates the destination at creation and pins a fresh validated
  address at delivery. It verifies TLS, never follows redirects and uses a
  five-second deadline. Failed attempts retry after 15 seconds, 1 minute,
  5 minutes and 30 minutes. The fifth failure is terminal and audited.
- **Deliveries** shows the most recent attempts, response codes and retry times.
  Delivery state expires with its event. Deleting the webhook cancels queued
  deliveries. Requests already in flight cannot be recalled.

## Errors and recovery

Handled errors return a JSON object with stable `code` and human-readable
`error` fields. Use the code for automation.

| HTTP | Code |
| --- | --- |
| 400 | `invalid_request` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `conflict` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` |
| 422 | `invalid_subject` |
| 426 | `https_required` |
| 429 | `rate_limited` |
| 500 | `internal_error` |
| 503 | `unavailable` |

Portable JSON and native backup exports retain observations. They exclude
service credentials, webhook settings, pending delivery work and time-limited
proposals. Recreate subscriptions and issue fresh service tokens after
recovery. To roll back an upgrade, restore the previous image together with
its matching pre-upgrade snapshot.
