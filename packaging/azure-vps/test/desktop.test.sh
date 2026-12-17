#!/usr/bin/env bash
# Tests for packaging/azure-vps/desktop.sh with a throwaway root and stub
# pacman/apt/systemctl/ss/desktop binaries. No real packages or services are
# touched. PATH holds only the stubs and a few linked tools, so the host's own
# package manager is never seen.
set -uo pipefail
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../desktop" && pwd)"
SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/desktop.sh"
ROOT="$(mktemp -d "/tmp/openwork-desktop-test.XXXXXX")"
STUB="$ROOT/stubs"
LOG="$ROOT/stub.log"
mkdir -p "$STUB" "$ROOT/etc/openwork" "$ROOT/pathbin"
trap 'rm -rf "$ROOT"' EXIT
PASS=0
FAIL=0
check() { if "$@" >/dev/null 2>&1; then PASS=$((PASS+1)); echo "ok   - $1"; else FAIL=$((FAIL+1)); echo "FAIL - $1"; fi; }
pass() { PASS=$((PASS+1)); echo "ok   - $1"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL - $1"; }

# Dummy desktop commands so the post-install command check succeeds.
for cmd in Xvfb openbox chromium xdotool import identify x11vnc xauth openssl; do
  cat >"$ROOT/pathbin/$cmd" <<'EOF'
#!/bin/sh
exit 0
EOF
  chmod +x "$ROOT/pathbin/$cmd"
done
ln -s "$(command -v python3)" "$ROOT/pathbin/python3" 2>/dev/null || true

cat >"$STUB/pacman" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "pacman $*" >> "$STUB_LOG"
if [ "$1" = "-T" ]; then
  if [ -n "${PACMAN_STUB_MISSING:-}" ]; then printf '%s\n' $PACMAN_STUB_MISSING; exit 1; fi
  exit 0
fi
if [ "$1" = "-S" ]; then
  if [ "${PACMAN_STUB_FAIL:-0}" = "1" ]; then echo "error: download failed" >&2; exit 1; fi
  exit 0
fi
exit 1
EOF
cat >"$STUB/systemctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "systemctl $*" >> "$STUB_LOG"
if [ "$1" = "is-active" ]; then exit 0; fi
exit 0
EOF
cat >"$STUB/ss" <<'EOF'
#!/usr/bin/env bash
printf 'LISTEN 0 128 127.0.0.1:5900 0.0.0.0:*\nLISTEN 0 128 127.0.0.1:5901 0.0.0.0:*\n'
EOF
cat >"$STUB/runuser" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$STUB/pacman" "$STUB/systemctl" "$STUB/ss" "$STUB/runuser"

export OPENWORK_VPS_ROOT="$ROOT"
export OPENWORK_VPS_ALLOW_NONROOT=1
export OPENWORK_DESKTOP_SOURCE_DIR="$SOURCE_DIR"
export OPENWORK_DESKTOP_STATE_DIR="$ROOT/home/openwork/.openwork-desktop"
export STUB_LOG="$LOG"
mkdir -p "$ROOT/sysbin"
for cmd in env bash sh cat chmod chown cp dirname grep id install mkdir mktemp mv node realpath rm sed seq tail tr; do
  ln -s "$(command -v "$cmd")" "$ROOT/sysbin/$cmd"
done
export PATH="$STUB:$ROOT/pathbin:$ROOT/sysbin"

printf 'OPENWORK_TOKEN=fixture\n' >"$ROOT/etc/openwork/openwork.env"
run_desktop() { bash "$SCRIPT" "$@"; }

echo "== list, prompt and cancel before installing"
: >"$LOG"
set +e
out="$(printf 'n\n' | PACMAN_STUB_MISSING='openbox chromium' run_desktop setup 2>&1)"
status=$?
set -e
[ "$status" -ne 0 ] && pass "cancel exits non-zero" || fail "cancel exits non-zero"
printf '%s' "$out" | grep -q 'Packages needed' && pass "lists needed packages" || fail "lists needed packages"
printf '%s' "$out" | grep -q 'openbox chromium' && pass "lists missing packages" || fail "lists missing packages"
printf '%s' "$out" | grep -q 'Install these packages with pacman now' && pass "asks before installing" || fail "asks before installing"
grep -q 'pacman -S' "$LOG" && fail "does not install after cancel" || pass "does not install after cancel"
[ ! -e "$ROOT/etc/openwork/desktop-auth.json" ] && pass "no auth file after cancel" || fail "no auth file after cancel"

echo "== failed package download stops and explains"
: >"$LOG"
set +e
out="$(printf 'y\n' | PACMAN_STUB_MISSING='openbox chromium' PACMAN_STUB_FAIL=1 OPENWORK_DESKTOP_PASSWORD='correct-horse-1' run_desktop setup 2>&1)"
status=$?
set -e
[ "$status" -ne 0 ] && pass "failed install exits non-zero" || fail "failed install exits non-zero"
printf '%s' "$out" | grep -q 'package download or install failed' && pass "explains failed download" || fail "explains failed download"
printf '%s' "$out" | grep -q 'pacman -Syu' && pass "tells person to run pacman -Syu themselves" || fail "tells person to run pacman -Syu themselves"
grep -q -- '-Syu' "$LOG" && fail "never runs pacman -Syu" || pass "never runs pacman -Syu"
[ ! -e "$ROOT/etc/openwork/desktop-auth.json" ] && pass "no auth file after failed download" || fail "no auth file after failed download"

echo "== successful setup installs only missing packages and stores a hash"
: >"$LOG"
set +e
out="$(printf 'y\n' | PACMAN_STUB_MISSING='openbox chromium' OPENWORK_DESKTOP_PASSWORD='correct-horse-1' run_desktop setup 2>&1)"
status=$?
set -e
[ "$status" -eq 0 ] && pass "setup succeeds" || { fail "setup succeeds"; echo "$out"; }
grep -q 'pacman -S --noconfirm --needed openbox chromium' "$LOG" && pass "installs missing packages only" || fail "installs missing packages only"
grep -q -- '-Syu' "$LOG" && fail "never runs pacman -Syu after success" || pass "never runs pacman -Syu after success"
[ -f "$ROOT/etc/openwork/desktop-auth.json" ] && pass "writes desktop auth file" || fail "writes desktop auth file"
grep -q 'correct-horse-1' "$ROOT/etc/openwork/desktop-auth.json" && fail "does not store plaintext password" || pass "does not store plaintext password"
printf '%s' "$out" | grep -q 'correct-horse-1' && fail "does not print password" || pass "does not print password"
node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!a.salt||!a.hash) process.exit(1)' "$ROOT/etc/openwork/desktop-auth.json" && pass "stores scrypt salt and hash" || fail "stores scrypt salt and hash"
grep -q '^OPENWORK_DESKTOP=1$' "$ROOT/etc/openwork/openwork.env" && pass "enables desktop in openwork.env" || fail "enables desktop in openwork.env"
grep -q '^OPENWORK_DESKTOP_VNC_PORT=5900$' "$ROOT/etc/openwork/desktop.env" && pass "writes desktop env" || fail "writes desktop env"
grep -q '^OPENWORK_DESKTOP_BROWSER=' "$ROOT/etc/openwork/desktop.env" && fail "pacman path leaves the browser lookup alone" || pass "pacman path leaves the browser lookup alone"
[ -f "$ROOT/etc/systemd/system/openwork-desktop.service" ] && pass "installs desktop unit" || fail "installs desktop unit"
[ -x "$ROOT/usr/local/lib/openwork-vps/desktop/session.sh" ] && pass "installs desktop session script" || fail "installs desktop session script"
grep -q 'MemoryMax=2G' "$ROOT/etc/systemd/system/openwork-desktop.service" && pass "unit caps memory at 2G" || fail "unit caps memory at 2G"
grep -v '^[[:space:]]*#' "$SOURCE_DIR/session.sh" | grep -q -- '--no-sandbox' && fail "session avoids --no-sandbox" || pass "session avoids --no-sandbox"
grep -q 'enable --now openwork-desktop.service' "$LOG" && pass "enables and starts service" || fail "enables and starts service"
grep -q 'try-restart openwork.service' "$LOG" && pass "restarts server to load bridge" || fail "restarts server to load bridge"

