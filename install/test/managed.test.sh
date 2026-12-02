#!/usr/bin/env bash
# Tests of install.sh's managed-updates mode (ADG_MANAGED, MANAGED in install.conf, 'install.sh managed on|off'): the flag and how it is
# remembered, removal of an existing upgrade helper, the backend environment and compose file, and the status and updater messages.
# Nothing is installed: install.sh is loaded as a library, systemctl and the service tools are fakes, every folder is a temp folder.
# Run anywhere with bash and coreutils:  bash install/test/managed.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(mktemp -d)"
export ADG_INSTALL_SOURCE_ONLY=1 ADG_HOME="$ROOT/home" ADG_UPDATER_UNITDIR="$ROOT/units"
mkdir -p "$ADG_HOME/config" "$ADG_UPDATER_UNITDIR"
unset ADG_MANAGED ADG_ANSWERS ADG_PROJECT
# shellcheck disable=SC1091
. "$HERE/../install.sh"
set +e +E; trap - ERR   # the installer turns on errexit and an ERR trap; the tests do their own checking
USE_COLOR=0; setup_colors
LOG="$ROOT/install.log"; : >"$LOG"
trap 'rm -rf "$ROOT"' EXIT
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); printf 'ok   %s\n' "$1"; }
no_() { FAIL=$((FAIL+1)); printf 'FAIL %s\n' "$1"; }
t() { local name="$1"; shift; if "$@"; then ok_ "$name"; else no_ "$name"; fi; }
nt() { local name="$1"; shift; if "$@"; then no_ "$name"; else ok_ "$name"; fi; }

# fakes: the system manager records what it is asked; the services never really run
SYSTEMCTL_LOG="$ROOT/systemctl.log"; : >"$SYSTEMCTL_LOG"
systemctl() { echo "$*" >>"$SYSTEMCTL_LOG"; return 0; }
curl() { return 1; }
sleep() { :; }
preflight() { :; }
wait_healthy() { return 0; }
dc() { echo "dc $*" >>"$SYSTEMCTL_LOG"; return 0; }
pkg_report() { :; }

reset() {
    rm -rf "$ADG_HOME" "$ADG_UPDATER_UNITDIR"; mkdir -p "$ADG_HOME/config" "$ADG_UPDATER_UNITDIR"; : >"$SYSTEMCTL_LOG"
    unset ADG_MANAGED; ANSWERS_FILE=""; MANAGED=0; ADG_PROJECT_NAME=adgrmm; MANAGED_ARG=""
    printf 'INSTALLED=1\nVERSION=0.4.0\nMODE=native\nTLS=2\nDOMAIN=rmm.example.test\nPUBLIC_URL=https://rmm.example.test\nEDGE_PORT=8080\nDB_MODE=local\nPROJECT=adgrmm\n' >"$CONF"
}
# a tenant that was upgraded to 0.4.0: helper units, helper script, state and inbox folders, and the console's variables
with_helper() {
    local suffix=""; [ "$ADG_PROJECT_NAME" = adgrmm ] || suffix="-$ADG_PROJECT_NAME"
    mkdir -p "$ADG_HOME/updater" "$ADG_HOME/data/updater/inbox"
    echo '#!/bin/sh' >"$ADG_HOME/updater/adgrmm-updater.sh"
    echo '{}' >"$ADG_HOME/data/updater/helper.json"; echo '{}' >"$ADG_HOME/data/updater/inbox/request.json"
    : >"$ADG_UPDATER_UNITDIR/adgrmm-updater$suffix.path"; : >"$ADG_UPDATER_UNITDIR/adgrmm-updater$suffix.service"
    printf 'PORT=3001\nJWT_SECRET=keepme\nADG_HOME=%s\nADG_UPDATER_DIR=%s/data/updater\nADG_RELEASE_BASE=http://rel.test\n' "$ADG_HOME" "$ADG_HOME" >"$ADG_HOME/config/adgrmm.env"
}
helper_gone() { [ ! -e "$ADG_HOME/updater" ] && [ ! -e "$ADG_HOME/data/updater" ] && [ ! -e "$ADG_UPDATER_UNITDIR/adgrmm-updater${1:-}.path" ] && [ ! -e "$ADG_UPDATER_UNITDIR/adgrmm-updater${1:-}.service" ]; }
envhas() { grep -q -E "^$1\$" "$ADG_HOME/config/adgrmm.env"; }
# a release folder whose helper installer only leaves a mark when it is run
fake_release() { REL="$ROOT/rel"; rm -rf "$REL"; mkdir -p "$REL/updater"; printf '#!/usr/bin/env bash\necho ran >"%s/helper-installer-ran"\n' "$ROOT" >"$REL/updater/install-updater.sh"; rm -f "$ROOT/helper-installer-ran"; }

