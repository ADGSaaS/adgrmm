#!/usr/bin/env bash
# Tests of the upgrade helper (adgrmm-updater.sh) and its installer (install-updater.sh). No real install and no network: install.sh is
# a stub that records how it was called, and the release source is a folder of files read through curl's file:// support.
# Runs as an ordinary user on Linux (a Docker container or WSL is fine):  bash install/updater/test-helper.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$HERE/adgrmm-updater.sh"
PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); printf '  ok    %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1  [$2]"; fi; }

ROOT="$(mktemp -d)"; trap 'chmod -R u+rwx "$ROOT" 2>/dev/null; rm -rf "$ROOT"' EXIT
export ADG_UPDATER_PROTOS="=file"

# ------------------------------------------------------------------ a fresh fake install and release source
new_env() {
    T="$ROOT/t$((++N))"; mkdir -p "$T"
    H="$T/home"; S="$H/data/updater"; mkdir -p "$S/inbox" "$T/api/repos/acme/rmm/releases/tags" "$T/base"
    chmod 755 "$S"
    printf 'INSTALLED=1\nVERSION=0.3.0\nREPO=acme/rmm\nMODE=docker\n' >"$H/install.conf"
    # the stub installer: records its arguments and plays a scenario from $T/mode
    cat >"$H/install.sh" <<'STUB'
#!/usr/bin/env bash
# stub: supports --yes
T="$(dirname "$(dirname "$0")")"; T="${ADG_HOME%/home}"
echo "$*" >"$T/installer.args"; env | grep -E '^(ADG_|HOME=|PATH=)' | sort >"$T/installer.env"
[ -t 0 ] && echo "stdin was a terminal" >"$T/installer.tty"
mode="$(cat "$T/mode" 2>/dev/null || echo ok)"
echo "Upgrading 0.3.0 to $(echo "$*" | sed -n 's/.*--version \([0-9.]*\).*/\1/p')"
echo "Downloading ADG RMM"
echo "Checksum matches"
echo "DB_PASSWORD=hunter2 JWT_SECRET=abc123 token=zzz"
echo "Database backed up to /x/before.dump"
case "$mode" in
  ok) sed -i "s/^VERSION=.*/VERSION=$(echo "$*" | sed -n 's/.*--version \([0-9.]*\).*/\1/p')/" "$ADG_HOME/install.conf"; echo "ADG RMM is now ok"; exit 0 ;;
  fail) echo "The upgrade broke"; exit 1 ;;
  rollback) echo "The new version did not come up. Going back to 0.3.0."; exit 1 ;;
  many) for i in $(seq 1 5000); do echo "line $i"; done; sed -i "s/^VERSION=.*/VERSION=$(echo "$*" | sed -n 's/.*--version \([0-9.]*\).*/\1/p')/" "$ADG_HOME/install.conf"; exit 0 ;;
esac
STUB
    chmod 700 "$H/install.sh"
    echo ok >"$T/mode"
    export ADG_HOME="$H" ADG_UPDATER_API_BASE="file://$T/api" ADG_UPDATER_TIMEOUT=60
    unset ADG_UPDATER_DIR ADG_UPDATER_INSTALLER
    release 0.3.1 false false
    printf '{"tag_name":"v0.3.1","draft":false,"prerelease":false}' >"$T/api/repos/acme/rmm/releases/latest"
}
# release VERSION DRAFT PRERELEASE : a release on the fake source (as pretty-printed JSON, the way GitHub answers)
release() {
    printf '{\n  "url": "x",\n  "tag_name": "v%s",\n  "name": "ADG RMM %s",\n  "draft": %s,\n  "prerelease": %s,\n  "assets": [ { "name": "a", "uploader": { "login": "x" } } ]\n}\n' "$1" "$1" "$2" "$3" >"$T/api/repos/acme/rmm/releases/tags/v$1"
}
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
NONCE_N=0
nonce() { NONCE_N=$((NONCE_N + 1)); printf '%032x' "$((NONCE_N + 1000000))"; }
# request VERSION [BY] [AGE_SECONDS] [NONCE] : writes a request the way the console does
request() {
    local v="$1" by="${2:-user-1}" age="${3:-0}" n="${4:-$(nonce)}"
    printf '{"version":"%s","requestedBy":"%s","requestedAt":"%s","nonce":"%s"}\n' "$v" "$by" "$(iso $(( $(date +%s) - age )))" "$n" >"$S/inbox/request.json"
    LAST_NONCE="$n"
}
run() { bash "$HELPER" >"$T/helper.out" 2>&1; RC=$?; }
sfield() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get(sys.argv[2]); print("null" if v is None else str(v).lower() if isinstance(v,bool) else v)' "$S/status.json" "$1" 2>/dev/null; }
installer_ran() { [ -f "$T/installer.args" ]; }
refused_with() { [ "$(sfield state)" = refused ] && grep -qi -- "$1" "$S/status.json"; }

