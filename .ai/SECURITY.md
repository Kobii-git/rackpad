# Agent-facing security invariants

The root `SECURITY.md` is the public policy. This file describes engineering
constraints for changes.

## Authentication and sessions

- Local users use scrypt password hashes. OIDC uses authorization code, state,
  nonce, and PKCE S256.
- OIDC domain/email role decisions require boolean `email_verified: true`;
  subjects are case-sensitive. A short-lived HttpOnly SameSite=Lax browser verifier
  binds callback and completion. It is Secure for trusted/canonical HTTPS, and
  application bearer transport remains unchanged. Schema 50 revokes old OIDC
  sessions and requires a one-time role check on the next login.
- Sessions are random Bearer tokens, SHA-256 hashed in `userSessions`, with the
  browser token stored in localStorage. This avoids ambient-cookie CSRF but makes
  CSP/XSS controls especially important.
- Do not migrate transport/storage or weaken expiry/invalidation without a
  separately reviewed product/security change.

## Authorization

- Global roles are admin/editor/viewer; non-admin access is scoped by
  `userLabAccess` editor/viewer grants.
- Authentication plus public/admin classification is enforced centrally from
  `server/app.ts`; lab and conditional authorization remains per handler via
  `server/lib/lab-access.ts` and admin helpers.
- Client permissions are never sufficient. New routes require negative tests.
- Changes to public/admin route metadata, bootstrap, lab guards, user/grant
  restore, or audit lab resolution are high risk. Every API route is inventoried;
  lab-read/lab-write resolution remains handler-specific.

### Machine access

- The `machine-token` classification gates `/api/v1` using trusted HTTPS,
  one lab, expiry, revocation and an explicit per-route capability. Bearer
  service tokens cannot authenticate to session or MCP routes. Admin sessions
  issue or rotate service credentials over HTTPS. The browser only receives
  newly generated secrets once.
- Token hashes, encrypted webhook destinations and signing secrets are
  excluded from exports. Audit only route templates, service IDs and outcomes.
  Webhooks use the pinned HTTPS transport with redirects disabled, bounded
  retries and HMAC signatures over timestamp and exact payload bytes.

## Trust boundaries and egress

- Browser/API, API/SQLite, API/LAN/Internet, UDP trap ingest, and container/host
  are distinct trust boundaries.
- User-influenced HTTP/S uses `requestPinnedUrl`; retain DNS pinning, range checks,
  per-redirect validation, credential rejection, TLS behavior, and timeouts.
- Private and unique-local network access is deliberate for inventory/monitoring.
  Loopback, link-local, metadata, multicast, and reserved access stays blocked.
- TCP, ICMP, and all SNMP requests also resolve/validate and pin numeric targets
  at execution time with bounded DNS and transport timeouts.
- Discovery subprocesses use validated targets and argument arrays, never shell
  interpolation.
- Native LXC starts with neighbor-cache discovery and no service capabilities.
  Its root-only advanced control must verify `CAP_NET_RAW`, `CAP_NET_ADMIN`, and
  raw-socket access before applying the matching systemd drop-in; refusal must
  leave configuration unchanged and never mutate outer Proxmox privilege.
- SNMPv3 authenticates original packet bytes before decrypting responses or
  updating trusted engine clocks. Discovery is provisional; peer/message/PDU
  correlation, credential security levels, bounded retries, and USM timeliness
  apply. Configured v3 trap credentials cannot be acquired by unsigned packets.
- SNMP traps remain independent of discovery mode, disabled by default, and
  require an explicit UDP 1162 firewall decision when enabled.

## Rate limits and proxy identity

- `@fastify/rate-limit` is registered once in `server/app.ts` and keys its
  process-local global limit by Fastify's resulting `request.ip`.
- `TRUST_PROXY` defaults off and accepts only explicit proxy IPs/CIDRs. Legacy
  hop counts, truthy aliases, invalid values, and universal CIDRs disable trust
  with a startup warning. Use Fastify's trusted request IP/host/protocol; never
  read forwarded host/protocol directly. The public edge must overwrite forwarded
  headers, and application-port access should be restricted to controlled proxies.
- CodeQL checks `js/missing-rate-limiting`. Runtime cross-route and proxy
  tests verify the global Fastify limiter. The ESLint single-app-factory rule
  and its `lint:proof` probe guard against a second Fastify app.

## Secrets and key loss

- Never commit or print credentials, `.env`, databases, backups, keys, or local
  AI context.
- Inline SNMP communities and credential records are encrypted. Public monitor
  responses are redacted; trap observations never change configured trust. Legacy
  trap-source credentials are cleared on schema 50 migration and old-backup restore.
- `RACKPAD_SECRET_KEY` protects supported stored integration and SNMP secrets. Losing or
  rotating it makes existing encrypted values unreadable; re-entry is required.
- Backups remain sensitive because they contain password hashes, infrastructure
  data, and encrypted controller credentials even when selected notification
  secrets are redacted.