# ---------------------------------------------------------------- the flag and how it is remembered
reset; managed_resolve
nt "no variable, nothing saved: not managed" is_managed
reset; ADG_MANAGED=1 managed_resolve
t "ADG_MANAGED=1 turns managed on" is_managed
t "and it is written to install.conf as MANAGED=1" test "$(conf_get MANAGED)" = 1
MANAGED=0; managed_resolve
t "a later run without the variable keeps the mode" is_managed
ADG_MANAGED=0 managed_resolve
nt "ADG_MANAGED=0 turns it off" is_managed
t "and install.conf says MANAGED=0" test "$(conf_get MANAGED)" = 0
MANAGED=1; managed_resolve
nt "a later run without the variable keeps it off" is_managed
reset; printf 'MANAGED=1\n' >"$ROOT/answers"; ANSWERS_FILE="$ROOT/answers"; managed_resolve
t "a MANAGED line in an answers file works too" is_managed
reset; ADG_MANAGED=yes managed_resolve
t "yes and true are accepted" is_managed
reset; ADG_MANAGED=1 load_state
t "load_state (upgrade, status, reconfigure) resolves the flag" is_managed

# ---------------------------------------------------------------- removing an existing helper
reset; with_helper; remove_updater_helper >/dev/null
t "the helper, its units, its state and the inbox are removed" helper_gone
t "the path unit is stopped and disabled, then systemd reloaded" bash -c "grep -q 'disable --now adgrmm-updater.path' '$SYSTEMCTL_LOG' && grep -q daemon-reload '$SYSTEMCTL_LOG'"
reset; remove_updater_helper >/dev/null
t "nothing to remove: succeeds quietly" test $? -eq 0
reset; ADG_PROJECT_NAME=acme; with_helper; : >"$ADG_UPDATER_UNITDIR/adgrmm-updater.path"; : >"$ADG_UPDATER_UNITDIR/adgrmm-updater-other.path"; remove_updater_helper >/dev/null
t "a project's units carry its name (adgrmm-updater-acme)" helper_gone -acme
t "another install's units are left alone" test -e "$ADG_UPDATER_UNITDIR/adgrmm-updater.path" -a -e "$ADG_UPDATER_UNITDIR/adgrmm-updater-other.path"
t "acme's path unit was disabled by name" grep -q 'disable --now adgrmm-updater-acme.path' "$SYSTEMCTL_LOG"

# ---------------------------------------------------------------- install_updater in managed mode
reset; with_helper; fake_release; ADG_MANAGED=1 load_state; install_updater "$REL" >/dev/null
t "managed: the helper installer is not run" test ! -e "$ROOT/helper-installer-ran"
t "managed: an existing helper is removed on the next install/upgrade" helper_gone
t "managed: the backend is told (ADG_MANAGED_UPDATES=1)" envhas ADG_MANAGED_UPDATES=1
nt "managed: the console no longer finds an updater folder" envhas 'ADG_UPDATER_DIR=.*'
t "managed: other lines of the environment file are kept" bash -c "grep -q JWT_SECRET=keepme '$ADG_HOME/config/adgrmm.env' && grep -q PORT=3001 '$ADG_HOME/config/adgrmm.env' && grep -q ADG_RELEASE_BASE= '$ADG_HOME/config/adgrmm.env'"
install_updater "$REL" >/dev/null
t "managed: running it again changes nothing (one flag line)" test "$(grep -c ADG_MANAGED_UPDATES "$ADG_HOME/config/adgrmm.env")" = 1
reset; with_helper; fake_release; load_state; install_updater "$REL" >/dev/null
t "not managed: the helper installer runs as before" test -e "$ROOT/helper-installer-ran"
nt "not managed: no flag in the environment file" envhas 'ADG_MANAGED_UPDATES=.*'
reset; with_helper; fake_release; printf 'ADG_MANAGED_UPDATES=1\n' >>"$ADG_HOME/config/adgrmm.env"; ADG_MANAGED=0 load_state; install_updater "$REL" >/dev/null
t "ADG_MANAGED=0 clears the flag and brings the helper back" bash -c "test -e '$ROOT/helper-installer-ran' && ! grep -q ADG_MANAGED_UPDATES '$ADG_HOME/config/adgrmm.env'"