echo "== setup rerun keeps existing password and skips prompt when installed"
before="$(cat "$ROOT/etc/openwork/desktop-auth.json")"
: >"$LOG"
set +e
out="$(run_desktop setup 2>&1 </dev/null)"
status=$?
set -e
[ "$status" -eq 0 ] && pass "rerun succeeds" || { fail "rerun succeeds"; echo "$out"; }
after="$(cat "$ROOT/etc/openwork/desktop-auth.json")"
[ "$before" = "$after" ] && pass "keeps existing password hash" || fail "keeps existing password hash"
printf '%s' "$out" | grep -q 'All required packages are already installed' && pass "reports installed packages" || fail "reports installed packages"
grep -q 'pacman -S ' "$LOG" && fail "does not reinstall packages" || pass "does not reinstall packages"

echo "== start stop status"
: >"$LOG"
run_desktop start >/dev/null && grep -q 'systemctl start openwork-desktop.service' "$LOG" && pass "start calls systemctl start" || fail "start calls systemctl start"
: >"$LOG"
run_desktop stop >/dev/null && grep -q 'systemctl stop openwork-desktop.service' "$LOG" && pass "stop calls systemctl stop" || fail "stop calls systemctl stop"
out="$(run_desktop status 2>&1)"
printf '%s' "$out" | grep -q 'service: active' && pass "status reports active service" || fail "status reports active service"
printf '%s' "$out" | grep -q 'listener: 127.0.0.1:5900' && pass "status reports loopback listener" || fail "status reports loopback listener"
printf '%s' "$out" | grep -q 'password: configured' && pass "status reports password configured" || fail "status reports password configured"
printf '%s' "$out" | grep -q 'correct-horse-1' && fail "status does not leak password" || pass "status does not leak password"