## Dependency overrides

- The minimatch overrides are scoped to ESLint, its config-array package, and
  TypeScript ESTree. Their used matching APIs are covered by
  `check:dependencies` and `lint:proof`; remove these overrides when the parent
  packages support the patched major themselves.
- Keep the static plugin's glob dependency on its supported range. Do not apply
  a blanket minimatch override: glob 13 expects matcher internals removed in
  minimatch 11, while the updated static plugin uses compatible glob 14.

## High-risk files

- `server/app.ts`, `server/lib/auth.ts`, `server/lib/oidc.ts`,
  `server/lib/lab-access.ts`, `server/lib/net-guard.ts`,
  `server/lib/secret-crypto.ts`, `server/lib/integrations/`,
  `server/lib/snmp-v3.ts`, `server/routes/admin.ts`,
  `server/routes/integrations.ts`, `server/db.ts`, and
  `server/security-headers.ts`. Credential-, backup-, process-, and
  release-sensitive files under `scripts/` are high risk as well.

## Control weakening and suppressions

Weakening includes broadening public paths/CORS/CSP/egress, lowering auth or
authorization, disabling rate limits or TLS checks by default, publishing a new
port, adding privilege, accepting plaintext secrets, disabling a gate, or hiding
a scanner result. These require explicit authority and independent review.

Suppressions must be finding-specific, narrowly located, justified, and time
bounded where supported. SNMPv3 MD5/SHA1 rationale stays inline in
`server/lib/snmp-v3.ts`. Its two reviewed RFC password-to-key findings also require
the exact file hash, unchanged server tree and automated expiry; raw CodeQL
analysis remains available. They do not justify weak hashes elsewhere or automatic
renewal of the reviewed source/expiry policy.


## Notification delivery

ntfy topic publishing uses DNS-pinned guarded HTTP/S with redirects disabled,
verified TLS, bounded response bytes and an absolute transport deadline. Tokens
are write-only, encrypted with the existing secret key, require HTTPS, and never
appear in public settings or portable backups. Native snapshots retain the
ciphertext and require the matching key. Channel diagnostics use allowlisted
categories; never include provider response bodies or authorization headers.
A partial channel success counts as delivery, with failures reported separately.

## Audit history ownership

Audit lab scopes are server-derived snapshots. Client-provided scopes are ignored.
Unscoped history is admin-only; entity-specific non-admin reads require current
read permission for every captured lab, including both cable endpoints. Global
listing remains admin-only. Audit summaries and action choices are also admin-only
and require an explicit lab. Totals cover all stored events matching that lab's
search/action filters; action choices cover that lab's complete history, excluding
unscoped events. Existing entity reads retain their bounded array response.
Deleted subjects do not remove event ownership, and
revoked grants immediately remove access to their historical events.

External health endpoints require existing lab read/write permissions. Provider
credentials remain encrypted and write-only. Health HTTP collectors reuse pinned
DNS, reserved-address blocking, TLS verification, bounded bodies and one overall
15-second collection deadline. Requests recheck configuration and cancellation
after awaits; user-facing asynchronous responses also reload actor/grants.
Collection failures store static categories rather than provider response text.
No external-health listener, host networking or root requirement is added.

Glances supports explicit `anonymous` authentication only when chosen by the user;
its default remains username/password. Anonymous create/update clears both stored
auth ID and encrypted secret. No other provider accepts anonymous authentication.
Glances reads only individual v4 inventory/metric plugins, never process/all
endpoints. PatchMon uses Basic Integration API credentials with `host:get`, GET
hosts with inline stats only, and never enrolment, patch or queue operations.

NUT uses a pinned numeric destination after reserved-address/DNS validation and
native TCP STARTTLS before credentials by default, TLS 1.2 minimum and original
hostname verification. Unencrypted transport is an explicit per-NUT option.
Its typed encoder emits only STARTTLS, USERNAME, PASSWORD, LIST UPS and LIST VAR;
there is no raw-command entry point. Sessions/lines/bytes/UPS counts are bounded.
Redfish follows GET-only same-origin service/resource links, bounded pagination,
and fixed capability links; it never follows Actions or emits mutation requests.
Advertised metric timestamps remain observation times. Neither transport adds an
inbound listener, host network requirement or root requirement.

Home Assistant uses an encrypted bearer access token for GET states and an
outbound WebSocket authentication exchange. The typed command allowlist contains
only device/entity registry reads. WebSocket DNS is pinned to a validated numeric
address while retaining the original Host, TLS SNI and certificate hostname check.
Redirects, compression and automatic pong responses are disabled; bounded control
responses, messages, fragments and payloads share the collection deadline. TLS or
network failures fail collection rather than falling back silently. Explicit
registry permission/capability denial permits entity-only readings with a warning.
Neither provider attributes nor registry configuration URLs become request targets.
