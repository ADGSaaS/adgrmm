#!/usr/bin/env bash
# Tests the agent package folder logic of install.sh (seeding, upgrades, migration, atomic copies, snapshot and rollback) against
# fake bundle and persistent folders. Nothing is installed; run it anywhere with bash and coreutils:  bash install/test/agent-slots.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export ADG_INSTALL_SOURCE_ONLY=1 ADG_HOME="$(mktemp -d)"
# shellcheck disable=SC1091
. "$HERE/../install.sh"
set +e +E; trap - ERR   # the installer turns on errexit and an ERR trap; the tests do their own checking
USE_COLOR=0; setup_colors
ROOT="$(mktemp -d)"; trap 'rm -rf "$ROOT" "$ADG_HOME"' EXIT
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); printf 'ok   %s\n' "$1"; }
no_() { FAIL=$((FAIL+1)); printf 'FAIL %s\n' "$1"; }
t() { local name="$1"; shift; if "$@"; then ok_ "$name"; else no_ "$name"; fi; }
quiet_seed() { seed_agent_packages "$@" >/dev/null 2>&1; }

sha() { sha256sum "$1" | awk '{print $1}'; }
# put <dir> <os> <version> [content]: a valid package in <dir>
put() {
    local d="$1" os="$2" v="$3" c="${4:-build $3 $RANDOM$RANDOM}" f; f="$(pkg_file "$os")"
    mkdir -p "$d"; printf '%s' "$c" >"$d/$f"
    printf '{\n  "version": "%s",\n  "sha256": "%s"\n}\n' "$v" "$(sha "$d/$f")" >"$d/version.json"
}
ver() { pkg_slot_version "$1" "$2" 2>/dev/null; }
content() { cat "$1/$(pkg_file "$2")" 2>/dev/null; }
case_dir() { mkdir -p "$ROOT/$1"; printf '%s' "$ROOT/$1"; }

# ---------------------------------------------------------------- version compare
t "1.10.0 is newer than 1.9.0" pkg_ver_newer 1.10.0 1.9.0
! pkg_ver_newer 1.3.46 1.3.46 && ok_ "equal is not newer" || no_ "equal is not newer"
! pkg_ver_newer 1.3.9 1.3.10 && ok_ "1.3.9 is not newer than 1.3.10" || no_ "1.3.9 is not newer than 1.3.10"
pkg_ver_newer 1.3.46.1 1.3.46 && ok_ "four part version is newer" || no_ "four part version is newer"

# ---------------------------------------------------------------- first install
c="$(case_dir first)"; B="$c/bundle"; P="$c/data/agent-packages"
put "$B/windows" windows 1.3.46 WIN46; put "$B/linux" linux 1.3.46 LIN46
quiet_seed "$B" "$P" ""
t "first install: stable windows seeded" test "$(ver "$P/windows" windows)" = 1.3.46
t "first install: stable linux seeded" test "$(ver "$P/linux" linux)" = 1.3.46
t "first install: candidate and previous empty" test ! -e "$P/candidate" -a ! -e "$P/previous"
t "first install: marker written" test -e "$P/.seeded"
t "first install: no temp files left" test -z "$(find "$P" -name '*.tmp.*')"

# ---------------------------------------------------------------- upgrade with a newer bundle
rm -rf "$B"; put "$B/windows" windows 1.3.50 WIN50; put "$B/linux" linux 1.3.46 LIN46
put "$P/candidate/windows" windows 1.3.60 CAND60
quiet_seed "$B" "$P" "$c/oldrelease"
t "newer bundle: windows stable becomes 1.3.50" test "$(ver "$P/windows" windows)" = 1.3.50
t "newer bundle: old stable moved to previous" test "$(ver "$P/previous/windows" windows)" = 1.3.46 -a "$(content "$P/previous/windows" windows)" = WIN46
t "newer bundle: candidate untouched" test "$(content "$P/candidate/windows" windows)" = CAND60
t "newer bundle: linux (equal) untouched, no previous" test "$(ver "$P/linux" linux)" = 1.3.46 -a ! -e "$P/previous/linux"