N=0
echo "== a valid request"
new_env; request 0.3.1; run
check "exit 0" '[ $RC = 0 ]'
check "the installer ran: upgrade --version 0.3.1 --yes" 'grep -q -- "upgrade --version 0.3.1 --yes --no-color" "$T/installer.args"'
check "status succeeded" '[ "$(sfield state)" = succeeded ]'
check "status names target, from, requester, nonce" '[ "$(sfield targetVersion)" = 0.3.1 ] && [ "$(sfield fromVersion)" = 0.3.0 ] && [ "$(sfield requestedBy)" = user-1 ] && [ "$(sfield nonce)" = "$LAST_NONCE" ]'
check "exit code 0, not rolled back" '[ "$(sfield exitCode)" = 0 ] && [ "$(sfield rolledBack)" = false ]'
check "the request file is gone" '[ ! -e "$S/inbox/request.json" ]'
check "the log has the installer's output" 'grep -q "Database backed up" "$S/upgrade.log"'
check "no secret in the log" '! grep -qE "hunter2|abc123|zzz" "$S/upgrade.log" && grep -q "DB_PASSWORD=\*\*\*" "$S/upgrade.log"'
check "the installer ran with no terminal and a clean environment" '[ ! -f "$T/installer.tty" ] && grep -q "^ADG_YES=1" "$T/installer.env" && ! grep -q "JWT" "$T/installer.env"'
check "the nonce is remembered" 'grep -qx "$LAST_NONCE" "$S/nonces"'
check "status.json is valid JSON" 'python3 -c "import json;json.load(open(\"$S/status.json\"))"'
check "the installer's exit is the last log line" 'tail -n 1 "$S/upgrade.log" | grep -q "^\[installer exit 0\]$"'

echo "== latest"
new_env; request latest; run
check "latest resolves to the newest stable release" '[ "$(sfield state)" = succeeded ] && grep -q -- "--version 0.3.1" "$T/installer.args"'

echo "== failures and rollback"
new_env; echo fail >"$T/mode"; request 0.3.1; run
check "a failing installer: status failed, exit 1, not rolled back" '[ "$(sfield state)" = failed ] && [ "$(sfield exitCode)" = 1 ] && [ "$(sfield rolledBack)" = false ]'
new_env; echo rollback >"$T/mode"; request 0.3.1; run
check "a rollback is reported" '[ "$(sfield state)" = failed ] && [ "$(sfield rolledBack)" = true ] && grep -qi "went back" "$S/status.json"'
check "the rollback line is in the log" 'grep -q "Going back to" "$S/upgrade.log"'
new_env; echo many >"$T/mode"; request 0.3.1; run
check "a very long log is cut to a bounded size and the exit code still read" '[ "$(wc -l <"$S/upgrade.log")" -le 700 ] && [ "$(sfield state)" = succeeded ]'

