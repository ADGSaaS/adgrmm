#!/usr/bin/env bash
# Installs (or refreshes, or removes) the upgrade helper that the console's "Upgrade now" button uses. Called by install.sh during
# install, upgrade and "install.sh updater"; it can also be run by hand as root. Safe to run again.
#
#   install-updater.sh --home /opt/adgrmm --mode docker|native [--project adgrmm] [--dry-run]
#   install-updater.sh --home /opt/adgrmm --remove
#
# What it sets up (see docs/changes/updater.md):
#   <home>/updater/adgrmm-updater.sh     the helper (root-owned; the console cannot change it)
#   <home>/data/updater/                 root-owned: status.json, upgrade.log, helper.json (the console only reads them)
#   <home>/data/updater/inbox/           the one folder the console may write: request.json
#   adgrmm-updater.path + .service       systemd runs the helper as root when request.json appears
#   config/adgrmm.env                    ADG_UPDATER_DIR / ADG_HOME / release source for the console, so it knows the helper exists
# Without systemd nothing is installed and the console shows the command to run by hand.
set -uo pipefail

HOME_DIR="/opt/adgrmm"; MODE=""; PROJECT="adgrmm"; REMOVE=0; DRY=0
UNITDIR="${ADG_UPDATER_UNITDIR:-/etc/systemd/system}"
while [ $# -gt 0 ]; do
    case "$1" in
        --home) HOME_DIR="${2:-}"; shift ;;
        --mode) MODE="${2:-}"; shift ;;
        --project) PROJECT="${2:-}"; shift ;;
        --remove) REMOVE=1 ;;
        --dry-run) DRY=1 ;;
        *) echo "install-updater: unknown option $1" >&2; exit 2 ;;
    esac
    shift
done
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ "$HOME_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "install-updater: unusable install folder: $HOME_DIR" >&2; exit 2; }
[[ "$PROJECT" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || { echo "install-updater: unusable project name" >&2; exit 2; }
SUFFIX=""; [ "$PROJECT" = adgrmm ] || SUFFIX="-$PROJECT"
STATE="$HOME_DIR/data/updater"
UNIT="adgrmm-updater$SUFFIX"
# Ownership is set when run as root (always the case in an install); a test run as an ordinary user skips it.
own() { if [ "$(id -u)" = 0 ]; then chown "$@"; fi; }
have_systemd() { [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; }
conf_get() { [ -f "$HOME_DIR/install.conf" ] && sed -n "s/^$1=\(.*\)$/\1/p" "$HOME_DIR/install.conf" | tail -n 1 || true; }

if [ "$REMOVE" = 1 ]; then
    if have_systemd; then
        systemctl disable --now "$UNIT.path" >/dev/null 2>&1 || true
        rm -f "$UNITDIR/$UNIT.path" "$UNITDIR/$UNIT.service"
        systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    rm -rf "$HOME_DIR/updater"
    exit 0
fi

case "$MODE" in docker|native) ;; *) echo "install-updater: --mode docker or native is needed" >&2; exit 2 ;; esac
for f in adgrmm-updater.sh adgrmm-updater.service.in adgrmm-updater.path.in; do [ -f "$SRC/$f" ] || { echo "install-updater: $f is missing next to this script" >&2; exit 1; }; done

if ! have_systemd && [ "$DRY" != 1 ]; then
    rm -f "$STATE/helper.json" 2>/dev/null || true
    echo "systemd is not available here, so the console cannot start upgrades by itself. Upgrade from the command line: sudo bash $HOME_DIR/install.sh upgrade"
    exit 0
fi

# the folder the console may write (the owner of the container's user, or the service account)
if [ "$MODE" = docker ]; then OWN="1000:1000"; else OWN="$(id -u adgrmm 2>/dev/null):$(id -g adgrmm 2>/dev/null)"; fi
[[ "$OWN" =~ ^[0-9]+:[0-9]+$ ]] || [ "$MODE" = docker ] || { echo "install-updater: the service account adgrmm does not exist yet" >&2; exit 1; }

# The helper, replaced in one step (a running copy keeps its old file).
mkdir -p "$HOME_DIR/updater"; own root:root "$HOME_DIR/updater"; chmod 755 "$HOME_DIR/updater"
tmp="$(mktemp "$HOME_DIR/updater/.helper.XXXXXX")"
cat "$SRC/adgrmm-updater.sh" >"$tmp"; own root:root "$tmp"; chmod 755 "$tmp"; mv -f -T "$tmp" "$HOME_DIR/updater/adgrmm-updater.sh"

# The state folder belongs to root and is not writable by the console; only inbox/ is.
mkdir -p "$STATE/inbox"
own root:root "$STATE"; chmod 755 "$STATE"
own "$OWN" "$STATE/inbox"; chmod 750 "$STATE/inbox"

# What the console reads to know the helper is there, and where the release source is (the same one the installer uses).
envf="$HOME_DIR/config/adgrmm.env"
if [ -f "$envf" ]; then
    inpath="$STATE"; [ "$MODE" = docker ] && inpath=/data/updater
    base="$(conf_get RELEASE_BASE)"; repo="$(conf_get REPO)"
    tmp="$(mktemp "$HOME_DIR/config/.env.XXXXXX")"
    grep -v -E '^(ADG_UPDATER_DIR|ADG_HOME|ADG_RELEASE_BASE|ADG_REPO)=' "$envf" >"$tmp" || true
    { echo "ADG_HOME=$HOME_DIR"; echo "ADG_UPDATER_DIR=$inpath"
      [ -z "$base" ] || echo "ADG_RELEASE_BASE=$base"
      [ -z "$repo" ] || echo "ADG_REPO=$repo"; } >>"$tmp"
    if [ "$(id -u)" = 0 ]; then chown --reference="$envf" "$tmp"; fi; chmod --reference="$envf" "$tmp"; mv -f -T "$tmp" "$envf"
fi

# systemd
for t in service path; do
    sed -e "s|@ADG_HOME@|$HOME_DIR|g" -e "s|@PROJECT@|$PROJECT|g" -e "s|@SUFFIX@|$SUFFIX|g" "$SRC/adgrmm-updater.$t.in" >"$UNITDIR/$UNIT.$t.new"
    chmod 644 "$UNITDIR/$UNIT.$t.new"; mv -f "$UNITDIR/$UNIT.$t.new" "$UNITDIR/$UNIT.$t"
done
if [ "$DRY" != 1 ]; then
    systemctl daemon-reload
    systemctl enable "$UNIT.path" >/dev/null 2>&1 || true
    # start (or keep) watching; never restarts the service, which may be the very upgrade that called this
    systemctl start "$UNIT.path" || { echo "install-updater: could not start $UNIT.path" >&2; exit 1; }
fi

tmp="$(mktemp "$STATE/.helper.XXXXXX")"
printf '{"helperVersion":1,"installedAt":"%s","mode":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$MODE" >"$tmp"
chmod 644 "$tmp"; mv -f -T "$tmp" "$STATE/helper.json"
echo "The upgrade helper is installed ($UNIT.path is watching $STATE/inbox)."