# ---------------------------------------------------------------- the backend environment file and the compose file
fill_env_vars() { MODE="$1"; PUBLIC_URL=https://rmm.example.test; PORTAL_DOMAIN=""; DB_MODE=local; TLS=2; CURRENT_VERSION=0.4.0; BIND_EDGE=127.0.0.1; EDGE_PORT=8080; ADG_RELEASE_BASE=""; ADG_REPO_GIVEN=""; }
for m in native docker; do
    reset; fill_env_vars $m; ADG_MANAGED=1 load_state; fill_env_vars $m; write_backend_env $m 2>/dev/null
    t "$m: a new environment file carries ADG_MANAGED_UPDATES=1" envhas ADG_MANAGED_UPDATES=1
    nt "$m: and no updater folder" envhas 'ADG_UPDATER_DIR=.*'
    reset; fill_env_vars $m; load_state; fill_env_vars $m; write_backend_env $m 2>/dev/null
    t "$m: not managed: the updater folder is there and the flag is not" bash -c "grep -q '^ADG_UPDATER_DIR=' '$ADG_HOME/config/adgrmm.env' && ! grep -q ADG_MANAGED_UPDATES '$ADG_HOME/config/adgrmm.env'"
done
reset; fill_env_vars docker; ADG_MANAGED=1 load_state; fill_env_vars docker; write_compose 0.4.0 >/dev/null 2>&1
nt "docker compose, managed: the helper's folder is not mounted" grep -q '/data/updater' "$ADG_HOME/docker-compose.yml"
t "docker compose, managed: the file is still valid for the other mounts" grep -q ':/data/var' "$ADG_HOME/docker-compose.yml"
reset; fill_env_vars docker; load_state; fill_env_vars docker; write_compose 0.4.0 >/dev/null 2>&1
t "docker compose, not managed: the helper's folder is mounted" grep -q '/data/updater:/data/updater' "$ADG_HOME/docker-compose.yml"

# ---------------------------------------------------------------- the commands
reset; ADG_MANAGED=1 load_state
out="$( (cmd_updater) 2>&1 )"; rc=$?
t "install.sh updater refuses in managed mode" test $rc -ne 0
t "and says why" bash -c "echo \"\$1\" | grep -q 'managed by the provider'" _ "$out"
reset; ADG_MANAGED=1 load_state
out="$( (cmd_status) 2>&1 )"
t "install.sh status says updates are managed by the provider (control plane)" bash -c "echo \"\$1\" | grep -q 'Updates are managed by the provider (control plane)'" _ "$out"
reset; load_state
out="$( (cmd_status) 2>&1 )"
nt "status says nothing of the kind when not managed" bash -c "echo \"\$1\" | grep -q 'managed by the provider'" _ "$out"

# 'managed on' converts an existing tenant: flag saved, helper gone, environment rewritten, backend restarted
reset; ADG_PROJECT_NAME=acme; conf_set PROJECT acme; with_helper; mkdir -p "$ADG_HOME/releases/x"; ln -s "$ADG_HOME/releases/x" "$ADG_HOME/current"; fake_release; cp -r "$REL/updater" "$ADG_HOME/releases/x/"
MANAGED_ARG=on; (cmd_managed) >/dev/null 2>&1
load_state
t "managed on: MANAGED=1 is saved" test "$(conf_get MANAGED)" = 1
t "managed on: the helper is gone" helper_gone -acme
t "managed on: the environment says managed" envhas ADG_MANAGED_UPDATES=1
t "managed on: the backend is restarted" grep -q 'restart adgrmm-backend' "$SYSTEMCTL_LOG"
t "managed on: a later upgrade (no variable) keeps the mode" is_managed
MANAGED_ARG=off; (cmd_managed) >/dev/null 2>&1
load_state
t "managed off: MANAGED=0 is saved and the helper installer ran" bash -c "test \"\$(sed -n 's/^MANAGED=//p' '$CONF')\" = 0 && test -e '$ROOT/helper-installer-ran'"
nt "managed off: the flag is out of the environment" envhas 'ADG_MANAGED_UPDATES=.*'
reset; MANAGED_ARG=on; fill_env_vars docker; MODE=docker; conf_set MODE docker; mkdir -p "$ADG_HOME/releases/x"; ln -s "$ADG_HOME/releases/x" "$ADG_HOME/current"; with_helper
(cmd_managed) >/dev/null 2>&1
t "managed on (docker): the backend container is recreated" grep -q 'dc up -d --force-recreate adg-backend' "$SYSTEMCTL_LOG"
reset; MANAGED_ARG=maybe; out="$( (cmd_managed) 2>&1 )"
t "managed with a bad word is refused" bash -c "echo \"\$1\" | grep -q 'managed on|off'" _ "$out"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