echo "== status warns on non-loopback listener"
cat >"$STUB/ss" <<'EOF'
#!/usr/bin/env bash
printf 'LISTEN 0 128 0.0.0.0:5900 0.0.0.0:*\n'
EOF
chmod +x "$STUB/ss"
out="$(run_desktop status 2>&1)"
printf '%s' "$out" | grep -q 'WARNING: VNC port is not loopback only' && pass "status warns on non-loopback port" || fail "status warns on non-loopback port"
cat >"$STUB/ss" <<'EOF'
#!/usr/bin/env bash
printf 'LISTEN 0 128 127.0.0.1:5900 0.0.0.0:*\nLISTEN 0 128 127.0.0.1:5901 0.0.0.0:*\n'
EOF
chmod +x "$STUB/ss"

echo "== remove"
: >"$LOG"
run_desktop remove >/dev/null
[ ! -e "$ROOT/etc/systemd/system/openwork-desktop.service" ] && pass "removes unit" || fail "removes unit"
[ ! -e "$ROOT/etc/openwork/desktop-auth.json" ] && pass "removes auth file" || fail "removes auth file"
! grep -q '^OPENWORK_DESKTOP=1$' "$ROOT/etc/openwork/openwork.env" && pass "removes desktop env switch" || fail "removes desktop env switch"
[ ! -e "$ROOT/home/openwork/.openwork-desktop" ] && pass "removes profile/state" || fail "removes profile/state"
grep -q 'disable --now openwork-desktop.service' "$LOG" && pass "disables and stops service" || fail "disables and stops service"

echo "== apt (Ubuntu)"
APT_STUB="$ROOT/aptstubs"
APT_BIN="$ROOT/aptbin"
DB="$ROOT/dpkg-installed"
mkdir -p "$APT_STUB" "$APT_BIN"
cp "$STUB/systemctl" "$STUB/ss" "$STUB/runuser" "$APT_STUB/"
cat >"$APT_STUB/dpkg-query" <<'EOF'
#!/usr/bin/env bash
package="${!#}"
[ "${DPKG_STUB_BROKEN:-0}" = "1" ] && exit 2
grep -qx "$package" "$DPKG_DB" || exit 1
printf 'installed'
EOF
cat >"$APT_STUB/dpkg" <<'EOF'
#!/bin/sh
echo amd64
EOF
cat >"$APT_STUB/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "curl $*" >> "$STUB_LOG"
[ "${CURL_STUB_FAIL:-0}" = "1" ] && exit 22
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then echo "fixture key" >"$2"; fi
  shift
done
EOF
cat >"$APT_STUB/apt-get" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "apt-get $*" >> "$STUB_LOG"
[ "$1" = "install" ] || exit 0
[ "${APT_STUB_FAIL:-0}" = "1" ] && exit 100
for arg in "$@"; do
  case "$arg" in
    install|-*) continue ;;
    google-chrome-stable) printf '#!/bin/sh\n' >"$APT_BIN/google-chrome-stable"; chmod +x "$APT_BIN/google-chrome-stable" ;;
  esac
  echo "$arg" >>"$DPKG_DB"
