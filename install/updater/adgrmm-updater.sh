#!/usr/bin/env bash
# adgrmm-updater: the root helper behind the "Upgrade now" button (Administration > Updates).
#
# Started by systemd (adgrmm-updater.path watches the request file; adgrmm-updater.service runs this script as root, once per request).
# The ADG RMM server runs unprivileged (or in a container), so it cannot run the installer. It can only drop ONE small request file in
# an inbox folder. This script treats that file as untrusted text:
#   * it is read as data and checked against one exact pattern (version x.y.z or "latest", a requester id, a UTC time not older than
#     10 minutes, a 32 character nonce). Nothing in it is ever executed, expanded or used as a path. Anything else is deleted and refused;
#   * the target must be a real, published, STABLE release of the repository (or release server) the install came from, newer than the
#     installed version. This is looked up here, from the source itself; the server's own answer is not trusted;
#   * the upgrade is then the installer's own:  install.sh upgrade --version X --yes  (database backup, checksum check, rollback);
#   * status.json and upgrade.log are written to the helper's own folder (root-owned; the server only reads them), atomically;
#   * a lock keeps two upgrades from overlapping, and a request is only ever honoured once (nonce).
# A compromised server can therefore at most ask for a legitimate upgrade to an official, newer release of this install.
#
# Settings come from the root-owned install.conf (RELEASE_BASE, REPO, VERSION) and the unit's ADG_HOME. The ADG_UPDATER_* variables are for
# the tests; the systemd unit sets only ADG_HOME.
set -uo pipefail
umask 022

HELPER_VERSION=1
ADG_HOME="${ADG_HOME:-/opt/adgrmm}"
STATE_DIR="${ADG_UPDATER_DIR:-$ADG_HOME/data/updater}"
INBOX="$STATE_DIR/inbox"
REQ="$INBOX/request.json"
STATUS="$STATE_DIR/status.json"
LOGF="$STATE_DIR/upgrade.log"
NONCES="$STATE_DIR/nonces"
LOCKF="$STATE_DIR/updater.lock"
CONF="$ADG_HOME/install.conf"
INSTALLER="${ADG_UPDATER_INSTALLER:-$ADG_HOME/install.sh}"
API_BASE="${ADG_UPDATER_API_BASE:-https://api.github.com}"
PROTOS="${ADG_UPDATER_PROTOS:-=https,http}"
MAX_AGE=600
MAX_LOG_LINES=3000
UPGRADE_TIMEOUT="${ADG_UPDATER_TIMEOUT:-3600}"

STARTED_AT=""
T_VERSION=""; T_FROM=""; T_BY=""; T_NONCE=""
STATE="idle"; PHASE=""
FINISHED=0
HAVE_LOCK=0

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
json_escape() { printf '%s' "$1" | tr -d '\000-\037\177' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
say() { printf '%s %s\n' "$(now_iso)" "$*"; }

# One value or the word null.
jstr() { if [ -n "$1" ]; then printf '"%s"' "$(json_escape "$1")"; else printf 'null'; fi; }
jnum() { if [[ "$1" =~ ^-?[0-9]+$ ]]; then printf '%s' "$1"; else printf 'null'; fi; }
jbool() { case "$1" in true|false) printf '%s' "$1" ;; *) printf 'null' ;; esac; }

# status.json is replaced atomically: written to a new file next to it (mktemp never follows a link) and renamed over it.
write_status() {
    local state="$1" phase="$2" message="$3" finished="${4:-}" exitc="${5:-}" rolled="${6:-}" tmp
    STATE="$state"; PHASE="$phase"
    tmp="$(mktemp "$STATE_DIR/.status.XXXXXX")" || return 1
    {
        printf '{"state":"%s","phase":%s,"targetVersion":%s,"fromVersion":%s,"requestedBy":%s,"nonce":%s,"startedAt":%s,"updatedAt":"%s","finishedAt":%s,"exitCode":%s,"rolledBack":%s,"message":%s}\n' \
            "$state" "$(jstr "$phase")" "$(jstr "$T_VERSION")" "$(jstr "$T_FROM")" "$(jstr "$T_BY")" "$(jstr "$T_NONCE")" "$(jstr "$STARTED_AT")" "$(now_iso)" \
            "$(jstr "$finished")" "$(jnum "$exitc")" "$(jbool "$rolled")" "$(jstr "$message")"
    } >"$tmp"
    chmod 644 "$tmp"
    mv -f -T "$tmp" "$STATUS"
}

