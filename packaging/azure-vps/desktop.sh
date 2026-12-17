#!/usr/bin/env bash
# Opt-in virtual desktop for the self-hosted OpenWork server. Run with sudo:
#   sudo openwork-vps desktop setup|start|stop|status|remove
set -euo pipefail

ROOT="${OPENWORK_VPS_ROOT:-}"
ENV_DIR="$ROOT/etc/openwork"
ENV_FILE="$ENV_DIR/openwork.env"
DESKTOP_ENV="$ENV_DIR/desktop.env"
AUTH_FILE="$ENV_DIR/desktop-auth.json"
UNIT_DIR="$ROOT/etc/systemd/system"
UNIT_FILE="$UNIT_DIR/openwork-desktop.service"
LIB_DIR="$ROOT/usr/local/lib/openwork-vps"
SOURCE_DIR="${OPENWORK_DESKTOP_SOURCE_DIR:-$LIB_DIR/desktop}"
TARGET_SESSION="$LIB_DIR/desktop/session.sh"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
STATE_DIR="${OPENWORK_DESKTOP_STATE_DIR:-/home/openwork/.openwork-desktop}"
PACMAN_PACKAGES=(xorg-server-xvfb openbox chromium xdotool imagemagick python x11vnc xorg-xauth openssl)
# Ubuntu has no Chromium deb (chromium-browser only installs the snap), so the
# apt path uses Google Chrome. x11-utils provides xwininfo for the input worker.
APT_PACKAGES=(xvfb openbox google-chrome-stable xdotool imagemagick python3 x11vnc xauth openssl x11-utils)
CHROME_REPO_URL="https://dl.google.com/linux/chrome-stable/deb/"
CHROME_KEY_URL="https://dl.google.com/linux/linux_signing_key.pub"
VNC_VIEW_PORT_DEFAULT=5900
VNC_CONTROL_PORT_DEFAULT=5901
DISPLAY_DEFAULT=":99"

die() { echo "openwork-vps desktop: $*" >&2; exit 1; }
need_root() {
  [ "$(id -u)" -eq 0 ] || [ "${OPENWORK_VPS_ALLOW_NONROOT:-0}" = "1" ] || die "run with sudo"
}
is_root() { [ "$(id -u)" -eq 0 ]; }
own() {
  local owner="$1"; shift
  if is_root && id openwork >/dev/null 2>&1; then chown "$owner" "$@"; fi
}
real() { realpath -m "$1"; }

env_value_in() { # env_value_in <file> <name>
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}
env_value() { env_value_in "$ENV_FILE" "$1"; }
set_env_file() { # set_env_file <file> <name> <value>
  local file="$1" name="$2" value="$3"
  if grep -q "^$name=" "$file"; then
    sed -i "s|^$name=.*|$name=$value|" "$file"
  else
    printf '%s=%s\n' "$name" "$value" >>"$file"
  fi
}
remove_env_file() { # remove_env_file <file> <name>
  [ -f "$1" ] || return 0
  sed -i "/^$2=/d" "$1"
}

# Sets MISSING to the packages in PACKAGES that are not installed.
find_missing_pacman() {
  local missing_raw status
  set +e
  missing_raw="$(pacman -T "${PACKAGES[@]}" 2>/dev/null)"
  status=$?
  set -e
  MISSING=()
  if [ -n "$missing_raw" ]; then
    read -r -a MISSING <<<"$(printf '%s' "$missing_raw" | tr '\n' ' ')"
  elif [ "$status" -ne 0 ]; then
    die "could not check installed packages with pacman; nothing was installed or configured"
  fi
}
find_missing_apt() {
  local package state status
  MISSING=()
  for package in "${PACKAGES[@]}"; do
    set +e
    state="$(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null)"
    status=$?
    set -e
    # dpkg-query exits 1 for a package it has never seen.
    [ "$status" -le 1 ] || die "could not check installed packages with dpkg-query; nothing was installed or configured"
    [ "$state" = installed ] || MISSING+=("$package")
  done
}