# ---------------------------------------------------------------- equal and older bundles
put "$P/previous/linux" linux 1.3.40 LIN40; put "$P/candidate/linux" linux 1.3.47 LIN47
rm -rf "$B"; put "$B/windows" windows 1.3.50 WIN50b; put "$B/linux" linux 1.3.30 LIN30
quiet_seed "$B" "$P" "$c/oldrelease"
t "equal bundle: stable unchanged" test "$(content "$P/windows" windows)" = WIN50
t "older bundle: stable unchanged" test "$(content "$P/linux" linux)" = LIN46
t "equal/older bundle: candidate and previous survive" test "$(content "$P/candidate/linux" linux)" = LIN47 -a "$(content "$P/previous/linux" linux)" = LIN40 -a "$(content "$P/candidate/windows" windows)" = CAND60 -a "$(content "$P/previous/windows" windows)" = WIN46

# ---------------------------------------------------------------- migration from the read-only layout
c="$(case_dir migrate1)"; OLD="$c/old"; B="$c/bundle"; P="$c/data/agent-packages"
put "$OLD/windows" windows 1.3.44 OLDWIN; put "$OLD/linux" linux 1.3.44 OLDLIN
put "$B/windows" windows 1.3.44 OLDWIN; put "$B/linux" linux 1.3.44 OLDLIN
quiet_seed "$B" "$P" "$OLD"
t "migration without candidate: stable from the old release" test "$(content "$P/windows" windows)" = OLDWIN -a "$(ver "$P/linux" linux)" = 1.3.44
t "migration without candidate: no candidate, no previous" test ! -e "$P/candidate" -a ! -e "$P/previous"

c="$(case_dir migrate2)"; OLD="$c/old"; B="$c/bundle"; P="$c/data/agent-packages"
put "$OLD/windows" windows 1.3.44 OLDWIN; put "$OLD/linux" linux 1.3.44 OLDLIN
put "$OLD/candidate/windows" windows 1.3.45 HANDCAND; put "$OLD/previous/windows" windows 1.3.43 OLDPREV
put "$B/windows" windows 1.3.46 NEWWIN; put "$B/linux" linux 1.3.44 OLDLIN
quiet_seed "$B" "$P" "$OLD"
t "migration with slots: candidate carried over" test "$(content "$P/candidate/windows" windows)" = HANDCAND
t "migration with slots: newer bundle then becomes stable" test "$(content "$P/windows" windows)" = NEWWIN
t "migration with slots: old stable (not the old previous) is now previous" test "$(content "$P/previous/windows" windows)" = OLDWIN
t "migration with slots: linux untouched" test "$(content "$P/linux" linux)" = OLDLIN -a ! -e "$P/candidate/linux"

c="$(case_dir migrate3)"; OLD="$c/old"; B="$c/bundle"; P="$c/data/agent-packages"
put "$OLD/windows" windows 1.3.44 OLDWIN; put "$OLD/previous/windows" windows 1.3.43 OLDPREV; put "$OLD/candidate/windows" windows 1.3.45 HANDCAND
put "$B/windows" windows 1.3.44 OLDWIN; put "$B/linux" linux 1.3.44 OLDLIN
quiet_seed "$B" "$P" "$OLD"
t "migration, bundle equal: candidate and previous both carried over" test "$(content "$P/candidate/windows" windows)" = HANDCAND -a "$(content "$P/previous/windows" windows)" = OLDPREV
# A later upgrade must not bring back a candidate that was withdrawn since.
rm -rf "$P/candidate"
quiet_seed "$B" "$P" "$OLD"
t "legacy slots are migrated once only (withdrawn candidate stays gone)" test ! -e "$P/candidate"