echo "== malformed requests are refused and never executed"
SENT="$ROOT/pwned"
bad_request() { # NAME CONTENT
    new_env; rm -f "$SENT"; printf '%s' "$2" >"$S/inbox/request.json"; run
    check "$1: refused, request removed, installer not run, nothing executed" '[ "$(sfield state)" = refused ] && [ ! -e "$S/inbox/request.json" ] && ! installer_ran && [ ! -e "$SENT" ]'
}
GOOD_AT="$(iso "$(date +%s)")"; GOOD_N="0123456789abcdef0123456789abcdef"
bad_request "not JSON" 'hello world, this is not json at all'
bad_request "truncated JSON" '{"version":"0.3.1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'"'
bad_request "an extra field" '{"version":"0.3.1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'","cmd":"touch '"$SENT"'"}'
bad_request "keys in another order" '{"nonce":"'"$GOOD_N"'","version":"0.3.1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'"}'
bad_request "a command in the version" '{"version":"0.3.1;touch '"$SENT"'","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "command substitution in the version" '{"version":"$(touch '"$SENT"')","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "backticks in the requester" '{"version":"0.3.1","requestedBy":"`touch '"$SENT"'`","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "a path in the version" '{"version":"../../etc/passwd","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "a four part version" '{"version":"0.3.1.1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "a prerelease version" '{"version":"0.3.1-rc1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "a space in the requester" '{"version":"0.3.1","requestedBy":"a b","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "a slash in the requester" '{"version":"0.3.1","requestedBy":"a/b","requestedAt":"'"$GOOD_AT"'","nonce":"'"$GOOD_N"'"}'
bad_request "a short nonce" '{"version":"0.3.1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"abc"}'
bad_request "an upper case nonce" '{"version":"0.3.1","requestedBy":"u","requestedAt":"'"$GOOD_AT"'","nonce":"0123456789ABCDEF0123456789abcdef"}'
bad_request "a time in the wrong form" '{"version":"0.3.1","requestedBy":"u","requestedAt":"yesterday","nonce":"'"$GOOD_N"'"}'
bad_request "an empty file" ''
bad_request "a huge file" "$(head -c 5000 /dev/zero | tr '\0' 'a')"
new_env; rm -f "$SENT"; printf '{"version":"0.3.1","requestedBy":"u","requestedAt":"%s","nonce":"%s"}\0' "$GOOD_AT" "$GOOD_N" >"$S/inbox/request.json"; run
check "a NUL byte: refused" '[ "$(sfield state)" = refused ] && ! installer_ran'
new_env; printf '{"version":"0.3.1","requestedBy":"u","requestedAt":"%s","nonce":"%s"}\n' "$GOOD_AT" "$GOOD_N" >"$T/target-file"; ln -s "$T/target-file" "$S/inbox/request.json"; run
check "a symbolic link as the request: refused, removed, the target untouched" '[ "$(sfield state)" = refused ] && [ ! -e "$S/inbox/request.json" ] && [ -f "$T/target-file" ] && ! installer_ran'
new_env; mkdir "$S/inbox/request.json"; run
check "a folder as the request: refused" '[ "$(sfield state)" = refused ] && ! installer_ran'
new_env; echo precious >"$T/victim"; ln -s "$T/victim" "$S/status.json"; ln -s "$T/victim" "$S/upgrade.log"; request 0.3.1; run
check "status.json and upgrade.log planted as links: replaced, the link target is not written" '[ "$(cat "$T/victim")" = precious ] && [ "$(sfield state)" = succeeded ]'

echo "== age"
new_env; request 0.3.1 user-1 700; run
check "a request 11 minutes old is refused" 'refused_with "older than 10"  && ! installer_ran'
new_env; request 0.3.1 user-1 -700; run
check "a request from 11 minutes in the future is refused" 'refused_with "older than 10" && ! installer_ran'
new_env; request 0.3.1 user-1 540; run
check "a request 9 minutes old is accepted" '[ "$(sfield state)" = succeeded ]'

echo "== which release"
new_env; release 0.3.0 false false; request 0.3.0; run
check "the installed version is refused (not newer)" 'refused_with "not newer" && ! installer_ran'
new_env; release 0.2.9 false false; request 0.2.9; run
check "an older release is refused" 'refused_with "not newer" && ! installer_ran'
new_env; release 0.4.0 true false; request 0.4.0; run
check "a draft is refused" 'refused_with "draft" && ! installer_ran'
new_env; release 0.4.0 false true; request 0.4.0; run
check "a prerelease is refused" 'refused_with "prerelease" && ! installer_ran'
new_env; request 9.9.9; run
check "a release that does not exist is refused" 'refused_with "not found" && ! installer_ran'
new_env; printf 'garbage' >"$T/api/repos/acme/rmm/releases/tags/v0.5.0"; request 0.5.0; run
check "an answer that does not confirm the release is refused" '[ "$(sfield state)" = refused ] && ! installer_ran'
new_env; printf 'INSTALLED=1\nVERSION=0.3.0-rc1\nREPO=acme/rmm\n' >"$H/install.conf"; release 0.3.0 false false; request 0.3.0; run
check "an installed prerelease is offered the stable release of the same number" '[ "$(sfield state)" = succeeded ]'
new_env; sed -i 's/^VERSION=.*/VERSION=garbage/' "$H/install.conf"; request 0.3.1; run
check "an unreadable installed version is refused" '[ "$(sfield state)" = refused ] && ! installer_ran'
new_env; sed -i 's/^INSTALLED=1/INSTALLED=0/' "$H/install.conf"; request 0.3.1; run
check "an install that did not finish is refused" '[ "$(sfield state)" = refused ] && ! installer_ran'
new_env; printf 'INSTALLED=1\nVERSION=0.3.0\nREPO=acme/rmm;touch %s\n' "$SENT" >"$H/install.conf"; request 0.3.1; run
check "an odd repository name in install.conf is not used" '[ ! -e "$SENT" ]'

echo "== a plain release server (RELEASE_BASE)"
new_env; printf 'INSTALLED=1\nVERSION=0.3.0\nRELEASE_BASE=file://%s/base\n' "$T" >"$H/install.conf"; echo 0.3.1 >"$T/base/version.txt"; request 0.3.1; run
check "the server's version.txt confirms the release" '[ "$(sfield state)" = succeeded ]'
new_env; printf 'INSTALLED=1\nVERSION=0.3.0\nRELEASE_BASE=file://%s/base\n' "$T" >"$H/install.conf"; echo 0.3.1 >"$T/base/version.txt"; request 0.3.2; run
check "a version the server does not offer is refused" 'refused_with "offers" && ! installer_ran'
new_env; printf 'INSTALLED=1\nVERSION=0.3.0\nRELEASE_BASE=file://%s/base\n' "$T" >"$H/install.conf"; echo 0.4.0-rc1 >"$T/base/version.txt"; request latest; run
check "a prerelease on the server is refused" '[ "$(sfield state)" = refused ] && ! installer_ran'
new_env; printf 'INSTALLED=1\nVERSION=0.3.0\nRELEASE_BASE=file://%s/base\n' "$T" >"$H/install.conf"; echo 0.3.1 >"$T/base/version.txt"; request latest; run
check "latest on a plain server is what version.txt says" '[ "$(sfield state)" = succeeded ] && grep -q -- "--version 0.3.1" "$T/installer.args"'

echo "== replay and the lock"
new_env; request 0.3.1 user-1 0 "$GOOD_N"; run
check "first use succeeds" '[ "$(sfield state)" = succeeded ]'
rm -f "$T/installer.args"; sed -i 's/^VERSION=.*/VERSION=0.3.0/' "$H/install.conf"; request 0.3.1 user-1 0 "$GOOD_N"; run
check "the same nonce again is refused" 'refused_with "already used" && ! installer_ran'
new_env; request 0.3.1; echo '{"state":"running","phase":"installing","marker":1}' >"$S/status.json"; before="$(cat "$S/status.json")"
( flock -x 9; sleep 6 ) 9>"$S/updater.lock" & holder=$!
sleep 1; run
check "while another upgrade holds the lock: nothing runs, the request is dropped" '! installer_ran && [ ! -e "$S/inbox/request.json" ] && [ $RC = 0 ]'
check "status.json of the running upgrade is untouched" '[ "$(cat "$S/status.json")" = "$before" ]'
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null

echo "== the folders and the installer script"
new_env; chmod 777 "$S"; request 0.3.1; run
check "a state folder others can write is not used" '[ $RC = 1 ] && ! installer_ran'
new_env; chmod 775 "$H/install.sh"; request 0.3.1; run
check "an installer script others can change is not run" 'refused_with "changed by others" && ! installer_ran'
new_env; rm -f "$S/status.json"; run
check "no request: nothing happens" '[ $RC = 0 ] && [ ! -f "$S/status.json" ] && ! installer_ran'

echo "== install-updater.sh (dry run, as an ordinary user)"
new_env; HOMEI="$T/inst"; mkdir -p "$HOMEI/config"; printf 'INSTALLED=1\nVERSION=0.3.0\nREPO=acme/rmm\nRELEASE_BASE=https://dl.example.test/adg\n' >"$HOMEI/install.conf"
printf 'NODE_ENV=production\nADG_UPDATER_DIR=/old\nPORT=3001\n' >"$HOMEI/config/adgrmm.env"; chmod 640 "$HOMEI/config/adgrmm.env"; mkdir -p "$T/units"
ADG_UPDATER_UNITDIR="$T/units" bash "$HERE/install-updater.sh" --home "$HOMEI" --mode docker --dry-run >"$T/inst.out" 2>&1; RC=$?
check "it succeeds" '[ $RC = 0 ]'
check "the helper is copied" 'cmp -s "$HERE/adgrmm-updater.sh" "$HOMEI/updater/adgrmm-updater.sh" && [ -x "$HOMEI/updater/adgrmm-updater.sh" ]'
check "the inbox and the state folder exist; the state folder is not writable by others" '[ -d "$HOMEI/data/updater/inbox" ] && [ "$(stat -c %a "$HOMEI/data/updater")" = 755 ] && [ "$(stat -c %a "$HOMEI/data/updater/inbox")" = 750 ]'
check "helper.json says the helper is installed" 'python3 -c "import json;d=json.load(open(\"$HOMEI/data/updater/helper.json\"));assert d[\"helperVersion\"]==1 and d[\"mode\"]==\"docker\""'
check "the units name the install folder and watch the inbox" 'grep -q "PathExists=$HOMEI/data/updater/inbox/request.json" "$T/units/adgrmm-updater.path" && grep -q "ExecStart=$HOMEI/updater/adgrmm-updater.sh" "$T/units/adgrmm-updater.service" && grep -q "Unit=adgrmm-updater.service" "$T/units/adgrmm-updater.path" && ! grep -q "@" "$T/units/adgrmm-updater.service"'
check "the console's settings are written to the env file once (docker path), the rest kept" '[ "$(grep -c "^ADG_UPDATER_DIR=" "$HOMEI/config/adgrmm.env")" = 1 ] && grep -qx "ADG_UPDATER_DIR=/data/updater" "$HOMEI/config/adgrmm.env" && grep -qx "ADG_REPO=acme/rmm" "$HOMEI/config/adgrmm.env" && grep -qx "ADG_RELEASE_BASE=https://dl.example.test/adg" "$HOMEI/config/adgrmm.env" && grep -qx "PORT=3001" "$HOMEI/config/adgrmm.env" && grep -qx "ADG_HOME=$HOMEI" "$HOMEI/config/adgrmm.env"'
ADG_UPDATER_UNITDIR="$T/units" bash "$HERE/install-updater.sh" --home "$HOMEI" --mode docker --project other --dry-run >/dev/null 2>&1
check "another project gets its own unit names" '[ -f "$T/units/adgrmm-updater-other.path" ] && grep -q "Unit=adgrmm-updater-other.service" "$T/units/adgrmm-updater-other.path"'
ADG_UPDATER_UNITDIR="$T/units" bash "$HERE/install-updater.sh" --home "$HOMEI" --mode docker --dry-run >/dev/null 2>&1
check "running it again changes nothing important" '[ "$(grep -c "^ADG_UPDATER_DIR=" "$HOMEI/config/adgrmm.env")" = 1 ] && [ "$(grep -c "^ADG_REPO=" "$HOMEI/config/adgrmm.env")" = 1 ]'
bash "$HERE/install-updater.sh" --home "/opt/adgrmm; rm -rf /" --mode docker --dry-run >/dev/null 2>&1
check "an odd install folder is refused" '[ $? != 0 ]'

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