done
EOF
chmod +x "$APT_STUB"/*
rm "$ROOT/pathbin/chromium"
cp "$ROOT/pathbin/xauth" "$ROOT/pathbin/xwininfo"
# The snap launcher Ubuntu may have; setup must not pick it.
cp "$ROOT/pathbin/xauth" "$ROOT/pathbin/chromium-browser"

export DPKG_DB="$DB" APT_BIN
export PATH="$APT_STUB:$APT_BIN:$ROOT/pathbin:$ROOT/sysbin"
printf 'OPENWORK_TOKEN=fixture\n' >"$ROOT/etc/openwork/openwork.env"
printf '%s\n' xvfb python3 openssl xauth >"$DB"
SOURCES="$ROOT/etc/apt/sources.list.d/google-chrome.sources"
EXPECTED='openbox google-chrome-stable xdotool imagemagick x11vnc x11-utils'

: >"$LOG"
out="$(printf 'n\n' | run_desktop setup 2>&1)" && fail "apt: cancel exits non-zero" || pass "apt: cancel exits non-zero"
printf '%s' "$out" | grep -q "Missing packages: $EXPECTED\$" && pass "apt: lists only missing packages" || { fail "apt: lists only missing packages"; echo "$out"; }
printf '%s' "$out" | grep -q 'Install these packages with apt now' && pass "apt: asks before installing" || fail "apt: asks before installing"
printf '%s' "$out" | grep -q "Google's apt repository" && pass "apt: says it will add Google's repository" || fail "apt: says it will add Google's repository"
grep -qE 'apt-get|curl' "$LOG" && fail "apt: touches nothing after cancel" || pass "apt: touches nothing after cancel"
[ ! -e "$SOURCES" ] && pass "apt: adds no repository after cancel" || fail "apt: adds no repository after cancel"

: >"$LOG"
out="$(printf 'y\n' | DPKG_STUB_BROKEN=1 run_desktop setup 2>&1)" && fail "apt: stops when packages cannot be checked" || pass "apt: stops when packages cannot be checked"
grep -q 'apt-get' "$LOG" && fail "apt: installs nothing when the check fails" || pass "apt: installs nothing when the check fails"

: >"$LOG"
out="$(printf 'y\n' | CURL_STUB_FAIL=1 run_desktop setup 2>&1)" && fail "apt: stops when the signing key download fails" || pass "apt: stops when the signing key download fails"
[ ! -e "$SOURCES" ] && pass "apt: adds no repository without its key" || fail "apt: adds no repository without its key"
grep -q 'apt-get' "$LOG" && fail "apt: installs nothing without the key" || pass "apt: installs nothing without the key"

: >"$LOG"
out="$(printf 'y\n' | APT_STUB_FAIL=1 OPENWORK_DESKTOP_PASSWORD='correct-horse-1' run_desktop setup 2>&1)" && fail "apt: failed install exits non-zero" || pass "apt: failed install exits non-zero"
printf '%s' "$out" | grep -q 'package download or install failed' && pass "apt: explains failed install" || fail "apt: explains failed install"
[ ! -e "$ROOT/etc/openwork/desktop-auth.json" ] && pass "apt: no auth file after failed install" || fail "apt: no auth file after failed install"

rm -f "$SOURCES"
: >"$LOG"
out="$(printf 'y\n' | OPENWORK_DESKTOP_PASSWORD='correct-horse-1' run_desktop setup 2>&1)" && pass "apt: setup succeeds" || { fail "apt: setup succeeds"; echo "$out"; }
grep -qx "apt-get install -y --no-install-recommends --no-remove $EXPECTED" "$LOG" && pass "apt: installs missing packages only, without recommends" || fail "apt: installs missing packages only, without recommends"
grep -q '^apt.*upgrade' "$LOG" && fail "apt: never upgrades" || pass "apt: never upgrades"
grep -q '^URIs: https://dl.google.com/linux/chrome-stable/deb/$' "$SOURCES" && grep -q "^Signed-By: $ROOT/usr/share/keyrings/google-chrome.asc\$" "$SOURCES" && pass "apt: adds Google's signed repository" || fail "apt: adds Google's signed repository"
grep -m1 '^apt-get' "$LOG" | grep -qx 'apt-get update' && pass "apt: updates package lists before installing" || fail "apt: updates package lists before installing"
grep -qx "OPENWORK_DESKTOP_BROWSER=$APT_BIN/google-chrome-stable" "$ROOT/etc/openwork/desktop.env" && pass "apt: session uses Google Chrome, not the snap" || fail "apt: session uses Google Chrome, not the snap"
[ -f "$ROOT/etc/systemd/system/openwork-desktop.service" ] && pass "apt: installs desktop unit" || fail "apt: installs desktop unit"

: >"$LOG"
out="$(run_desktop setup 2>&1 </dev/null)" && pass "apt: rerun succeeds" || { fail "apt: rerun succeeds"; echo "$out"; }
grep -qE 'apt-get|curl' "$LOG" && fail "apt: rerun installs nothing" || pass "apt: rerun installs nothing"
[ "$(grep -c '^OPENWORK_DESKTOP_BROWSER=' "$ROOT/etc/openwork/desktop.env")" = 1 ] && pass "apt: rerun keeps one browser entry" || fail "apt: rerun keeps one browser entry"

echo
echo "passed: $PASS failed: $FAIL"
[ "$FAIL" -eq 0 ]