# ---------------------------------------------------------------- one OS missing in the bundle
c="$(case_dir missing)"; B="$c/bundle"; P="$c/data/agent-packages"
put "$B/windows" windows 1.3.46 WIN
quiet_seed "$B" "$P" ""
t "bundle without linux: windows seeded, linux left empty" test "$(ver "$P/windows" windows)" = 1.3.46 -a ! -e "$P/linux/version.json"
put "$P/linux" linux 1.3.40 KEEPLIN
quiet_seed "$B" "$P" ""
t "bundle without linux: an existing linux stable is kept" test "$(content "$P/linux" linux)" = KEEPLIN
c="$(case_dir nobundle)"; P="$c/data/agent-packages"
quiet_seed "$c/none" "$P" ""
t "no bundle packages at all: succeeds with empty slots" test -e "$P/.seeded" -a ! -e "$P/windows"

# ---------------------------------------------------------------- corrupt bundle never replaces a valid stable
c="$(case_dir corrupt)"; B="$c/bundle"; P="$c/data/agent-packages"
put "$P/windows" windows 1.3.40 GOODWIN; put "$P/linux" linux 1.3.40 GOODLIN; : >"$P/.seeded"
put "$B/windows" windows 1.3.99 BADWIN; echo '{ not json' >"$B/windows/version.json"
put "$B/linux" linux 1.3.99 BADLIN; printf '{"version":"1.3.99","sha256":"%064d"}' 0 >"$B/linux/version.json"
quiet_seed "$B" "$P" ""
t "corrupt version.json does not replace stable" test "$(content "$P/windows" windows)" = GOODWIN -a "$(ver "$P/windows" windows)" = 1.3.40
t "hash mismatch in the bundle does not replace stable" test "$(content "$P/linux" linux)" = GOODLIN
t "no previous created from a refused bundle" test ! -e "$P/previous"
put "$B/windows" windows 1.3.99 TRUNC; head -c 3 "$B/windows/$(pkg_file windows)" >"$ROOT/x"; cp "$ROOT/x" "$B/windows/$(pkg_file windows)"
quiet_seed "$B" "$P" ""
t "truncated bundle package does not replace stable" test "$(content "$P/windows" windows)" = GOODWIN

# A damaged stable in the persistent folder is refilled from a good bundle, a damaged stable is never moved to previous.
c="$(case_dir broken)"; B="$c/bundle"; P="$c/data/agent-packages"
put "$P/windows" windows 1.3.40 GOODWIN; echo X >>"$P/windows/$(pkg_file windows)"; : >"$P/.seeded"
put "$B/windows" windows 1.3.40 BUNDLEWIN
quiet_seed "$B" "$P" ""
t "invalid stable is refilled from the bundle" test "$(content "$P/windows" windows)" = BUNDLEWIN -a ! -e "$P/previous"

