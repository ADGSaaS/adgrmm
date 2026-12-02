# Installing ADG RMM

One script installs ADG RMM on a server and walks you through the first setup.

```bash
curl -fsSL https://github.com/adgsaas/adgrmm/releases/latest/download/install.sh | sudo bash
```

## What you need

- A server with **Ubuntu 22.04, 24.04, 26.04 or Debian 12**, 64-bit Intel/AMD, 2 GB of memory or more, 6 GB of free disk.
- Root access (`sudo`).
- A **domain name** for ADG RMM (for example `rmm.example.com`) pointing at the server. For the built-in HTTPS, ports
  **80 and 443** must be free and reachable from the internet.
- Optional: a second name for the customer portal (`portal.example.com`), and the details of an SMTP mailbox.

## What it asks

1. **How to run**: Docker (containers) or native (system services).
2. **Web address and HTTPS**: Caddy with a free Let's Encrypt certificate (it handles everything), your own reverse
   proxy such as Nginx Proxy Manager (the installer just listens on one port), or a self-signed certificate for testing.
3. **Database**: PostgreSQL 16 installed for you, or an existing PostgreSQL server.
4. **Company name and administrator** (name, email, password).
5. **Email sending (SMTP)**, optional, with a test email.
6. **Customer portal**, optional.
7. **A first customer and site**, optional, and it prints the one-line command that installs the agent on a computer.

It then downloads the release, checks its checksum, installs, starts everything, creates your administrator and applies
the settings you chose. It can be run again if it stops part way; it keeps your earlier answers.

## Behind your own reverse proxy (Nginx Proxy Manager)

Choose "I already have a reverse proxy". ADG RMM listens on one port (8080 by default). In the proxy, add a host for your
domain that forwards to `http://<this server>:8080`, **turn Websockets Support on**, and request a certificate. One entry is
enough: the installer's small router sends WebSockets to the API and everything else to the web app. For the customer
portal, add a second proxy host with the same target.

## Afterwards

```bash
sudo bash /opt/adgrmm/install.sh status            # is everything healthy?
sudo bash /opt/adgrmm/install.sh status --logs     # also writes a support bundle (secrets blanked out)
sudo bash /opt/adgrmm/install.sh upgrade           # latest release; backs up the database first, rolls back on failure
sudo bash /opt/adgrmm/install.sh upgrade --version 1.4.0
sudo bash /opt/adgrmm/current/install.sh updater   # lets Administration > Updates upgrade this server (new installs have it already)
sudo bash /opt/adgrmm/install.sh reconfigure       # new web address or portal address
sudo bash /opt/adgrmm/install.sh managed on|off    # providers: updates are managed from outside (see below)
sudo bash /opt/adgrmm/install.sh uninstall         # you choose whether to keep your data
```

Everything lives in `/opt/adgrmm`:

| Path | What |
|---|---|
| `install.conf` | the answers and generated secrets (readable by root only) |
| `config/adgrmm.env` | the API's settings |
| `secrets/` | the **data encryption key** and **job signing key**. Back these up somewhere else. |
| `data/` | uploaded files, settings, and (Docker with a local database) the database files |
| `data/agent-packages/` | the agent packages the server offers: stable, `candidate/` and `previous/` slots (see below). Kept across upgrades. |
| `backups/` | database backups taken before each upgrade (the last five are kept) |
| `releases/<version>` and `current` | the installed program files |

Without the two keys, stored passwords and encrypted backups cannot be read and agents have to be reinstalled
(see `docs/security-keys.md`).

## Agent package slots

