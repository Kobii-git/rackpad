# Rackpad Installation Guide

Current stable release: `v1.9.1` ([upgrade notes](docs/releases/v1.9.1.md)).
The [v1.10.0-beta.0 notes](docs/releases/v1.10.0-beta.0.md) cover the testing
image. The rolling `dev` image now follows `1.10.0-dev`. Before moving a
schema-54 dev installation to schema 65, keep a consistent pre-upgrade
database snapshot paired with the previous dev image, configuration, and
encryption key. Use that pair for rollback.
Use [GitHub Releases](https://github.com/Kobii-git/rackpad/releases) to confirm
the immutable tag and published artifacts before installation.

Rackpad is easiest to run from Docker. You can either pull the published image
without cloning the repo, or clone the repo and build it yourself.

## Which Install Should I Use?

- **Linux server or VM:** Use Docker and pull the published image.
- **Proxmox:** Use the documented Docker-in-LXC path. A first-party native LXC
  candidate is intended for disposable testing, and remains pre-release until its
  real-guest, update/rollback, soak, and stable gates pass.
- **Windows:** Use Docker Desktop with the published image.
- **Development/source build:** Clone `main` and build locally.

## Main Branch Or Version Tag?

- `main` is the stable source branch and is fine for cloning the latest stable code.
- `RACKPAD_TAG=1.9.0` pins the Docker image to a known release. Git tags use
  the `v` prefix, but Docker image tags do not.
- `RACKPAD_TAG=latest` follows the newest published stable GHCR image and is
  convenient for quick installs or test labs.
- `beta` is for testing newer changes before they are promoted.
- For production-style installs, keep `RACKPAD_TAG` pinned and change it only when you intentionally update.

GHCR can show `unknown/unknown` entries beside the linux/amd64 and linux/arm64
images. Those entries are non-runnable SLSA provenance and SPDX SBOM
attestations, not additional Rackpad runtime architectures.

Manual examples below download stable manifests from `main`. For beta, download
from `beta`; for a pinned version, use its matching `v`-prefixed Git tag. Keep the
manifest and image version paired. The maintenance installer resolves `latest`
to `main`, `beta` to `beta`, `dev` to `dev`, and complete version tags to matching
Git tags; custom images use the stable manifest.

## Before upgrading to 1.8.6

Version 1.8.6 pins the production image to patched Node 22.23.4 and updates
compatible security dependencies. Schema remains 55; existing configuration,
authentication and storage behavior are unchanged. Older published images retain
their original runtime until replaced. Native deployments must update Node
separately. See the [1.8.6 release notes](docs/releases/v1.8.6.md) and retain a
consistent database/configuration/key snapshot with the previous image.
Installations upgrading from older releases must also follow the precautions below.

## Before upgrading to 1.8.5

Version 1.8.5 adds room/rack header colors and per-device name placement,
advancing the SQLite schema from 54 to 55. Existing headers keep their theme
colors and device names keep their upper-right position. Logical/native backups preserve the settings;
older logical backups use the original defaults. Keep a consistent pre-upgrade
backup and matching previous image. Downgrade is unsupported; rollback restores
the previous image with its paired pre-upgrade database. Verify saved colors/name
placement, inventory, administrator access, connected ports, monitoring and restart
persistence after upgrading. Configuration is
described in the [Visualizer guide](docs/VISUALIZER.md). See the
[1.8.5 release notes](docs/releases/v1.8.5.md); installations upgrading from
1.8.3 or earlier must also follow the precautions below.

## Before upgrading to 1.8.4

- Stop writes and retain a protected, consistent pre-upgrade database/volume
  snapshot, configuration, original `RACKPAD_SECRET_KEY` and matching old image.
- Stable 1.8.3 uses schema 51. This release advances to schema 54: saved cable
  routing (52), opt-in MCP tokens (53), and independent stack-member layouts (54).
  Existing device snapshots remain unchanged until template preview/apply.
- MCP remains disabled by default. Tokens are scoped, expire, and are excluded
  from backups; restore revokes them. Review [MCP guidance](docs/MCP.md) before enabling it.
- Bind mounts retain host ownership. A Compose `user: "UID:GID"` override needs
  matching writable directory/file ownership; `PUID`/`PGID` are unsupported.
- Verify administrator access, lab isolation, inventory, connected ports,
  monitoring and data persistence after upgrading.
- Migrations are forward-only. Rollback restores the old image with its paired
  pre-upgrade database/configuration/key; never open schema-54 data with 1.8.3.

See the [1.8.4 release notes](docs/releases/v1.8.4.md). For installations older
than 1.8.3, also follow the security precautions below.

## Before upgrading to 1.8.3

- Back up the database/volume and configuration together. Retain the original
  `RACKPAD_SECRET_KEY`. Migration 50 needs a key to encrypt existing inline SNMP
  communities and aborts atomically if it is missing. A lost key requires secret
  re-entry; generating a replacement cannot recover old encrypted values.
- Replace hop-count proxy settings with controlled IPs/CIDRs.
- Configure a trusted OIDC administrator subject/group and verify local recovery
  access. Old OIDC sessions are revoked and roles are recalculated on next login;
  email-based rules require boolean `email_verified: true`.
- Traps default off. Enable them explicitly if needed and reconfigure
  historical source credential links. Never expose UDP 1162 by accident.
- Schema 51 adds stack members and nullable port assignments. Published migrations
  49 and 50 remain unchanged, with security conversion at 50. Existing ordinary
  switches stay ordinary; do not run older binaries on schema-51 data.
- Migrations are forward-only. Roll back using the old image **and** its paired
  pre-upgrade database/configuration snapshot, never an older image alone.

See the [security upgrade notes](docs/releases/v1.8.2-beta.4-test-notes.md) and
[1.8.3 release notes](docs/releases/v1.8.3.md).

### Maintenance installer preservation

The installer validates the selected canonical manifest before
changing deployment files. It preserves an existing `.env` byte-for-byte and
reuses the existing Compose project directory and `rackpad_data` volume. The
legacy generated manifest is recognized by its exact checksum; a protected
`compose.yml.backup.*` copy is retained before atomic replacement. Subsequent
installer-managed files are tracked by `compose.yml.installer.sha256`.

A customized manifest is never overwritten or started automatically: merge the
adjacent `compose.yml.proposed.*` environment entries while retaining your mounts,
ports, project name, and hardening. Unknown existing state without `.env` is
refused. Only a verified empty deployment gets a generated key. Restore existing
configuration and keys before retrying an upgrade. Do not post environment files
or rendered Compose configuration in support reports. Supplied keys are written
in single quotes and verified against Compose after inherited overrides are
cleared; mismatches abort before pull or replacement. Accepted leading/trailing
spaces and ` #` sequences are preserved exactly. Unsupported characters require
manual `.env` configuration; parser failures never print secret-bearing lines.

## Common Settings

Rackpad uses this environment file for Docker installs:

```bash
RACKPAD_IMAGE=ghcr.io/kobii-git/rackpad
RACKPAD_TAG=latest
RACKPAD_PORT=3000
MONITOR_INTERVAL_MS=300000
TRUST_PROXY=0
TRUSTED_HOSTS=
TRUSTED_ORIGINS=
```

Most users only change:

- `RACKPAD_PORT`: host port to expose, default `3000`.
- `RACKPAD_TAG`: release version to run, for example `1.9.0`, or `latest` for
  the newest stable GHCR image.
- `TRUST_PROXY`, `TRUSTED_HOSTS`, `TRUSTED_ORIGINS`: set these when using a reverse proxy.

Set and retain `RACKPAD_SECRET_KEY` before saving encrypted integration or SNMP
credentials. It is also required for inline SNMP communities. All supported
environment variables are listed in [`.env.example`](./.env.example) and reach
the process through each shipped Compose file. The normal Compose profiles do
not publish UDP 1162; add an explicit `1162:1162/udp` mapping only when external
SNMP traps must reach Rackpad, or use the privileged host-discovery profile.

Rackpad stores its SQLite database in the Docker volume `rackpad_data`.

### Bind mounts and container users

For standard Docker deployments, the image runs as non-root UID `10001`.
The group ID is assigned when the image is built; do not assume it is `10001`.
Docker bind mounts retain the host directory's ownership, so replacing the named
volume with a host path requires preparing that directory, even on a fresh install.
The image's build-time ownership of `/data` cannot change a mounted host directory.

From your Compose project directory, inspect the configured service identity and
prepare a **new, empty** data directory before replacing the mount:

```bash
rackpad_uid=$(docker compose run --rm --no-deps --entrypoint id rackpad -u)
rackpad_gid=$(docker compose run --rm --no-deps --entrypoint id rackpad -g)
sudo install -d -o "$rackpad_uid" -g "$rackpad_gid" -m 0700 /opt/rackpad/data
```

Replace the existing `/data` entry in the `rackpad` service, retaining the other
settings. This long syntax refuses a missing host directory:

```yaml
volumes:
  - type: bind
    source: /opt/rackpad/data
    target: /data
    bind:
      create_host_path: false
```

To use a different non-root identity, add `user` directly under the service,
at the same indentation as `image` and `environment`:

```yaml
services:
  rackpad:
    user: "1000:1000"
```

Use your intended numeric UID and GID in place of `1000:1000`. With that setting
in place, the identity commands above return the override. `PUID` and `PGID`
environment variables are **not supported** and do not change the process user.
Retain the read-only root filesystem, `/tmp` tmpfs and `no-new-privileges` settings.
Custom users also need write access to any configured native-backup directory.

For an existing installation, stop Rackpad and back up its data and configuration
together before changing mounts or ownership. Changing to an empty host directory
starts a separate empty installation; it does not move the named volume's data.
Preserve or restore the existing database into the intended mount. The directory
and existing `rackpad.db`, `rackpad.db-wal` and `rackpad.db-shm` files, when present,
must be accessible to the selected identity. Never copy a live SQLite database or
use world-writable permissions to work around access failures. Recreate the
container after the configuration change and verify the existing inventory.

These instructions cover standard Docker profiles on Linux. Rootless Docker,
user-namespace remapping and network filesystems may require host-side ID or ACL
configuration. The explicitly privileged host-discovery profile runs as root;
see [discovery storage ownership](docs/DOCKER_DISCOVERY.md#storage-ownership)
before switching between profiles.

### Host and container HTTP ports

With standard bridge networking, `RACKPAD_PORT=3006` publishes host port 3006
to container port 3000 (`3006:3000`). Rackpad still listens on `PORT=3000`
inside the container. This is the usual way to avoid a host-port conflict,
including in Unraid: change the host port and leave the container port at 3000.

If the internal listening port must also change, edit the existing `rackpad`
service's `PORT` value and replace its HTTP port mapping together. For example,
these entries use port 3006 on both sides (retain the other service settings):

```yaml
environment:
  PORT: 3006
ports:
  - "3006:3006"
```

For a direct Docker or Unraid installation, likewise set the container
environment variable `PORT=3006` and map host port 3006 to container port 3006.
Changing only the mapping does not change the port where Rackpad listens.
Host-discovery Compose uses host networking without a port mapping;
`RACKPAD_PORT=3006` sets its listening `PORT` to 3006 directly.

The image and Compose healthchecks in current source read `PORT` inside the
container and use the server's numeric parsing and fallback to 3000. Published
v1.8.3 images and their standard Compose manifests still probe port 3000. For
those installations, use `3006:3000` with `PORT=3000`, or replace the container's
healthcheck with the port-aware check from the current release Compose source.

When updating an existing deployment, update any Compose or Unraid healthcheck
override too: it takes precedence over the image's healthcheck, so replacing
the image alone does not replace a hardcoded override. Recreate the container
after changing its configuration, retaining its existing data volume.

### Native SQLite snapshots (optional)

![Rackpad Administration native-backup panel showing a configured capture-only SQLite snapshot](./docs/screenshots/admin-backups.png)

The JSON backup in **Users → Backup and release state** remains the portable
backup format. Rackpad can additionally create native SQLite snapshots when the
operator mounts a dedicated directory and sets `RACKPAD_NATIVE_BACKUP_DIR` to
its path inside the container. For example, add this service volume:

```yaml
services:
  rackpad:
    volumes:
      - rackpad_data:/data
      - /srv/rackpad-native:/backups
```

Then set `RACKPAD_NATIVE_BACKUP_DIR=/backups`. Rackpad never creates or chooses
the host directory. An administrator can enable the schedule in the Users page;
the defaults are disabled, every 24 hours, with seven snapshots retained.
Create-now, list, download, and delete operations are restricted to admins and
to Rackpad-generated `rackpad-native-*.db` files in that directory.

Create the host directory for the configured service identity and restrict it
before mounting it (run these from the Compose project directory):

```bash
rackpad_uid=$(docker compose run --rm --no-deps --entrypoint id rackpad -u)
rackpad_gid=$(docker compose run --rm --no-deps --entrypoint id rackpad -g)
sudo install -d -o "$rackpad_uid" -g "$rackpad_gid" -m 0700 /srv/rackpad-native
```

Rackpad creates snapshot files with mode `0600`.

Native snapshots contain all durable SQLite state, including infrastructure
inventory, embedded documentation and device images, password hashes, and
encrypted secret values. Protect the mounted directory like the live database:
restrict host access, encrypt storage where appropriate, and include it in the
same retention and disposal controls as other sensitive backups.

## Linux Install

### 1. Install Docker

Ubuntu/Debian with distribution packages (`docker-compose-v2` availability depends
on the OS release):

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git docker.io docker-compose-v2
sudo systemctl enable --now docker
```

If your distribution does not provide Compose v2, follow the official
[Docker Engine installation](https://docs.docker.com/engine/install/) and
[Compose plugin installation](https://docs.docker.com/compose/install/linux/).
`docker-compose-plugin` requires Docker’s package repository to be configured;
do not mix Docker CE and distribution Engine packages. Verify `docker compose version`.

Optional: allow your user to run Docker without `sudo`.

```bash
sudo usermod -aG docker "$USER"
newgrp docker
```

### 2A. Run Straight From Docker, No Git Clone

```bash
sudo mkdir -p /opt/rackpad
cd /opt/rackpad
sudo curl -fsSLo compose.yml https://raw.githubusercontent.com/Kobii-git/Rackpad/main/docker-compose.release.yml
```

Create `.env`:

```bash
sudo tee .env >/dev/null <<'EOF'
RACKPAD_IMAGE=ghcr.io/kobii-git/rackpad
RACKPAD_TAG=latest
RACKPAD_PORT=3000
MONITOR_INTERVAL_MS=300000
TRUST_PROXY=0
TRUSTED_HOSTS=
TRUSTED_ORIGINS=
EOF
```

Deploy:

```bash
sudo docker compose pull
sudo docker compose up -d
sudo docker compose ps
```

If this is a quick lab install and you want Rackpad to follow the newest stable
published image, set `RACKPAD_TAG=latest` in `.env` instead of a fixed version.

If subnet discovery returns no hosts or no MAC addresses in Docker, especially
inside a Proxmox LXC, use the host-network discovery compose variant:

```bash
cd /opt/rackpad
sudo curl -fsSLo compose.host-discovery.yml https://raw.githubusercontent.com/Kobii-git/Rackpad/main/docker-compose.host-discovery.yml
sudo docker compose -f compose.host-discovery.yml pull
sudo docker compose -f compose.host-discovery.yml up -d
```

For manual/Arcane-managed compose stacks, the service needs host networking,
`NET_RAW`, `NET_ADMIN`, and sometimes root inside the container. See
[`docs/DOCKER_DISCOVERY.md`](./docs/DOCKER_DISCOVERY.md).

Open:

```text
http://SERVER_IP:3000
```

### 2B. Clone The Repo And Build Locally

Use this if you want the source on the server or want to build the image locally.

```bash
cd /opt
sudo git clone https://github.com/Kobii-git/Rackpad.git rackpad
cd /opt/rackpad
sudo git pull --ff-only origin main
sudo cp .env.example .env
sudo docker compose up --build -d
```

To build an exact release instead of current `main`:

```bash
sudo git checkout v1.9.0
sudo docker compose up --build -d
```

## Proxmox Install

Docker inside an LXC remains the supported general path below. The non-Docker
helper and operator controls are documented in
[`docs/PROXMOX_NATIVE_LXC.md`](./docs/PROXMOX_NATIVE_LXC.md), including the exact
experimental beta.5 test procedure. It is not a supported production installer
until the staged validation and stable-release gates are complete.

Recommended layout:

- Debian 12 or Ubuntu 24.04 LXC
- 2 vCPU minimum
- 2 GB RAM minimum, 4 GB preferred
- 8 GB disk minimum, 16 GB preferred
- Static DHCP lease or fixed IP recommended

### 1. Create The LXC

Create a normal Debian/Ubuntu LXC in Proxmox.

### 2. Enable Nesting

From the Proxmox UI:

1. Select the container.
2. Open `Options`.
3. Open `Features`.
4. Enable `Nesting`.
5. Restart the container.

Or from the Proxmox host shell:

```bash
pct set <CTID> -features nesting=1,keyctl=1
pct reboot <CTID>
```

Replace `<CTID>` with your container ID.

### 3. Install Rackpad Inside The LXC

Enter the LXC shell, then use the Linux install flow.

Fast path:

```bash
apt-get update
apt-get install -y curl ca-certificates
curl -fsSL https://raw.githubusercontent.com/Kobii-git/Rackpad/main/scripts/install-docker.sh | bash
```

Manual path:

```bash
apt-get update
apt-get install -y ca-certificates curl docker.io docker-compose-v2
systemctl enable --now docker
mkdir -p /opt/rackpad
cd /opt/rackpad
curl -fsSLo compose.yml https://raw.githubusercontent.com/Kobii-git/Rackpad/main/docker-compose.release.yml
```

Then create `.env` and deploy exactly like the Linux no-clone install.

More detail: [docs/PROXMOX.md](./docs/PROXMOX.md)

## Windows Install

Docker Desktop is the recommended Windows path.

### 1. Install Docker Desktop

Install Docker Desktop for Windows and make sure it is using Linux containers.

### 2. Create The Rackpad Folder

Open PowerShell:

```powershell
New-Item -ItemType Directory -Force C:\Rackpad | Out-Null
Set-Location C:\Rackpad
Invoke-WebRequest `
  -Uri "https://raw.githubusercontent.com/Kobii-git/Rackpad/main/docker-compose.release.yml" `
  -OutFile "compose.yml"
```

### 3. Create `.env`

```powershell
@'
RACKPAD_IMAGE=ghcr.io/kobii-git/rackpad
RACKPAD_TAG=latest
RACKPAD_PORT=3000
MONITOR_INTERVAL_MS=300000
TRUST_PROXY=0
TRUSTED_HOSTS=
TRUSTED_ORIGINS=
'@ | Set-Content -Encoding ascii .env
```

### 4. Deploy

```powershell
docker compose pull
docker compose up -d
docker compose ps
```

Open:

```text
http://localhost:3000
```

For access from another machine on your LAN, use the Windows host IP and allow
TCP `3000` through Windows Firewall if needed.

### Windows Source Build

This is mainly for development. Use Node `22 LTS`.

```powershell
git clone https://github.com/Kobii-git/Rackpad.git C:\Rackpad-src
Set-Location C:\Rackpad-src
npm install
npm run build
$env:HOST="0.0.0.0"
$env:PORT="3000"
$env:DATABASE_PATH="$PWD\rackpad.db"
npm start
```

If `better-sqlite3` fails during `npm install`, install Visual Studio Build
Tools or use Docker Desktop instead.

## First Run

1. Open Rackpad in the browser.
2. Create the first admin account.
3. Choose empty setup or demo data.
4. Start adding racks, devices, VLANs, IPAM, monitoring, WiFi, and compute data.

## After Install: Common Workflows

### Import Hyper-V Inventory

Use this when you have a Hyper-V host and want Rackpad to stage VMs, vNICs,
VLANs, IPs, power state, guest OS, CPU, memory, and disk data before importing.

1. Open Rackpad -> `Imports` and click `Download collector`, or copy
   [scripts/collect-hyperv.ps1](./scripts/collect-hyperv.ps1) to the Hyper-V host.
2. Open PowerShell as Administrator on the Hyper-V host.
3. Run:

```powershell
powershell -ExecutionPolicy Bypass -File .\collect-hyperv.ps1 -OutputPath .\rackpad-hyperv-inventory.json -IncludeHostAdapters
```

4. Upload `rackpad-hyperv-inventory.json` in Rackpad -> `Imports`.
5. In the host panel, choose `Auto match or create` or select an existing
   Rackpad device to import the VMs under.
6. Edit any staged host or VM fields that Hyper-V could not report.
7. Select the categories to import, then click `Import selected`.

Full details: [docs/HYPERV_IMPORT.md](./docs/HYPERV_IMPORT.md)

### Import Proxmox Inventory

Use this when you have a Proxmox VE node and want Rackpad to stage QEMU VMs,
LXC containers, bridges, vNICs, VLANs, MACs, IPs, power state, CPU, memory, and
disk data before importing.

1. Open Rackpad -> `Imports` and click `Download` in the Proxmox card, or copy
   [scripts/collect-proxmox.sh](./scripts/collect-proxmox.sh) to the Proxmox node.
2. Run the collector on the Proxmox node:

```bash
chmod +x ./collect-proxmox.sh
sudo ./collect-proxmox.sh --output ./rackpad-proxmox-inventory.json
```

3. Upload `rackpad-proxmox-inventory.json` in Rackpad -> `Imports`.
4. In the host panel, choose `Auto match or create` or select an existing
   Rackpad device to import the workloads under.
5. Edit any staged host, VM, or container fields that Proxmox could not report.
6. Select the categories to import, then click `Import selected`.

Full details: [docs/PROXMOX_IMPORT.md](./docs/PROXMOX_IMPORT.md)

### Export Reports

Open Rackpad -> `Reports`.

Use:

- `Print / PDF` to open the browser print dialog and save a polished PDF.
- `Excel workbook` to download an Excel-compatible multi-sheet workbook.
- `Full CSV` or section CSV buttons for spreadsheet-friendly raw data.

Full details: [docs/REPORTS.md](./docs/REPORTS.md)

### View Rack And Cable Relationships

Open Rackpad -> `Visualizer`.

Use it to inspect rack-mounted gear, loose room equipment, linked ports, cable
paths, and connected device context. The visualizer is generated from existing
Rackpad inventory, so add devices, ports, and cables first.

Full details: [docs/VISUALIZER.md](./docs/VISUALIZER.md)

### Configure OIDC Login

Rackpad can keep local users enabled while also offering OIDC sign-in through an
IdP such as Authentik, Pocket ID, Authelia, or Keycloak.

Set the OIDC environment variables in `/opt/rackpad/.env`, restart the
container, then use the provider login button on the sign-in screen. For
Authentik, the issuer is usually the application/provider path, for example:

```bash
OIDC_ENABLED=1
OIDC_LABEL=Authentik
OIDC_ISSUER_URL=https://authentik.example.com/application/o/rackpad
OIDC_CLIENT_ID=<client-id>
OIDC_CLIENT_SECRET=<client-secret>
OIDC_REDIRECT_URI=https://rackpad.example.com/api/auth/oidc/callback
OIDC_DEFAULT_ROLE=viewer
OIDC_ADMIN_GROUPS=admin
```

If provider setup returns an HTTP 404, temporarily set `OIDC_DEBUG=1` and test
`OIDC_ISSUER_URL/.well-known/openid-configuration`.

Full details: [docs/OIDC.md](./docs/OIDC.md)

### Write Runbooks And Attach Images

Open Rackpad -> `Docs` for Markdown runbooks and notes. Open a device detail
page -> `Images` to attach room, rack, label, or cabling reference images.

Full details: [docs/DOCUMENTATION.md](./docs/DOCUMENTATION.md)

## Update Rackpad

Before updates, download a backup from:

```text
Users -> Backup and release state -> Download backup
```

The logical backup includes the schema version, users, and per-lab permission
grants. It deliberately excludes active sessions, so every user signs in again
after restore. For important installations, also snapshot the `rackpad_data`
volume before upgrading.

Docker update:

```bash
cd /opt/rackpad
sudo docker compose pull
sudo docker compose up -d
```

Windows Docker Desktop update:

```powershell
Set-Location C:\Rackpad
docker compose pull
docker compose up -d
```

To update to a newer pinned release, change `RACKPAD_TAG` in `.env`, then run
the same pull/up commands. To always pull the newest stable image, set
`RACKPAD_TAG=latest`.

Database migrations are forward-only. Do not run an older image against a
database that has already been upgraded. Rollback requires restoring the
pre-upgrade database/volume snapshot and then starting the matching older image;
an older Rackpad version rejects logical backups from a newer schema.

### Offline native restore

Stop Rackpad before restoring a native snapshot. With the backup directory
mounted as shown above, run the restore CLI in a one-off container:

```bash
cd /opt/rackpad
sudo docker compose stop rackpad
sudo docker compose run --rm --no-deps rackpad node dist-server/cli/restore-native-backup.js --source /backups/rackpad-native-YYYY-MM-DDTHH-MM-SS.db
sudo docker compose up -d rackpad
```

The command rejects symlinks, the active database itself, corrupt SQLite files,
and databases that do not match the current Rackpad schema. Restore an older
native snapshot with its matching Rackpad image first, then upgrade normally.
The CLI writes a timestamped `rackpad-pre-restore-*.db`
safety copy beside the active database, preserves permissions, and replaces the
database atomically on the same filesystem. Restart Rackpad manually afterward.
To roll back, stop Rackpad again and run the same command with the safety copy as
the source. Test this process with disposable data before relying on it. The
offline restore CLI is supported in the shipped Linux container; Windows
operators should use the Docker command above rather than native Node execution.

## Admin Password Recovery

If a local Rackpad user password is lost, reset it from inside the Docker
container. The command prompts twice and does not echo the password:

```bash
cd /opt/rackpad
sudo docker compose exec rackpad node dist-server/cli/reset-password.js --username admin
```

If you run the container without Compose:

```bash
sudo docker exec -it rackpad node dist-server/cli/reset-password.js --username admin
```

The command only works for local password accounts and invalidates active
sessions for that user. OIDC users must reset passwords in the identity
provider.

## Stop Or Remove

Stop but keep data:

```bash
docker compose down
```

Delete the app container and database volume:

```bash
docker compose down -v
```

Only use `down -v` if you are okay deleting Rackpad's stored data.

## Reverse Proxy And TLS

Keep Rackpad private, behind a VPN, or behind a TLS reverse proxy.

**Older v1.8.0:** `TRUST_PROXY=1` trusts one controlled proxy hop; `2` trusts two
(up to 10). Truthy aliases mean one hop. Restrict direct access to the app.

**Stable v1.8.3 (and 1.8.2 beta.4 onward):** use the explicit IPs/CIDRs of controlled proxies.
Numeric hop counts and truthy aliases disable trust with a startup warning.
Replace old values before upgrading. For example, if the final proxy really
connects from `172.18.0.2`:

```bash
TRUST_PROXY=172.18.0.2
TRUSTED_HOSTS=rackpad.example.com
TRUSTED_ORIGINS=https://rackpad.example.com
```

Use `TRUST_PROXY=0` when no proxy is trusted. Permit application-port traffic only
from controlled proxies and overwrite client-supplied forwarding headers at the
public edge. Do not substitute universal CIDRs for an explicit trust boundary.

Included examples:

- [deploy/Caddyfile.example](./deploy/Caddyfile.example)
- [deploy/nginx-rackpad.conf](./deploy/nginx-rackpad.conf)

Your final proxy hop should pass:

- `Host`
- `X-Forwarded-Host`
- `X-Forwarded-Proto`
- `X-Forwarded-For`

## Troubleshooting

### Database access fails with a bind mount

`SqliteError: unable to open database file`, a read-only database error, or the
`Database access failed` startup hint can mean that the data directory is missing
or inaccessible to the container user. Check the effective UID/GID and ownership
of both the directory and existing SQLite files using the
[bind-mount instructions](#bind-mounts-and-container-users). A fresh directory
can have the wrong ownership too. Adding `PUID`/`PGID` does not fix it, and running
the ordinary profile as root is unnecessary.

### Direct URLs return JSON errors

If `/cables`, `/compute`, or `/ipam` returns JSON instead of the app, update to
a current release and restart the container.

### Check Container Status

Linux/Proxmox:

```bash
cd /opt/rackpad
sudo docker compose ps
sudo docker compose logs -f
```

Windows:

```powershell
Set-Location C:\Rackpad
docker compose ps
docker compose logs -f
```

### Port 3000 Is Not Reachable

Check the host firewall, Proxmox firewall, router/firewall rules, Windows
Firewall, or change `RACKPAD_PORT` in `.env`.

### Native Install Fails At `better-sqlite3`

Use Node `22`. On Linux, install build tools:

```bash
sudo apt-get install -y build-essential python3
npm install
```

On Windows, use Docker Desktop unless you are comfortable installing native
build tools.

## Native Node deploy

For manually managed deployments, install Node 22.23.4 or a newer Node 22 release
and native build prerequisites,
run `npm ci`, `npm run build`, then `npm start`. Configure `HOST`, `PORT`,
`DATABASE_PATH`, and the existing encryption key through a protected environment
file. Create the data directory with ownership for the service user.

Native deployments must update their installed Node runtime separately to receive
the Brotli security fix. Updating Rackpad's source or Docker base does not update
the host runtime; verify `node --version` under the service account.

The root [rackpad.service](rackpad.service) is a generic systemd example to adapt
for a manual installation. The managed native Proxmox helper installs its own
version-aligned unit; do not replace it with this example.

## Release Channels

- `main`: stable source branch
- `beta`: pre-release testing branch
- `vX.Y.Z`: pinned releases

See [CHANGELOG.md](./CHANGELOG.md) for version history.