# ---------------------------------------------------------------- atomic copies
c="$(case_dir atomic)"; B="$c/bundle"; P="$c/data/agent-packages"
put "$P/windows" windows 1.3.40 OLDSTABLE; put "$B/windows" windows 1.3.50 NEWSTABLE; : >"$P/.seeded"
# the second cp (version.json) fails: the package copy was only ever made to a temporary name
n=0; cp() { n=$((n+1)); if [ "$n" -eq 2 ]; then return 1; fi; command cp "$@"; }
pkg_copy_slot "$B/windows" "$P/windows" windows; rc=$?
unset -f cp
t "interrupted copy reports failure" test "$rc" -ne 0
t "interrupted copy leaves the old stable valid" test "$(ver "$P/windows" windows)" = 1.3.40 -a "$(content "$P/windows" windows)" = OLDSTABLE
t "interrupted copy leaves no temp files" test -z "$(find "$P" -name '*.tmp.*')"
# the package copy is corrupted on the way (a hash check fails before anything is renamed)
n=0; cp() { command cp "$@"; local rc=$?; n=$((n+1)); if [ "$n" -eq 1 ]; then echo corrupt >>"$2"; fi; return $rc; }
pkg_copy_slot "$B/windows" "$P/windows" windows; rc=$?
unset -f cp
t "a copy that fails its hash check is not put in place" test "$rc" -ne 0 -a "$(content "$P/windows" windows)" = OLDSTABLE
# the whole upgrade, with the copy into stable failing: previous exists, stable is still the old one
n=0; cp() { n=$((n+1)); if [ "$n" -ge 3 ]; then return 1; fi; command cp "$@"; }
quiet_seed "$B" "$P" ""
unset -f cp
t "failed upgrade copy keeps the old stable" test "$(content "$P/windows" windows)" = OLDSTABLE -a "$(ver "$P/windows" windows)" = 1.3.40
quiet_seed "$B" "$P" ""
t "the next run completes the upgrade" test "$(content "$P/windows" windows)" = NEWSTABLE -a "$(content "$P/previous/windows" windows)" = OLDSTABLE
# a stale temp file from a killed run is cleaned up
: >"$P/windows/.$(pkg_file windows).tmp.99999"
pkg_copy_slot "$B/windows" "$P/windows" windows
t "stale temp files from a killed copy are removed" test -z "$(find "$P" -name '*.tmp.*')"

# ---------------------------------------------------------------- snapshot and rollback
c="$(case_dir rollback)"; B="$c/bundle"; P="$c/data/agent-packages"
put "$P/windows" windows 1.3.40 W40; put "$P/linux" linux 1.3.40 L40; put "$P/candidate/windows" windows 1.3.45 C45; : >"$P/.seeded"
put "$B/windows" windows 1.3.50 W50; put "$B/linux" linux 1.3.50 L50
pkg_snapshot "$P"; quiet_seed "$B" "$P" ""
t "upgrade changed the slots" test "$(content "$P/windows" windows)" = W50 -a "$(content "$P/previous/linux" linux)" = L40
pkg_restore "$P"
t "rollback restores stable" test "$(content "$P/windows" windows)" = W40 -a "$(content "$P/linux" linux)" = L40
t "rollback restores candidate and removes what the upgrade added" test "$(content "$P/candidate/windows" windows)" = C45 -a ! -e "$P/previous"
t "rollback removes the snapshot" test ! -e "$P.pre-upgrade"
pkg_snapshot "$P"; pkg_snapshot_drop "$P"
t "a finished upgrade drops the snapshot" test ! -e "$P.pre-upgrade"

# ---------------------------------------------------------------- environment file and status
export ADG_HOME="$ROOT/home"; mkdir -p "$ADG_HOME/config"
printf 'A=1\nAGENT_PKG_DIR=%s/current/agent-packages\nB=2\n' "$ADG_HOME" >"$ADG_HOME/config/adgrmm.env"
MODE=docker; pkg_point_env
t "docker mode keeps the in-container AGENT_PKG_DIR" grep -q "current/agent-packages" "$ADG_HOME/config/adgrmm.env"
MODE=native; pkg_point_env
t "native mode points AGENT_PKG_DIR at the persistent folder" grep -qx "AGENT_PKG_DIR=$ADG_HOME/data/agent-packages" "$ADG_HOME/config/adgrmm.env"
t "other settings are kept" grep -qx "B=2" "$ADG_HOME/config/adgrmm.env"
put "$ADG_HOME/data/agent-packages/windows" windows 1.3.9 W; put "$ADG_HOME/data/agent-packages/candidate/windows" windows 1.3.10 C
r="$(pkg_report)"
t "status lists slots with versions" bash -c 'echo "$1" | grep -q "windows  *stable  *1.3.9" && echo "$1" | grep -q "windows  *candidate  *1.3.10" && echo "$1" | grep -q "linux  *stable  *-"' _ "$r"

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