drop_request() { rm -f -- "$REQ" 2>/dev/null || true; }

# A request that is not acted on. The reason is shown in the console; nothing from the request file is repeated in it.
refuse() {
    local why="$1"
    say "refused: $why"
    drop_request
    if [ "$HAVE_LOCK" = 1 ]; then
        STARTED_AT="${STARTED_AT:-$(now_iso)}"
        write_status refused "" "$why" "$(now_iso)" "" false
    fi
    FINISHED=1
    exit 0
}

on_exit() {
    local code=$?
    if [ "$FINISHED" != 1 ] && [ "$HAVE_LOCK" = 1 ] && [ "$STATE" = running ]; then
        write_status failed "$PHASE" "The updater stopped unexpectedly (exit $code). See the log." "$(now_iso)" "$code" "" 2>/dev/null || true
    fi
}
trap on_exit EXIT

# ------------------------------------------------------------------ versions
# 0 equal, 1 first newer, 2 second newer. A suffix (-rc1) is a prerelease: older than the same number without it.
vcmp() {
    local a="$1" b="$2" ap="" bp="" i x y
    [[ "$a" == *-* ]] && { ap="${a#*-}"; a="${a%%-*}"; }
    [[ "$b" == *-* ]] && { bp="${b#*-}"; b="${b%%-*}"; }
    IFS=. read -r -a A <<<"$a"; IFS=. read -r -a B <<<"$b"
    for i in 0 1 2; do
        x=$((10#${A[$i]:-0})); y=$((10#${B[$i]:-0}))
        [ "$x" -gt "$y" ] && return 1
        [ "$x" -lt "$y" ] && return 2
    done
    [ -z "$ap" ] && [ -n "$bp" ] && return 1
    [ -n "$ap" ] && [ -z "$bp" ] && return 2
    return 0
}

conf_get() { [ -f "$CONF" ] && sed -n "s/^$1=\(.*\)$/\1/p" "$CONF" | tail -n 1 || true; }

CURL=(curl -fsS --max-time 30 --max-filesize 1048576 --proto "$PROTOS" --proto-redir "$PROTOS" --max-redirs 3 -H "User-Agent: adgrmm-updater" -H "Accept: application/vnd.github+json")

# Prints the version of the real, published, stable release that would be installed (the target, or what "latest" means), or fails
# with a reason in REASON.
REASON=""
verify_release() {
    local want="$1" base repo body tag
    base="$(conf_get RELEASE_BASE)"
    if [ -n "$base" ]; then
        [[ "$base" =~ ^[a-z]+://[A-Za-z0-9._~:/@%+-]+$ ]] || { REASON="The release server address in install.conf is not usable."; return 1; }
        body="$("${CURL[@]}" "${base%/}/version.txt" 2>/dev/null | head -c 200 | tr -d '[:space:]')" || body=""
        [[ "$body" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { REASON="Could not read a stable version from the release server."; return 1; }
        if [ "$want" != latest ] && [ "$want" != "$body" ]; then REASON="The release server offers $body, not $want."; return 1; fi
        printf '%s' "$body"; return 0
    fi
    repo="$(conf_get REPO)"; repo="${repo:-adgsaas/adgrmm}"
    [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || repo="adgsaas/adgrmm"
    if [ "$want" = latest ]; then
        body="$("${CURL[@]}" "$API_BASE/repos/$repo/releases/latest" 2>/dev/null | head -c 1048576)" || body=""
        tag="$(printf '%s' "$body" | grep -m1 -oE '"tag_name"[[:space:]]*:[[:space:]]*"v?[0-9]+\.[0-9]+\.[0-9]+"' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')" || tag=""
        [ -n "$tag" ] || { REASON="Could not find the latest stable release."; return 1; }
        want="$tag"
    fi
    body="$("${CURL[@]}" "$API_BASE/repos/$repo/releases/tags/v$want" 2>/dev/null | head -c 1048576)" || body=""
    [ -n "$body" ] || { REASON="Release $want was not found on the release source."; return 1; }
    printf '%s' "$body" | grep -qE '"tag_name"[[:space:]]*:[[:space:]]*"v?'"$want"'"' || { REASON="The release source did not confirm release $want."; return 1; }
    printf '%s' "$body" | grep -qE '"draft"[[:space:]]*:[[:space:]]*false' || { REASON="Release $want is a draft."; return 1; }
    printf '%s' "$body" | grep -qE '"prerelease"[[:space:]]*:[[:space:]]*false' || { REASON="Release $want is a prerelease, not a stable release."; return 1; }
    printf '%s' "$want"
}

# ------------------------------------------------------------------ the request
REQ_RE='^[[:space:]]*\{[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+|latest)"[[:space:]]*,[[:space:]]*"requestedBy"[[:space:]]*:[[:space:]]*"([A-Za-z0-9._-]{1,64})"[[:space:]]*,[[:space:]]*"requestedAt"[[:space:]]*:[[:space:]]*"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z)"[[:space:]]*,[[:space:]]*"nonce"[[:space:]]*:[[:space:]]*"([a-f0-9]{32})"[[:space:]]*\}[[:space:]]*$'

main() {
    mkdir -p "$STATE_DIR" 2>/dev/null || { say "cannot create $STATE_DIR"; exit 1; }
    # This folder holds what the helper writes as root, so nobody else may be able to put a link or a file in it.
    local so sm
    so="$(stat -c %u -- "$STATE_DIR" 2>/dev/null)"; sm="$(stat -c %a -- "$STATE_DIR" 2>/dev/null)"
    if [ -L "$STATE_DIR" ] || [ ! -d "$STATE_DIR" ] || [ "$so" != "$(id -u)" ]; then say "$STATE_DIR must be a real folder owned by the account that runs the updater"; exit 1; fi
    case "$sm" in *[2367]|*[2367]?) say "$STATE_DIR can be written by others; the updater will not run"; exit 1 ;; esac
    # Only one at a time. A second run (a request that arrives while an upgrade runs) takes no part in it: it removes its request
    # and leaves status.json and the log of the running upgrade alone.
    exec 9>"$LOCKF"
    if ! flock -n 9; then
        say "another upgrade is running; this request is dropped"
        drop_request
        FINISHED=1
        exit 0
    fi
    HAVE_LOCK=1

    [ -e "$REQ" ] || [ -L "$REQ" ] || { say "no request"; FINISHED=1; exit 0; }
    # Not a regular file (a link, a folder, a device), or a link to something else: it is only removed, never opened.
    if [ -L "$REQ" ] || [ ! -f "$REQ" ]; then refuse "The request was not an ordinary file."; fi
    local size raw nul
    size="$(wc -c <"$REQ" 2>/dev/null | tr -d ' ')" || size=0
    [[ "$size" =~ ^[0-9]+$ ]] && [ "$size" -ge 20 ] && [ "$size" -le 1024 ] || refuse "The request has an unexpected size."
    raw="$(head -c 1100 -- "$REQ" | tr -d '\r')"
    nul="$(tr -d '\000' <"$REQ" | wc -c | tr -d ' ')"
    [ "$nul" = "$size" ] || refuse "The request contains unexpected bytes."
    if ! [[ "$raw" =~ $REQ_RE ]]; then refuse "The request is not in the expected form."; fi
    local want="${BASH_REMATCH[1]}" by="${BASH_REMATCH[2]}" at="${BASH_REMATCH[3]}" nonce="${BASH_REMATCH[5]}"
    drop_request

    T_VERSION="$want"; T_BY="$by"; T_NONCE="$nonce"; STARTED_AT="$(now_iso)"
    T_FROM="$(conf_get VERSION)"
    # A new file every time: never written through a link that might be sitting at that name.
    rm -f -- "$LOGF"; ( set -o noclobber; : >"$LOGF" ) || { say "cannot create the log"; exit 1; }; chmod 644 "$LOGF"
    write_status running validating "Checking the request."
    say "request from $by for $want (nonce $nonce)"

    # age
    local t_req t_now
    t_req="$(date -u -d "$at" +%s 2>/dev/null)" || refuse "The request has an unreadable time."
    t_now="$(date -u +%s)"
    local diff=$((t_now - t_req)); [ "$diff" -lt 0 ] && diff=$((-diff))
    [ "$diff" -le "$MAX_AGE" ] || refuse "The request is older than 10 minutes."
    # once only
    if [ -f "$NONCES" ] && grep -qx -- "$nonce" "$NONCES"; then refuse "This request was already used."; fi
    { [ -f "$NONCES" ] && [ ! -L "$NONCES" ] && tail -n 49 "$NONCES"; printf '%s\n' "$nonce"; } >"$STATE_DIR/.nonces.new" 2>/dev/null; mv -f -T "$STATE_DIR/.nonces.new" "$NONCES"

    # the install
    [ "$(conf_get INSTALLED)" = 1 ] || refuse "ADG RMM is not installed here."
    [[ "$T_FROM" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || refuse "The installed version could not be read from install.conf."
    local owner mode
    [ -f "$INSTALLER" ] && [ ! -L "$INSTALLER" ] || refuse "The installer script is missing."
    owner="$(stat -c %u -- "$INSTALLER")"; mode="$(stat -c %a -- "$INSTALLER")"
    [ "$owner" = "$(id -u)" ] || refuse "The installer script is not owned by the account that runs the updater."
    case "$mode" in *[2367]|*[2367]?) refuse "The installer script can be changed by others." ;; esac

    write_status running checking-release "Checking that the release is real and stable."
    local target
    # Not in $(...): that would lose the reason in a subshell.
    verify_release "$want" >"$STATE_DIR/.target" || { rm -f "$STATE_DIR/.target"; refuse "${REASON:-The release could not be verified.}"; }
    target="$(cat "$STATE_DIR/.target")"; rm -f "$STATE_DIR/.target"
    [[ "$target" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "The release could not be verified."
    vcmp "$target" "$T_FROM"; local c=$?
    [ "$c" = 1 ] || refuse "Version $target is not newer than the installed $T_FROM."
    T_VERSION="$target"
    say "release $target verified; installed $T_FROM"

    # an installer old enough not to know --yes is fed the answers instead
    local yes_flag=(--yes)
    grep -q -e '--yes' "$INSTALLER" || yes_flag=()

    write_status running starting "Starting the installer."
    local code rolled=false line n=0 saw_backup=0
    : >"$STATE_DIR/.rolled"
    {
        timeout --kill-after=60 "$UPGRADE_TIMEOUT" env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LANG=C.UTF-8 TERM=dumb \
            ADG_HOME="$ADG_HOME" ADG_YES=1 bash "$INSTALLER" upgrade --version "$target" "${yes_flag[@]}" --no-color </dev/null 2>&1
        echo "[installer exit $?]"
    } | while IFS= read -r line; do
        n=$((n + 1))
        [ "$n" -le "$MAX_LOG_LINES" ] || [[ "$line" == "[installer exit "* ]] || continue
        line="$(printf '%s' "$line" | tr -d '\000-\010\013-\037\177' | sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g; s/((PASSWORD|SECRET|TOKEN|KEY|PASS)[A-Za-z_]*)=[^ ]*/\1=***/Ig' | cut -c1-400)"
        printf '%s\n' "$line" >>"$LOGF"
        case "$line" in
            *"Downloading"*|*"Checksum"*) [ "$PHASE" = downloading ] || write_status running downloading "Downloading and checking the new version." ;;
            *"backed up"*) [ "$PHASE" = installing ] || write_status running installing "Installing the new version." ;;
            *"Upgrading"*) [ "$PHASE" = backing-up ] || write_status running backing-up "Backing up the database." ;;
            *"Going back to"*) printf 'x' >"$STATE_DIR/.rolled"; write_status running rolling-back "The new version did not start; going back." ;;
        esac
    done
    # The installer's exit code is the last line the loop wrote.
    code="$(tail -n 1 "$LOGF" 2>/dev/null | sed -n 's/^\[installer exit \([0-9]*\)\]$/\1/p')"
    [[ "$code" =~ ^[0-9]+$ ]] || code=1
    [ -s "$STATE_DIR/.rolled" ] && rolled=true
    rm -f "$STATE_DIR/.rolled"
    # keep the log a bounded size
    tail -n 600 "$LOGF" >"$STATE_DIR/.log.new" 2>/dev/null && mv -f -T "$STATE_DIR/.log.new" "$LOGF"

    local now_ver; now_ver="$(conf_get VERSION)"
    FINISHED=1
    if [ "$code" = 0 ] && [ "$now_ver" = "$target" ]; then
        write_status succeeded done "ADG RMM is now $target." "$(now_iso)" 0 false
        say "done: $target"
    elif [ "$rolled" = true ]; then
        write_status failed done "The new version ($target) did not start correctly, so the server went back to $T_FROM. The log shows why." "$(now_iso)" "$code" true
        say "failed, rolled back"
    else
        write_status failed done "The upgrade to $target did not finish (exit $code). Check the log here and /var/log/adgrmm-install.log; the server may need a look." "$(now_iso)" "$code" false
        say "failed with exit $code"
    fi
    exit 0
}

main "$@"
