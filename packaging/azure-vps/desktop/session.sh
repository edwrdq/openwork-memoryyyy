#!/usr/bin/env bash
# Starts the opt-in virtual desktop: Xvfb, a light window manager, Chromium with
# its own saved profile, and loopback-only VNC listeners. Runs as openwork under
# systemd; openwork-desktop.service caps memory and isolates crashes from the
# OpenWork server.
set -euo pipefail
umask 077

STATE_DIR="${OPENWORK_DESKTOP_STATE_DIR:-$HOME/.openwork-desktop}"
DISPLAY="${OPENWORK_DESKTOP_DISPLAY:-:99}"
XAUTHORITY="${OPENWORK_DESKTOP_XAUTHORITY:-$STATE_DIR/Xauthority}"
CHROMIUM_PROFILE="${OPENWORK_DESKTOP_CHROMIUM_PROFILE:-$STATE_DIR/chromium}"
CHROMIUM_DEBUG_PORT="${OPENWORK_DESKTOP_CHROMIUM_DEBUG_PORT:-9222}"
VNC_VIEW_PORT="${OPENWORK_DESKTOP_VNC_PORT:-5900}"
VNC_CONTROL_PORT="${OPENWORK_DESKTOP_VNC_CONTROL_PORT:-5901}"
RESOLUTION="1280x800x24"

log() { printf '%s\n' "$*" >&2; }
die() { log "desktop-session: $*"; exit 1; }

[[ "$DISPLAY" =~ ^:[0-9]{1,3}$ ]] || die "Use a virtual X display such as :99."
[ "$VNC_VIEW_PORT" != "$VNC_CONTROL_PORT" ] || die "The view and control VNC ports must differ."

mkdir -p "$STATE_DIR" "$CHROMIUM_PROFILE" /tmp/.X11-unix
chmod 700 "$STATE_DIR"

display_num="${DISPLAY#:}"
lock_file="/tmp/.X${display_num}-lock"
socket_file="/tmp/.X11-unix/X${display_num}"
if [ -e "$lock_file" ] || [ -e "$socket_file" ]; then
  if pgrep -f "Xvfb ${DISPLAY}" >/dev/null 2>&1; then
    die "Another Xvfb is already running on ${DISPLAY}; not touching it."
  fi
  rm -f "$lock_file" "$socket_file"
fi

rm -f "$XAUTHORITY"
touch "$XAUTHORITY"
chmod 600 "$XAUTHORITY"
cookie="$(openssl rand -hex 16)"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$cookie"
export DISPLAY XAUTHORITY

Xvfb "$DISPLAY" -screen 0 "$RESOLUTION" -nolisten tcp -auth "$XAUTHORITY" >"$STATE_DIR/xvfb.log" 2>&1 &
xvfb_pid=$!

children=("$xvfb_pid")
cleanup() {
  trap - TERM INT EXIT
  kill "${children[@]}" 2>/dev/null || true
  wait "${children[@]}" 2>/dev/null || true
}
trap 'cleanup; exit 0' TERM INT
trap cleanup EXIT

for _ in $(seq 1 100); do
  [ -S "$socket_file" ] && break
  kill -0 "$xvfb_pid" 2>/dev/null || die "Xvfb exited before the display was ready."
  sleep 0.1
done
[ -S "$socket_file" ] || die "Xvfb did not create ${DISPLAY}."

openbox --sm-disable >"$STATE_DIR/openbox.log" 2>&1 &
openbox_pid=$!
children+=("$openbox_pid")

# Setup names the browser on Ubuntu (Google Chrome). Elsewhere it is Chromium.
chromium_bin="${OPENWORK_DESKTOP_BROWSER:-}"
if [ -n "$chromium_bin" ]; then
  [ -x "$chromium_bin" ] || die "$chromium_bin is missing; run: sudo openwork-vps desktop setup"
else
  chromium_bin="$(command -v chromium || command -v chromium-browser || true)"
  if [ -z "$chromium_bin" ] && [ -x "$HOME/.local/bin/chromium" ]; then
    chromium_bin="$HOME/.local/bin/chromium"
  fi
  [ -n "$chromium_bin" ] || die "chromium is not installed."
fi
# Never pass --no-sandbox: Chromium keeps its native sandbox. The systemd unit
# runs as openwork and caps the whole desktop service at 2 GB.
"$chromium_bin" \
  --user-data-dir="$CHROMIUM_PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  --disable-dev-shm-usage \
  --password-store=basic \
  --window-size=1280,800 \
  --start-maximized \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$CHROMIUM_DEBUG_PORT" \
  about:blank >"$STATE_DIR/chromium.log" 2>&1 &
chromium_pid=$!
children+=("$chromium_pid")

# Watch-only connection port: x11vnc itself rejects input, independently of
# noVNC's viewOnly setting. The control port is only handed out by the server
# after Take over, and both ports listen on loopback only.
x11vnc -display "$DISPLAY" -auth "$XAUTHORITY" -localhost -listen 127.0.0.1 -no6 -noipv6 \
  -rfbport "$VNC_VIEW_PORT" -forever -shared -viewonly -nopw -quiet -noxdamage \
  >"$STATE_DIR/x11vnc-view.log" 2>&1 &
view_vnc_pid=$!
children+=("$view_vnc_pid")

x11vnc -display "$DISPLAY" -auth "$XAUTHORITY" -localhost -listen 127.0.0.1 -no6 -noipv6 \
  -rfbport "$VNC_CONTROL_PORT" -forever -shared -nopw -quiet -noxdamage \
  >"$STATE_DIR/x11vnc-control.log" 2>&1 &
control_vnc_pid=$!
children+=("$control_vnc_pid")

# If any child exits, clean up and exit non-zero so systemd restarts the
# desktop service without affecting openwork.service.
wait -n "${children[@]}" || true
exit 1