# Google's signed apt repository. The file name matches the one the Chrome
# package writes for itself, so installing Chrome replaces it instead of adding
# a second entry for the same repository.
add_chrome_repo() {
  local sources_dir="$ROOT/etc/apt/sources.list.d"
  local key="$ROOT/usr/share/keyrings/google-chrome.asc"
  local arch
  # Already configured by an earlier install of Chrome.
  [ ! -f "$sources_dir/google-chrome.list" ] && [ ! -f "$sources_dir/google-chrome.sources" ] || return 0
  arch="$(dpkg --print-architecture)"
  case "$arch" in
    amd64|arm64) ;;
    *) die "Google Chrome has no package for $arch; nothing was installed or configured" ;;
  esac
  command -v curl >/dev/null 2>&1 || die "curl is missing; re-run the OpenWork installer"
  install -d -m 0755 "$sources_dir" "$(dirname "$key")"
  if ! curl -fsSL "$CHROME_KEY_URL" -o "$key.tmp"; then
    rm -f "$key.tmp"
    die "could not download Google's signing key; nothing was installed or configured"
  fi
  chmod 0644 "$key.tmp"
  mv "$key.tmp" "$key"
  cat >"$sources_dir/google-chrome.sources" <<EOF
Types: deb
URIs: $CHROME_REPO_URL
Suites: stable
Components: main
Architectures: $arch
Signed-By: $key
EOF
  chmod 0644 "$sources_dir/google-chrome.sources"
}

install_pacman() {
  # Never run pacman -Syu here. Install only the missing packages.
  if ! pacman -S --noconfirm --needed "${MISSING[@]}"; then
    die "package download or install failed; nothing was configured. Check your network and package database, run 'sudo pacman -Syu' yourself, then re-run: sudo openwork-vps desktop setup"
  fi
}
install_apt() {
  case " ${MISSING[*]} " in
    *" google-chrome-stable "*) add_chrome_repo ;;
  esac
  # Never run apt upgrade or full-upgrade here. Install only the missing packages.
  if ! apt-get update \
    || ! DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove "${MISSING[@]}"; then
    die "package download or install failed; the desktop was not configured. Check your network and the apt errors above, then re-run: sudo openwork-vps desktop setup"
  fi
}

write_password_file() {
  local password="$1"
  local tmp="$AUTH_FILE.tmp.$$"
  umask 027
  if ! printf '%s' "$password" | "$NODE_BIN" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const password = fs.readFileSync(0, "utf8");
if (password.length < 8) process.exit(2);
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(password, salt, 32);
fs.writeFileSync(process.argv[1], JSON.stringify({ version: 1, salt: salt.toString("hex"), hash: hash.toString("hex") }) + "\n", { mode: 0o600 });
' "$tmp"; then
    rm -f "$tmp"
    die "Could not save the desktop password."
  fi
  chmod 0640 "$tmp"
  own root:openwork "$tmp"
  mv "$tmp" "$AUTH_FILE"
}

