# Update checker and one-click upgrade

The server now notices when a newer stable release exists, tells the people who manage the system, and can upgrade itself from
Administration > Updates.

## What changed

- **Update check** (`backend/src/updates/`). At startup (after about 90 seconds), then every 12 to 24 hours (random), and on "Check now", the
  server asks the place the install came from: GitHub Releases of `ADG_REPO` (default `adgsaas/adgrmm`) or, when `ADG_RELEASE_BASE` is set, that
  server's `version.txt`. One plain GET, generic User-Agent (`adgrmm-update-check`), no cookies or tokens, nothing about the install. https only
  for GitHub, 10 s timeout, size limits (1 MB GitHub, 64 KB base), redirects only to `api.github.com`/`github.com` (or the same host for a
  release base). Drafts and prereleases are ignored; versions are compared as numbers; the same or an older version is never offered.
  The answer is stored in `update_check_state`. A failed check keeps the last good answer and is shown quietly on the page.
- **Switch it off**: Administration > Updates > "Check for new versions", or `ADG_UPDATE_CHECK=off` in the server's environment (wins over the setting).
- **Banner and badge**: people holding `settings.environment.read` (Owner, Administrator) see "ADG RMM 0.3.1 is available. You are on 0.3.0. See
  what is new / Upgrade" at the top of the console; dismissal is stored per person and version. A dot marks Administration and the Updates tab.
  Ordinary technicians never call the endpoint. In the demo the page shows a sample and nothing is inert-breaking (no banner, no outgoing calls).
- **Updates tab** (Administration > Infrastructure): versions, last check, release notes (rendered as a safe Markdown subset), Check now,
  Upgrade now with a plain confirmation, a live progress panel that keeps polling while the server restarts, rollback status and log tail,
  history, automatic upgrades.
- **Right**: `system.upgrade` ("Upgrade the server"). Owner holds it; an administrator needs it granted in Roles. Changing the automatic upgrade
  needs it too; "Check now" and the check switch need `settings.write`. Sessions only (no API keys), never cached, audited.
- **Automatic upgrades** (off by default): patch only / minor and patch / all, a window (hours, weekdays, server time zone shown), never while
  an upgrade runs, not retried for a version it already tried in the last week. Result email: template `system_upgrade_result`
  (Administration > Templates), sent to the email notification channels, or the Owners if there are none.
- **Audit**: `system.upgrade.request` (who, from, to, kind; refusals as failures), `system.upgrade.result` (outcome, exit code, rolled back),
  `system.update_settings.change`.

## Managed installs

Installs that a provider upgrades from outside (ADG RMM Cloud) run in **managed updates** mode (`ADG_MANAGED=1` for the installer): no helper is installed (an existing one is removed), the backend does not check for releases and refuses every write on this page, the banner and dot never show and Administration > Updates shows only a card saying the provider keeps the console up to date. See [managed.md](managed.md).

## How the upgrade runs

The server (a container in Docker mode, an unprivileged user in native mode) cannot run the installer. A small root helper does:

```
console  --writes-->  <ADG_HOME>/data/updater/inbox/request.json
systemd  adgrmm-updater.path (PathExists)  -->  adgrmm-updater.service (root, oneshot)  -->  install/updater/adgrmm-updater.sh
helper   --runs-->  <ADG_HOME>/install.sh upgrade --version X --yes --no-color
helper   --writes-->  <ADG_HOME>/data/updater/status.json + upgrade.log   (root-owned folder; the console only reads)
```

Folders: `data/updater/` is root-owned and not writable by the app; only `data/updater/inbox/` belongs to the app user (uid 1000 in Docker).
In Docker mode `data/updater` is mounted into the backend container at `/data/updater` (one volume line in `write_compose`);
`config/adgrmm.env` gets `ADG_HOME`, `ADG_UPDATER_DIR`, `ADG_REPO`, `ADG_RELEASE_BASE` (written by `write_backend_env`, and patched into
existing installs by `install-updater.sh`).

