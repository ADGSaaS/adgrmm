# Managed updates (providers: ADG RMM Cloud)

An ADG RMM install normally upgrades itself from Administration > Updates (see [updater.md](updater.md)). A provider that runs many installs
for its customers upgrades them from outside, in a plan of its own (canary first, maintenance windows). For those installs the console must
not offer an upgrade. **Managed updates** mode switches the console's update features off and removes the root helper behind them. The
command line `install.sh upgrade` is unchanged and is what the provider's tooling runs.

## What changed

- **Installer.** `ADG_MANAGED=1` (environment, or a `MANAGED=1` line in an answers file) turns the mode on and is remembered as `MANAGED=1`
  in `install.conf`, so later runs without the variable keep it. `ADG_MANAGED=0` turns it off again. In managed mode:
  - `install`, `upgrade` and `reconfigure` do not install the upgrade helper, and **remove an existing one**: the `adgrmm-updater[-project].path`
    unit is stopped and disabled, both unit files, `<home>/updater` (the root script) and `<home>/data/updater` (state and the inbox the console
    wrote into) are deleted and systemd is reloaded. Nothing is left that lets the console start a root action. In Docker the compose file no
    longer mounts `data/updater`.
  - `config/adgrmm.env` gets `ADG_MANAGED_UPDATES=1` (and loses `ADG_UPDATER_DIR`), for both Docker and native installs. An upgrade edits that
    file in place, so an existing install picks the line up on its next upgrade.
  - `install.sh status` prints "Updates are managed by the provider (control plane)".
  - `install.sh updater` refuses and says why.
- **New command `install.sh managed on|off`** converts an existing install at once, without an upgrade: it saves the flag, removes (or, for
  `off`, installs) the helper, rewrites the environment and restarts the backend (Docker: recreates the backend container). `install.sh managed`
  alone says which mode it is in. It needs no download.
- **Backend** (`backend/src/updates/*`), when `ADG_MANAGED_UPDATES=1`: no update check runs (no startup check, no timer, no network call);
  `GET /api/admin/updates` returns only `{managed: true, version}`; `GET .../banner` returns `{managed: true, show: false}`; `POST .../check`,
  `POST .../upgrade`, `PUT .../settings` and `POST .../dismiss` answer 403 "Updates are managed by your provider"; stored automatic-upgrade
  settings are ignored. The permissions (`system.upgrade` and friends) stay in the catalog.
- **Console.** No banner and no dot. Administration > Updates stays in the navigation and shows a short card: "Updates are managed for you.
  Your provider keeps this console up to date automatically in a maintenance window. Current version X", with no buttons.

## For a provider

For a new install export `ADG_MANAGED=1` before `install.sh` (with `ADG_HOME` and `ADG_PROJECT` for several installs on one server). For every
`upgrade` run by your tooling export it as well; once it has been seen it is remembered, so the export is only a safeguard.

To convert an install that already exists (for example one upgraded to 0.4.0, which has the helper):

```bash
# with the install.sh of this release (downloaded, or <home>/current/install.sh after an upgrade to this release)
sudo ADG_HOME=/opt/adgrmm-acme ADG_PROJECT=acme bash install.sh managed on
# back to the customer's own console upgrades
sudo ADG_HOME=/opt/adgrmm-acme ADG_PROJECT=acme bash install.sh managed off
```

An install still running 0.4.0 ignores `ADG_MANAGED_UPDATES`: after `managed on` its page shows the helper as missing until the provider
upgrades it to this release. The environment variable wins over the saved value when both are present, so a tool that exports
`ADG_MANAGED=1` on every call also keeps `managed off` from sticking.

## Tests

- `install/test/managed.test.sh` (no real install; fakes for systemctl and the services): the flag and how it is remembered, helper removal
  (units, script, state and inbox; per project name; other installs untouched), the environment file and compose file for native and Docker,
  the status and updater messages, `managed on` and `managed off`. It is in `.github/workflows/installer-tests.yml`.
- `backend/test/updates-managed.cjs` (no database, no server): the status, banner, scheduler and all writes in managed mode, with hooks on
  `fetch`, `http(s)` and sockets and a fake release server proving nothing is contacted and every write is refused. It is in
  `.github/workflows/backend-tests.yml`.

## Testing it by hand

1. On a test server install or upgrade with `ADG_MANAGED=1`, or convert with `install.sh managed on`.
2. `ls /etc/systemd/system | grep adgrmm-updater` and `ls <home>` show no helper units, no `updater` folder and no `data/updater`.
   `grep MANAGED <home>/install.conf <home>/config/adgrmm.env` shows `MANAGED=1` and `ADG_MANAGED_UPDATES=1`.
3. `install.sh status` says updates are managed by the provider; `install.sh updater` refuses.
4. As Owner open Administration > Updates: only the managed card and the version; no banner or dot anywhere, even when a newer release exists.
5. `curl` with a session: `POST /api/admin/updates/upgrade` answers 403.
6. `install.sh upgrade` from the command line still works and keeps the mode (no helper comes back).
7. `install.sh managed off` brings the helper and the Upgrade now button back.

## Not proven

- Nothing here ran on a real server: systemd unit removal, Docker container recreation and an `upgrade` end to end are covered only by the fakes.