cmd_setup() {
  need_root
  local reset_password=0
  for arg in "$@"; do
    case "$arg" in
      --reset-password) reset_password=1 ;;
      -h|--help) usage; return 0 ;;
      *) die "unknown setup option: $arg" ;;
    esac
  done

  [ -f "$ENV_FILE" ] || die "OpenWork is not installed yet. Run the installer first."
  command -v systemctl >/dev/null 2>&1 || die "this needs systemd"
  local pkg
  if command -v pacman >/dev/null 2>&1; then
    pkg=pacman; PACKAGES=("${PACMAN_PACKAGES[@]}")
  elif command -v apt-get >/dev/null 2>&1 && command -v dpkg-query >/dev/null 2>&1; then
    pkg=apt; PACKAGES=("${APT_PACKAGES[@]}")
  else
    die "desktop setup supports Ubuntu (apt) and Arch-based systems such as CachyOS (pacman)"
  fi
  [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "node is missing; re-run the OpenWork installer"
  local source_unit="$SOURCE_DIR/openwork-desktop.service"
  local source_session="$SOURCE_DIR/session.sh"
  [ -f "$source_unit" ] || die "missing desktop unit at $source_unit"
  [ -f "$source_session" ] || die "missing desktop session script at $source_session"

  echo "Packages needed for the virtual desktop:"
  printf '  %s\n' "${PACKAGES[@]}"
  local answer
  "find_missing_$pkg"
  if [ "${#MISSING[@]}" -gt 0 ]; then
    echo "Missing packages: ${MISSING[*]}"
    if [ "$pkg" = apt ]; then
      case " ${MISSING[*]} " in
        *" google-chrome-stable "*) echo "google-chrome-stable comes from Google's apt repository ($CHROME_REPO_URL), which will be added to this machine." ;;
      esac
    fi
    printf 'Install these packages with %s now? [y/N] ' "$pkg"
    IFS= read -r answer || true
    case "${answer:-}" in
      y|Y|yes|YES) ;;
      *) die "cancelled; nothing was installed or configured" ;;
    esac
    "install_$pkg"
  else
    echo "All required packages are already installed."
  fi

  local missing_cmd=()
  local cmd
  for cmd in Xvfb openbox xdotool import identify x11vnc python3 xauth openssl; do
    command -v "$cmd" >/dev/null 2>&1 || missing_cmd+=("$cmd")
  done
  local browser=""
  if [ "$pkg" = apt ]; then
    command -v xwininfo >/dev/null 2>&1 || missing_cmd+=(xwininfo)
    # Not chromium-browser: on Ubuntu that is the snap launcher.
    browser="$(command -v google-chrome-stable || true)"
    [ -n "$browser" ] || missing_cmd+=(google-chrome-stable)
  elif ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
    missing_cmd+=(chromium)
  fi
  if [ "${#missing_cmd[@]}" -gt 0 ]; then
    die "these commands are still missing after package install: ${missing_cmd[*]}; install the desktop packages and re-run"
  fi

  install -d -m 0750 "$ENV_DIR"
  own root:openwork "$ENV_DIR"

  if [ "$reset_password" = 0 ] && [ -s "$AUTH_FILE" ]; then
    echo "Keeping the existing virtual desktop password (use --reset-password to change it)."
  else
    local password="" confirm=""
    if [ -n "${OPENWORK_DESKTOP_PASSWORD:-}" ]; then
      password="$OPENWORK_DESKTOP_PASSWORD"
      unset OPENWORK_DESKTOP_PASSWORD
    else
      local tty=/dev/tty
      if [ ! -r "$tty" ] || [ ! -t 0 ]; then
        die "no terminal to ask for the desktop password; run in a terminal or set OPENWORK_DESKTOP_PASSWORD"
      fi
      read -r -s -p "Choose a virtual desktop password (at least 8 characters): " password <"$tty"
      printf '\n' >&2
      read -r -s -p "Repeat the password: " confirm <"$tty"
      printf '\n' >&2
      [ "$password" = "$confirm" ] || die "passwords did not match"
      unset confirm
    fi
    [ "${#password}" -ge 8 ] || die "use a desktop password with at least 8 characters"
    write_password_file "$password"
    unset password
    echo "Saved the virtual desktop password hash in $AUTH_FILE (the password is not logged)."
  fi

  local vnc_view="${OPENWORK_DESKTOP_VNC_PORT:-$VNC_VIEW_PORT_DEFAULT}"
  local vnc_control="${OPENWORK_DESKTOP_VNC_CONTROL_PORT:-$VNC_CONTROL_PORT_DEFAULT}"
  local display="${OPENWORK_DESKTOP_DISPLAY:-$DISPLAY_DEFAULT}"
  local xauthority="$STATE_DIR/Xauthority"
  local chromium_profile="$STATE_DIR/chromium"
  install -d -m 0700 "$STATE_DIR" "$STATE_DIR/chromium"
  own openwork:openwork "$STATE_DIR" "$STATE_DIR/chromium"

  umask 027
  cat >"$DESKTOP_ENV" <<EOF
OPENWORK_DESKTOP_DISPLAY=$display
OPENWORK_DESKTOP_VNC_PORT=$vnc_view
OPENWORK_DESKTOP_VNC_CONTROL_PORT=$vnc_control
OPENWORK_DESKTOP_XAUTHORITY=$xauthority
OPENWORK_DESKTOP_CHROMIUM_PROFILE=$chromium_profile
OPENWORK_DESKTOP_AUTH_FILE=$AUTH_FILE
OPENWORK_DESKTOP_STATE_DIR=$STATE_DIR
OPENWORK_DESKTOP_CHROMIUM_DEBUG_PORT=9222
EOF
  [ -z "$browser" ] || set_env_file "$DESKTOP_ENV" OPENWORK_DESKTOP_BROWSER "$browser"
  chmod 0640 "$DESKTOP_ENV"
  own root:openwork "$DESKTOP_ENV"

  set_env_file "$ENV_FILE" OPENWORK_DESKTOP 1
  own root:openwork "$ENV_FILE"

  install -d -m 0755 "$LIB_DIR/desktop"
  if [ "$(real "$source_session")" != "$(real "$TARGET_SESSION")" ]; then
    install -m 0755 "$source_session" "$TARGET_SESSION"
  else
    chmod 0755 "$TARGET_SESSION"
  fi
  install -d -m 0755 "$UNIT_DIR"
  install -m 0644 "$source_unit" "$UNIT_FILE"

  systemctl daemon-reload
  systemctl enable --now openwork-desktop.service >/dev/null
  systemctl try-restart openwork.service >/dev/null 2>&1 || true
  echo
  echo "Virtual desktop enabled. Open a chat in the web UI and choose Virtual desktop."
  echo "  Desktop password: set during setup (stored only as a scrypt hash)"
  echo "  View: sudo openwork-vps desktop status"
}

