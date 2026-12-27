# Proxmox native LXC operations

> [!WARNING]
> Stable Rackpad releases include an experimental native helper. Use fresh,
> disposable guests with test data only. Docker remains the supported deployment.
> [Issue #272](https://github.com/Kobii-git/rackpad/issues/272) tracks the
> real-guest checks and seven-day soak. A maintainer must review the results
> before changing support status.

Rackpad runs one Node.js process directly in an unprivileged LXC. Test both
Debian 13 (default) and Ubuntu 24.04 LTS on Proxmox VE 9.x `amd64`. Select Ubuntu
in the helper's advanced settings. Neither guest has completed the full matrix.
The installer creates a new LXC and does not convert a Docker deployment.

## Fresh installation

Use [v1.10.0](https://github.com/Kobii-git/rackpad/releases/tag/v1.10.0)
for the fresh installs and as the upgrade target. Use
[v1.9.2](https://github.com/Kobii-git/rackpad/releases/tag/v1.9.2) for separate
upgrade and rollback guests. Each tag contains the dispatcher, runner, CT helper,
guest installer and pinned Community core reference. Keep all assets and
the release tarball on the same Rackpad tag. For a later acceptance run,
record the selected tags and commits and verify their helper assets again.

Run the following only from a root shell on a disposable Proxmox VE 9.x
`amd64` host. Do not run it inside an LXC, do not point it at an existing
Rackpad deployment, and do not use it for production data.

Start by checking the host.

```bash
pveversion | head -n 1
dpkg --print-architecture
command -v curl
command -v jq
```

The first command must report Proxmox VE 9.x and the second must report
`amd64`. Install `curl` or `jq` through the host package manager if either of
the last two commands is empty. Set the exact release for this guest before
starting the installer. Inspect the tagged script before executing it as root.

```bash
tag=v1.10.0
installer="$(mktemp)"
curl -fsSL "https://raw.githubusercontent.com/Kobii-git/rackpad/${tag}/scripts/install-proxmox-lxc.sh" -o "$installer"
cat "$installer"
RACKPAD_MAINTAINER_MODE=1 RACKPAD_MAINTAINER_REF="$tag" RACKPAD_MAINTAINER_RELEASE="$tag" bash "$installer"
```

Use an unprivileged guest with nesting enabled, 2 vCPU, 4096 MiB RAM,
16 GiB disk, DHCP and port 3000. Replace `123` with the new container ID.
Keep the host configuration and addresses private.

```bash
export CTID=123
pct status "$CTID"
pct config "$CTID" | grep -E '^(arch|cores|memory|rootfs|unprivileged|features|net0):'
pct exec "$CTID" -- systemctl is-active rackpad
pct exec "$CTID" -- cat /etc/rackpad/version
pct exec "$CTID" -- readlink -f /opt/rackpad
CT_IP="$(pct exec "$CTID" -- hostname -I | awk '{print $1}')"
echo "http://${CT_IP}:3000"
```

The version must match `$tag`, the active path must be
`/opt/rackpad_releases/<tag>`, and the service must be active. Check the
HTTP endpoints from the guest and from a machine that will use Rackpad.
Keep the same host shell for subsequent checks. The readiness function
allows up to a minute for HTTP after each service start. Stop the test
and investigate if a check fails.

```bash
wait_for_rackpad_guest() {
  timeout 60s bash -c '
    until pct exec "$1" -- curl -fsS --max-time 3 "http://127.0.0.1:$2/api/health" >/dev/null; do
      sleep 2
    done
  ' _ "$CTID" "$1"
}
wait_for_rackpad_guest 3000
pct exec "$CTID" -- curl -fsS http://127.0.0.1:3000/api/auth/status
pct exec "$CTID" -- bash -s <<'CHECK'
set -euo pipefail
base=http://127.0.0.1:3000
curl -fsS "$base/" | grep 'id="root"' >/dev/null
curl -fsS "$base/api/imports/proxmox-collector" | grep '^#!/usr/bin/env bash' >/dev/null
curl -fsS "$base/api/imports/hyperv-collector" | grep '^param(' >/dev/null
CHECK
curl -fsS "http://${CT_IP}:3000/api/health"
```

Open the displayed URL, create the first administrator, sign out, sign back in,
and confirm `/api/auth/status` changes from requiring bootstrap to not requiring
it. Create a clearly named disposable device so backup and restore can be
verified without ambiguity.

Check ownership, permissions, and systemd hardening without displaying the
environment or secret values:

```bash
pct exec "$CTID" -- stat -c '%U:%G %a %n' \
  /etc/rackpad/rackpad.env /opt/rackpad_data /etc/rackpad/native-lxc
pct exec "$CTID" -- bash -lc 'test -z "$(find -H /opt/rackpad -not -user root -print -quit)"'
pct exec "$CTID" -- runuser -u rackpad -- test ! -w /opt/rackpad/package.json
pct exec "$CTID" -- runuser -u rackpad -- test -w /opt/rackpad_data
pct exec "$CTID" -- systemctl show rackpad \
  -p User -p Group -p NoNewPrivileges -p PrivateTmp -p ProtectSystem \
  -p ProtectHome -p UMask -p CapabilityBoundingSet -p AmbientCapabilities \
  -p ReadWritePaths -p RestrictAddressFamilies
```

The environment must be `root:rackpad 640`, data must be `rackpad:rackpad 750`,
code must be root-owned and not writable by `rackpad`, and the service must show
the hardened settings documented below. Verify discovery and confirm
that the trap listener is closed.

```bash
pct exec "$CTID" -- /usr/local/sbin/rackpad-discovery-mode status
if ! listeners="$(pct exec "$CTID" -- ss -H -lunp)"; then
  echo 'BLOCKED: cannot check UDP listeners'
elif printf '%s\n' "$listeners" | grep -qE '(^|:)1162[[:space:]]'; then
  echo 'FAIL: UDP 1162 is listening'
else
  echo 'PASS: UDP 1162 is closed'
fi
pct exec "$CTID" -- /usr/local/sbin/rackpad-discovery-mode advanced
pct exec "$CTID" -- /usr/local/sbin/rackpad-discovery-mode status
pct exec "$CTID" -- /usr/local/sbin/rackpad-discovery-mode safe
```

Advanced mode may either succeed or truthfully refuse because the outer
unprivileged LXC blocks raw networking. Record which result occurred; do not
make the LXC privileged merely to force success.

Test a custom port and restore the default:

```bash
pct exec "$CTID" -- sed -i 's/^PORT=3000$/PORT=3100/' /etc/rackpad/rackpad.env
pct exec "$CTID" -- systemctl restart rackpad
wait_for_rackpad_guest 3100
pct exec "$CTID" -- sed -i 's/^PORT=3100$/PORT=3000/' /etc/rackpad/rackpad.env
pct exec "$CTID" -- systemctl restart rackpad
wait_for_rackpad_guest 3000
```

In **Users -> Backup and release state**, create a native SQLite snapshot and
record its exact filename. Change or remove the disposable device, then restore
that snapshot while the service is stopped:

```bash
export SNAPSHOT=/opt/rackpad_data/backups/REPLACE-WITH-EXACT-SNAPSHOT.db
pct exec "$CTID" -- systemctl stop rackpad
pct exec "$CTID" -- runuser -u rackpad -- env \
  DATABASE_PATH=/opt/rackpad_data/rackpad.db \
  node /opt/rackpad/dist-server/cli/restore-native-backup.js --source "$SNAPSHOT"
pct exec "$CTID" -- systemctl start rackpad
wait_for_rackpad_guest 3000
pct exec "$CTID" -- systemctl is-active rackpad
```

Confirm the disposable device returned. Then exercise the interactive password
reset from `pct enter "$CTID"` using the password-reset procedure below, verify
the new password, and reboot the guest.

```bash
pct reboot "$CTID"
wait_for_rackpad_guest 3000
pct exec "$CTID" -- systemctl is-active rackpad
```

## Upgrade and rollback

Repeat on **both** guest operating systems. Start each upgrade from a separate
fresh install with `tag=v1.9.2` in the dispatcher command above. Confirm the
version and symlink first. Keep a named test device, a non-default port and a
test integration whose credential can be checked without printing it. Before
upgrading, take a protected, consistent snapshot of the disposable guest,
including the database, configuration and original encryption key.

Run these commands as root **inside the guest** to pin the manual update and
repeat it on the same version. An unqualified `/usr/bin/update` follows the
latest stable release and could select a different version in a later run.

```bash
RACKPAD_MAINTAINER_MODE=1 RACKPAD_MAINTAINER_RELEASE=v1.10.0 /usr/bin/update
systemctl show rackpad --property=MainPID,ActiveEnterTimestamp
RACKPAD_MAINTAINER_MODE=1 RACKPAD_MAINTAINER_RELEASE=v1.10.0 /usr/bin/update
systemctl show rackpad --property=MainPID,ActiveEnterTimestamp
```

The [upgrade](releases/v1.10.0.md#upgrade-and-rollback) moves schema 63 to
66. Confirm the new version and symlink, sign-in, test device, credential,
custom port, hardening, backup and reboot. The repeated command should report
no update and leave the service process and start time unchanged.

For each failure below, start from a fresh **disposable clone** of the
pre-upgrade guest. Use the [isolated updater fixtures](../deploy/proxmox/tests/test-proxmox.sh)
to identify the relevant step and record how the fault was introduced and
removed. Keep the original guest and its backup intact.

| Failure point | Evidence to capture |
| --- | --- |
| Download or build | Update fails before downtime. The original service, code and data remain available. |
| Snapshot preparation | Update stops before activation. The previous service recovers with its original data. |
| Candidate startup or health verification after migration | Limit the fault to the candidate. Confirm automatic paired rollback restores v1.9.2, schema 63, environment and key, service unit and drop-in, helper origin and core pin. Reboot and recheck sign-in, the test device and the credential. |

If rollback fails validation, keep the service stopped and follow
[paired recovery](#rollback-retention-and-recovery). Never run older code
against a newer database. A successful fixture run covers only the fixture.

## Required candidate evidence

Earlier [Debian install reports](https://github.com/Kobii-git/rackpad/issues/138)
and the [historical beta.5 checklist](releases/v1.8.2-beta.5-test-notes.md)
provide background. Record a new result for each guest and step in
[#272](https://github.com/Kobii-git/rackpad/issues/272).

- Record the exact Rackpad tags and commits, PVE and guest versions, architecture
  and non-sensitive guest settings. Mark each check **Pass**, **Fail** or
  **Blocked** with a reason and the first failing step where applicable.
- Cover fresh setup, sign-in, permissions, reboot, custom port, safe and opt-in
  Discovery, backup and restore, update, repeat update and every failure case.
- After those checks, run the target build on both guests for seven consecutive
  days with ordinary inventory, monitoring, integration status, Discovery and
  backup workloads. Record UTC start and end, interruptions, failures and
  recovery results. After a material fix, repeat affected checks and restart
  the soak.
- Include only sanitized diagnostics. Exclude environment files, tokens, keys,
  addresses, database files, backups and private inventory.

The base systemd unit permits `AF_UNIX AF_INET AF_INET6 AF_NETLINK`; this fixes
the reported Node interface-enumeration startup error. `AF_PACKET` remains
exclusive to explicitly enabled advanced discovery. Check both modes and
confirm UDP 1162 remains closed unless traps were explicitly enabled.

## Installed layout

| Path | Purpose |
| --- | --- |
| `/opt/rackpad` | Atomic symlink to the active immutable release |
| `/opt/rackpad_releases/<tag>` | Root-owned release code and dependencies |
| `/opt/rackpad_data/rackpad.db` | Live SQLite database |
| `/opt/rackpad_data/backups` | Optional in-app native snapshots |
| `/opt/rackpad_data/update-rollback` | Paired update recovery points |
| `/etc/rackpad/rackpad.env` | Operator configuration and secret key |
| `/etc/rackpad/native-lxc` | Exact marker required by native tools |
| `/usr/bin/update` | Manual stable update entrypoint |
| `/usr/local/sbin/rackpad-discovery-mode` | Root-only discovery privilege control |

The service runs as the non-login `rackpad` account. Code is root-owned and
read-only; only `/opt/rackpad_data` is writable by the service.

## Routine operations

Check the service and follow its logs:

```bash
systemctl status rackpad
journalctl -u rackpad -f
```

Edit configuration as root, then restart Rackpad:

```bash
editor /etc/rackpad/rackpad.env
systemctl restart rackpad
systemctl is-active rackpad
```

Do not remove or rotate `RACKPAD_SECRET_KEY`. Rackpad needs the same value to
decrypt stored integration and SNMP secrets. Updates append newly introduced
variables without overwriting operator values and report unknown keys by name
only.

Run a stable update manually:

```bash
/usr/bin/update
```

The updater downloads and builds before downtime. It then stops Rackpad,
integrity-checks a SQLite snapshot, activates the new release, and verifies the
service, health and authentication APIs, SPA, and both collector downloads. A
current installation exits without restarting the service. Failed activation
restores the paired code, database, configuration, systemd assets, script
origin, and Community core pin.

The native verifier allows up to 60 seconds for service/HTTP startup,
with one-second retries and deadline-bounded HTTP/systemd calls. A failed or
stopped service aborts early. Authentication, SPA, and collector checks run only
after health succeeds. Fresh installation, candidate activation, rollback, and
snapshot-failure recovery use the same wait; persistent failure retains the
existing stop or paired-rollback behavior.

## Discovery privilege modes

Native LXC starts in `safe` mode. The command is root-only and shares the update
transaction lock:

```bash
/usr/local/sbin/rackpad-discovery-mode status
/usr/local/sbin/rackpad-discovery-mode safe
/usr/local/sbin/rackpad-discovery-mode advanced
```

`safe` fixes `DISCOVERY_MAC_SCAN_MODE=neighbor` and clears all service
capabilities. It can use the guest's existing neighbor cache but does not grant
raw network access.

`advanced` first verifies that both the LXC capability boundary and the running
guest permit `CAP_NET_RAW`, `CAP_NET_ADMIN`, and a raw packet socket. Only then
does it set discovery to `auto` and install those two capabilities for the
Rackpad service. If the outer unprivileged LXC blocks the preflight, the command
refuses the change and explains that an administrator must make an explicit
Proxmox-side policy decision. It never changes the LXC to privileged mode or
weakens its outer policy.

SNMP traps are independent of discovery mode and remain disabled by default.
To accept traps, set `SNMP_TRAP_ENABLED=1` in the environment, restart Rackpad,
and explicitly permit UDP 1162 through the Proxmox, guest, and network
firewalls. Switching discovery modes neither enables nor disables traps.

## Backup, restore, and password reset

The portable JSON export in **Users -> Backup and release state** remains the
cross-deployment backup. Native SQLite snapshots are configured at
`/opt/rackpad_data/backups`, but their schedule starts disabled. An administrator
can create a snapshot immediately or enable scheduling from that same page.
Snapshot files are created with mode `0600`.

For an offline native-database restore, first place a trusted Rackpad native
snapshot outside the live database path. Then stop the service and run the
versioned restore CLI as the service account:

```bash
systemctl stop rackpad
runuser -u rackpad -- env \
  DATABASE_PATH=/opt/rackpad_data/rackpad.db \
  node /opt/rackpad/dist-server/cli/restore-native-backup.js \
  --source /opt/rackpad_data/backups/rackpad-native-YYYYMMDDTHHMMSSZ.db
systemctl start rackpad
systemctl is-active rackpad
```

The restore command validates the source and replacement database. Keep the
pre-restore recovery file it reports until acceptance checks pass.

On builds with the machine API, the restore CLI clears service tokens,
proposals, webhook subscriptions and queued deliveries, including when
restoring a raw SQLite file. Issue new service credentials and configure
webhooks again. Builds with GWN clear its credentials and current wireless
observations. Re-enter the controller secret and collect a new snapshot.

Reset a local user's password interactively while Rackpad is stopped:

```bash
systemctl stop rackpad
runuser -u rackpad -- env \
  DATABASE_PATH=/opt/rackpad_data/rackpad.db \
  node /opt/rackpad/dist-server/cli/reset-password.js --username admin
systemctl start rackpad
```

## Rollback retention and recovery

Successful updates keep the current release and the latest three complete,
paired code/database rollback points. Older release directories are removed
only when neither active nor referenced by a retained pair. Incomplete recovery
directories are retained for diagnosis.

If automatic rollback cannot validate the previous release, Rackpad stays
stopped and prints the exact rollback directory, database snapshot,
environment backup, and previous release target. Do not delete those paths.
Inspect the journal and recovery directory and repair the reported condition.
Then retry the complete paired restore with the exact recovery path printed by
the updater:

```bash
recovery=/opt/rackpad_data/update-rollback/EXACT-DIRECTORY-FROM-UPDATE
bash -c '
  set -Eeuo pipefail
  source /usr/local/lib/rackpad/native-update.sh
  rp_restore_update_state "$1"
' _ "$recovery"
```

The restore function refuses an incomplete pair and validates the old service
before returning success. If it still fails, leave Rackpad stopped and preserve
the directory. If the database must be inspected or restored independently,
use the offline restore procedure above with the recovery directory's
`rackpad.db`, but do not start Rackpad with code other than the matching release
recorded in `active-target`.

## Controlled Docker-to-native migration

Use a fresh native LXC. Do not install over `/opt/rackpad` from an existing
Compose deployment, because the installer deliberately refuses that collision.

1. In the Docker instance, create a portable JSON export. Preserve the
   existing `RACKPAD_SECRET_KEY` securely without printing it into logs.
2. Stop the old Compose deployment before taking a protected, consistent
   copy of the database volume, including any SQLite sidecar files. Leave
   the old LXC and volume intact. Keep the two instances on separate data.
3. Install the matching Rackpad version in a fresh native LXC through the
   [tagged test procedure](#fresh-installation). Put the original secret into
   `/etc/rackpad/rackpad.env` with its existing `root:rackpad` ownership and
   `0640` mode.
4. Choose one transfer path.
   - Place a consistent SQLite snapshot at a protected temporary path and
     use the [offline restore CLI](#backup-restore-and-password-reset).
     Keep the original secret for encrypted settings that survive restore.
   - Import the portable JSON backup through **Users → Backup and release
     state**. Re-enter redacted credentials, including Discord webhooks,
     Telegram bot tokens, SMTP passwords and Docker source tokens.

   With either path, follow the service token, webhook and GWN
   reconfiguration steps above when those features are present.
5. Start the native instance and verify admin sign-in, inventory, images and
   documents, integrations, monitoring, discovery, backup creation, and both
   collector downloads.
6. Keep the old LXC stopped but recoverable until the new deployment has passed
   acceptance and its own protected backup has been tested.

Never copy a live SQLite file, silently replace the generated native secret, or
delete the old deployment during migration acceptance.