The agent builds the server offers live in `data/agent-packages/`, outside the release folders, and the API can write to it (owned by the API's user; not world-writable):

```
data/agent-packages/windows/              stable     adgrmm-agent-windows.zip + version.json
data/agent-packages/linux/                stable     adgrmm-agent-linux-x64.tar.gz + version.json
data/agent-packages/candidate/<os>/       candidate  the same two files
data/agent-packages/previous/<os>/        previous   the same two files
```

- **New install:** stable is seeded from the release bundle's `agent-packages/`.
- **Upgrade:** for each OS the bundle's build is compared with the stable slot. A strictly newer bundle build becomes the new stable and the old stable is kept as previous. An equal or older build, or one whose `version.json` does not match its package, changes nothing, so candidate and previous survive. A missing or damaged stable slot is refilled from the bundle.
- **First upgrade from an install that served packages straight from the release folder:** stable is seeded from the packages that release was serving (the fleet sees no change), and a candidate or previous build found in that old folder is carried over, once.
- Every copy goes to a temporary file, is checked against the hash in `version.json`, and is then renamed into place, so a half-copied package is never offered. If an upgrade is rolled back, the slots go back to how they were before it.
- To test a build: copy its `windows/` or `linux/` folder (package plus `version.json`) into `data/agent-packages/candidate/<os>/` (same owner as the rest of the folder). Pilot-ring devices are offered it; **Promote candidate to everyone** and **Withdraw candidate** in Administration > Agents then work, because the folder is writable.
- `install.sh status` lists the three slots and their versions per OS. `uninstall` keeps the folder when you keep your data and removes it with everything else on purge.
- The installer's tests: `bash install/test/agent-slots.test.sh` (no install needed).

## Things worth knowing

- ADG RMM's sign-in cookie is marked secure, so use it over **HTTPS**. The plain-HTTP option exists only for a quick look.
- A new customer's people (the People tab) are invited to the portal automatically once the portal is on.
- Changing the web address (or the portal address) later: `sudo bash /opt/adgrmm/install.sh reconfigure`. It reinstalls the
  same version with the new names and, with the built-in HTTPS, updates Caddy so it gets certificates for them. If you
  change the portal address in Administration > Client Portal, run `reconfigure` afterwards so the built-in HTTPS knows the
  name (with your own proxy, just add the name there).
- The agents ship inside the release when the bundle was built with `--agents` (see below). Without them the first-customer
  step explains how to add them.

# Building a release (for the ADG RMM team)

The installer downloads a **release bundle** from GitHub Releases: `adgrmm-linux-x64.tar.gz`, `SHA256SUMS`,
`version.txt` and `install.sh`.

```bash
# On Linux, or WSL, from the backend repository, with the web app repository next to it:
install/build-release.sh --version 1.4.0 --agents ./agent-packages --publish
```

`--agents` is a folder holding `windows/` and `linux/` (each with its package and `version.json`), produced by
`agents/build-packages.ps1` or the agent build workflow. `--publish` creates the GitHub release with the GitHub CLI.

Without Linux: run the same script in Docker (the command is in the header of `build-release.sh`), or use the
**Release** workflow in `.github/workflows/release.yml`, which does it on GitHub and needs a `FRONTEND_REPO_TOKEN`
secret that can read the web app repository.

The web app is built once with placeholder addresses; `install.sh` swaps in the real address on each server, so one
bundle serves every installation.

## Several installs on one server (Docker mode)

A hosting provider can run many separate installs on one server. Give each one its own folder, compose project name and local API port, and its own proxy port:

```bash
sudo ADG_HOME=/srv/tenants/acme ADG_PROJECT=acme ADG_API_PORT=19001 bash install.sh
```

- `ADG_HOME` is the install folder (default `/opt/adgrmm`). Once installed, the `install.sh` inside that folder manages that install by itself, so `status`, `upgrade` and `uninstall` work from any directory.
- `ADG_PROJECT` is the Docker Compose project name (default `adgrmm`). Use lower-case letters, digits, `-` and `_`.
- `ADG_API_PORT` is the API's port on this server's loopback address (default `3001`). Each install needs a different one, and it must differ from that install's proxy port.

Each install has its own database, keys and containers. The packaged images are shared between installs of the same version. The default single install is unchanged.

## Installing without questions (answers file)

For automation, put the answers in a file and pass it with `--answers`. The installer then asks nothing and needs no terminal:

```bash
sudo bash install.sh --answers /root/acme.answers --delete-answers --yes
```

The file holds `KEY=VALUE` lines. It is never run as a script, only read, and unknown keys are refused so typos do not go unnoticed. Because it contains the administrator's password it must be readable by its owner only (`chmod 600`), and `--delete-answers` removes it once it has been read.

| Key | Meaning |
|---|---|
| `DOMAIN` | The web address (required). |
| `TLS` | `2` your own proxy (default), `1` Caddy with Let's Encrypt, `3` Caddy with a self-signed certificate. |
| `EDGE_PORT` | The port your proxy forwards to (required when `TLS=2`). |
| `PUBLIC_HTTPS` | `true` (default) if the proxy serves the address over HTTPS. |
| `PROXY_ON_OTHER_MACHINE` | `true` if the proxy is not on this server (listens on all addresses). |
| `ACME_EMAIL` | Required when `TLS=1`. |
| `DB_MODE` | `local` (default) or `external`, with `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_SSL`. |
| `COMPANY`, `ADMIN_FIRST`, `ADMIN_LAST`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The company and the first administrator (the password needs at least 10 characters). |
| `SMTP_HOST`, `SMTP_SECURITY`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SEND_TEST_EMAIL` | Optional email sending. |
| `PORTAL_DOMAIN` | Optional customer portal address. |
| `MANAGED` | `1` for provider-managed updates (same as `ADG_MANAGED=1`; see below). |
| `CUSTOMER`, `SITE` | Optional first customer and site. |

`--yes` answers the confirmation questions of the other commands too, so `upgrade` and `uninstall` also run without a terminal. `uninstall` deletes data only when you give `--yes` together with `--purge`; with `--yes` alone it keeps the data.

## Upgrading from the console

Administration > Updates shows when a newer stable release exists and has an **Upgrade now** button (Owner, or anyone given the "Upgrade the server" right). It works through a small root helper (`adgrmm-updater.path` and `.service`, installed by `install.sh install`, refreshed by every `upgrade`, or added to an existing install with `install.sh updater`). The helper checks the release itself and then runs `install.sh upgrade --version X --yes`, so the database backup, checksum check and rollback are the same as on the command line. The server needs systemd for this; otherwise the page shows the command to run. Set `ADG_UPDATE_CHECK=off` in `config/adgrmm.env` for a server that must never call out. Details: [docs/changes/updater.md](../docs/changes/updater.md).

## Managed updates (providers)

A provider that upgrades its installs from outside (ADG RMM Cloud's control plane, with canary installs and maintenance windows) runs them in managed mode, so the console offers no upgrade of its own. Set `ADG_MANAGED=1` for `install.sh` (install, `upgrade`, `reconfigure`); it is remembered as `MANAGED=1` in `install.conf`, and `ADG_MANAGED=0` turns it off. In managed mode no console upgrade helper is installed and an existing one (units, root script, inbox folder) is removed, the backend gets `ADG_MANAGED_UPDATES=1` and shows no update check, banner or Upgrade button, `status` says "Updates are managed by the provider (control plane)", and `install.sh updater` refuses. `install.sh upgrade` on the command line works as always.

To convert an install that already exists, without waiting for an upgrade:

```bash
sudo ADG_HOME=/opt/adgrmm-acme ADG_PROJECT=acme bash install.sh managed on    # off to go back
```

It saves the flag, removes the helper, rewrites the backend's environment and restarts the backend. Details and tests: [docs/changes/managed.md](../docs/changes/managed.md).