cmd_start() {
  need_root
  [ -f "$ENV_FILE" ] || die "OpenWork is not installed yet. Run the installer first."
  [ -f "$UNIT_FILE" ] || die "the virtual desktop is not set up; run: sudo openwork-vps desktop setup"
  [ -s "$AUTH_FILE" ] || die "the desktop password is missing; run: sudo openwork-vps desktop setup --reset-password"
  systemctl start openwork-desktop.service
  echo "virtual desktop started"
}

cmd_stop() {
  need_root
  systemctl stop openwork-desktop.service
  echo "virtual desktop stopped"
}

cmd_status() {
  need_root
  local display vnc_view vnc_control xauthority
  display="$(env_value_in "$DESKTOP_ENV" OPENWORK_DESKTOP_DISPLAY || true)"; display="${display:-$DISPLAY_DEFAULT}"
  vnc_view="$(env_value_in "$DESKTOP_ENV" OPENWORK_DESKTOP_VNC_PORT || true)"; vnc_view="${vnc_view:-$VNC_VIEW_PORT_DEFAULT}"
  vnc_control="$(env_value_in "$DESKTOP_ENV" OPENWORK_DESKTOP_VNC_CONTROL_PORT || true)"; vnc_control="${vnc_control:-$VNC_CONTROL_PORT_DEFAULT}"
  xauthority="$(env_value_in "$DESKTOP_ENV" OPENWORK_DESKTOP_XAUTHORITY || true)"; xauthority="${xauthority:-$STATE_DIR/Xauthority}"

  systemctl --no-pager --lines=0 status openwork-desktop.service 2>&1 || true
  if systemctl is-active --quiet openwork-desktop.service 2>/dev/null; then
    echo "service: active"
  else
    echo "service: inactive"
  fi
  if [ -s "$AUTH_FILE" ]; then
    echo "password: configured"
  else
    echo "password: missing (run setup)"
  fi
  echo "display: $display (1280x800 virtual screen)"

  local listeners state recv send local peer warning=0
  listeners="$(ss -Hltn 2>/dev/null || true)"
  if [ -n "$listeners" ]; then
    while read -r state recv send local peer; do
      case "$local" in
        *":$vnc_view"|*":$vnc_control") ;;
        *) continue ;;
      esac
      echo "listener: $local"
      case "$local" in
        127.0.0.1:*|"[::1]:"*) ;;
        *) echo "WARNING: VNC port is not loopback only"; warning=1 ;;
      esac
    done <<<"$listeners"
  fi
  if [ "$warning" = 0 ]; then
    echo "vnc ports: loopback only (view $vnc_view, control $vnc_control)"
  fi
  if is_root && command -v runuser >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
    local geometry
    if geometry="$(runuser -u openwork -- env DISPLAY="$display" XAUTHORITY="$xauthority" xdotool getdisplaygeometry 2>/dev/null)"; then
      echo "display geometry: $geometry"
    else
      echo "display geometry: unavailable"
    fi
  fi
}

cmd_remove() {
  need_root
  systemctl disable --now openwork-desktop.service >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE" "$AUTH_FILE" "$DESKTOP_ENV"
  remove_env_file "$ENV_FILE" OPENWORK_DESKTOP
  rm -rf "$STATE_DIR"
  systemctl daemon-reload
  systemctl try-restart openwork.service >/dev/null 2>&1 || true
  echo "virtual desktop removed (installed packages were left in place)"
}

usage() {
  cat <<'EOF'
usage: sudo openwork-vps desktop <command>

  setup [--reset-password]   list needed packages, ask before installing them,
                             set the live-view password and enable the service
  start                      start the virtual desktop service
  stop                       stop the virtual desktop service
  status                     service, password, listeners and display check
  remove                     stop and delete the service, password and profile
EOF
}

command="${1:-}"
[ -n "$command" ] || { usage; exit 2; }
shift || true
case "$command" in
  setup) cmd_setup "$@" ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  remove) cmd_remove ;;
  -h|--help|help) usage ;;
  *) usage; exit 2 ;;
esac