**What the helper does with a request**: reads it as data (not a link, 20 to 1024 bytes, no NUL), matches it against one exact pattern
(`version` = `x.y.z` or `latest`, `requestedBy` `[A-Za-z0-9._-]{1,64}`, UTC `requestedAt` within 10 minutes, 32 hex `nonce`; those four keys, in that
order, nothing else), deletes it, refuses a nonce it has seen, then checks against the release source itself (from `install.conf`: `RELEASE_BASE`
or `REPO`) that the target is a published, non-draft, non-prerelease release, and that it is newer than `install.conf VERSION`. Only then does it
run the installer (which does the database backup, checksum verification and rollback). It holds `flock` so two never overlap (a second request
while one runs is dropped without touching the running one's status), runs the installer with a clean environment and no terminal, scrubs
`PASSWORD/SECRET/TOKEN/KEY=` values from the log, bounds the log (600 lines kept), times out after an hour, writes status atomically
(`running`, then `succeeded`, `failed` with `rolledBack`, or `refused` with a reason). It refuses to run if its state folder or the installer
script can be changed by others.

**What it cannot do**: run anything from the request, pick another version source, install a prerelease, downgrade, or skip the installer's
backup/checksum/rollback. A compromised console can at most ask for a legitimate upgrade to an official newer release of this install.
Private repositories (needing `GITHUB_TOKEN`) cannot be verified by the helper: use the command line there.

**Console side**: one request at a time (exclusive file create plus a run row), the version must equal the newest release the server found,
a request nobody picks up for 3 minutes is withdrawn ("check `systemctl status adgrmm-updater.path`"), and the end of a run (even after the
server restarted) is recorded once: audit entry and email.

## How an existing install gets the helper

New installs get it automatically. For an install made before this feature the page shows the one-line command (it does not upgrade):

```bash
sudo bash /opt/adgrmm/current/install.sh updater
```

(That uses the running release's own installer, so it works right after the first manual upgrade to a version that contains this feature. A
non-default folder shows `sudo ADG_HOME=<folder> bash ...`.) It installs the helper and units, patches the env file, and recreates or restarts
the API once. Every later `install.sh upgrade` refreshes the helper and the kept copy of `install.sh` (the helper runs that copy). Without
systemd nothing is installed and the page shows `sudo bash /opt/adgrmm/install.sh upgrade --version X` instead. `install.sh status` shows
whether the helper is installed; `uninstall` removes the units.

## Tests

- `backend/test/updates-units.cjs`: versions, release lookup against a fake server (success, 404, garbage, huge, redirect to another host,
  timeout, https only), GitHub answers, request schema, status/log reading, schedule, window, settings, permissions, template.
- `backend/test/updates-service.e2e.cjs` (database): cache and schedule, switches, request file, one at a time, following the helper, audit,
  email, automatic upgrade rules, demo.
- `backend/test/updates-http.e2e.cjs` (running server): permissions, banner, dismissal, strict bodies, audit, concurrency, settings.
- `install/updater/test-helper.sh` (via `backend/test/updates-helper.cjs`): helper validation and status/log writing with a stub installer.
- `backend/test/demo-mode-rules.cjs` extended. All are in `.github/workflows/backend-tests.yml`.

## Testing it by hand

1. Install a version that contains this feature (`install.sh` install or upgrade), then publish a newer stable release, or point `ADG_RELEASE_BASE` at a web server whose `version.txt` is newer.
2. As Owner open Administration > Updates, press Check now: the version, notes and banner appear.
3. If the page asks for it, run the `updater` command on the server, then reload.
4. Press Upgrade now, read the confirmation, confirm. Watch the steps; the page reports "restarting" and then the new version.
5. Failure path: publish a release whose backend fails to start; the server goes back and the page shows the rollback and the log.
6. Check `journalctl -u adgrmm-updater` and `/opt/adgrmm/data/updater/upgrade.log`; check Audit Logs and the result email.

## Not proven

- Nothing here ran on a real server: systemd unit behaviour, Docker bind mount ownership (uid 1000), `install.sh updater`/`upgrade` end to end, and an actual rollback are untested.
- The progress panel and confirmation dialog were typechecked and built but not clicked through in a browser (banner, dot, version panel and the helper-missing note were seen working).
- A request older than the installed `install.sh` copy that lacks `--yes` is passed no flag and relies on having no terminal.
- GitHub anonymous rate limits (60/hour per address) apply; the check is quiet when limited.
