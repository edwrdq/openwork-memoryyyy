#!/usr/bin/env bash
# Sets up this fork of OpenWork on an always-on Linux machine: a homelab
# running Ubuntu, Debian or an Arch-based distro (Arch, CachyOS, EndeavourOS),
# or a small Ubuntu VM such as the free Azure for Students B-series sizes.
# Safe to run again: it keeps tokens, memory, workspace files and scheduled
# tasks, and upgrades everything else.
#
#   curl -fsSL https://raw.githubusercontent.com/edwrdq/openwork-memoryyyy/dev/packaging/azure-vps/install.sh | sudo bash
#
# Optional environment:
#   OPENWORK_TZ=America/New_York   clock the schedules use (default: keep current)
#   TS_AUTHKEY=tskey-...           sign Tailscale in without opening a link
#   OPENWORK_FORK_REPO / OPENWORK_FORK_REF   where to fetch the package and scripts
set -euo pipefail
# The Node.js this script installs lives in /usr/local/bin; put it ahead of
# any other node (a distro package, nvm, an /opt install) for every step.
export PATH="/usr/local/bin:$PATH"

FORK_REPO="${OPENWORK_FORK_REPO:-edwrdq/openwork-memoryyyy}"
FORK_REF="${OPENWORK_FORK_REF:-dev}"
NODE_VERSION=24.24.0
RAW="https://raw.githubusercontent.com/$FORK_REPO/$FORK_REF/packaging/azure-vps"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"

log() { printf '\n==> %s\n' "$*"; }
die() { echo "install.sh: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo bash install.sh)"
if command -v apt-get >/dev/null; then PKG=apt
elif command -v pacman >/dev/null; then PKG=pacman
else die "this script supports Ubuntu, Debian and Arch-based systems"; fi
command -v systemctl >/dev/null || die "this script needs systemd"

fetch() { # fetch <relative path> <destination>
  if [ -n "$SRC" ] && [ -f "$SRC/$1" ]; then cp "$SRC/$1" "$2"; else curl -fsSL "$RAW/$1" -o "$2"; fi
}

log "System packages"
if [ "$PKG" = apt ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git jq openssl tar xz-utils unzip >/dev/null
else
  # Install only what is missing. `pacman -S --needed` would still upgrade
  # installed packages that are behind the sync database, which is a partial
  # upgrade on Arch; installed packages are left to the system's own updates.
  read -ra missing <<<"$(pacman -T ca-certificates curl git jq openssl tar xz unzip tailscale | tr '\n' ' ' || true)"
  if [ "${#missing[@]}" -gt 0 ]; then
    pacman -S --noconfirm "${missing[@]}" \
      || die "pacman could not install ${missing[*]}; run 'sudo pacman -Syu' first, then re-run this script"
  fi
fi

if [ -n "${OPENWORK_TZ:-}" ]; then timedatectl set-timezone "$OPENWORK_TZ"; fi

log "Swap (small machines need it for the agent engine)"
mem_kib="$(awk '/MemTotal/ {print $2}' /proc/meminfo)"
if [ "$mem_kib" -lt 3000000 ] && [ -z "$(swapon --show --noheadings)" ]; then
  if [ "$(findmnt -no FSTYPE /)" = btrfs ]; then
    btrfs filesystem mkswapfile --size 2g /swapfile >/dev/null
  else
    fallocate -l 2G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
  echo 'vm.swappiness=20' >/etc/sysctl.d/90-openwork-swap.conf
  sysctl -q -p /etc/sysctl.d/90-openwork-swap.conf
fi
swapon --show

log "Node.js $NODE_VERSION"
case "$(uname -m)" in
  x86_64) node_arch=x64 ;;
  aarch64) node_arch=arm64 ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac
node_dir="/opt/node-v$NODE_VERSION-linux-$node_arch"
if [ ! -x "$node_dir/bin/node" ]; then
  tmp="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$node_arch.tar.xz" -o "$tmp/node.tar.xz"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  expected="$(awk -v file="node-v$NODE_VERSION-linux-$node_arch.tar.xz" '$2 == file { print $1 }' "$tmp/SHASUMS256.txt")"
  actual="$(sha256sum "$tmp/node.tar.xz" | cut -d' ' -f1)"
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || die "Node.js download failed its checksum check"
  tar -xJf "$tmp/node.tar.xz" -C /opt
  rm -rf "$tmp"
fi
for bin in node npm npx; do ln -sf "$node_dir/bin/$bin" "/usr/local/bin/$bin"; done
node --version

log "openwork user and folders"
id openwork >/dev/null 2>&1 || useradd --create-home --shell /bin/bash openwork
install -d -o openwork -g openwork -m 0750 /home/openwork/workspace
install -d -o root -g openwork -m 0750 /etc/openwork /etc/openwork/tasks

if [ ! -f /etc/openwork/openwork.env ]; then
  umask 027
  cat >/etc/openwork/openwork.env <<EOF
# Read by openwork.service and openwork-task@.service.
OPENWORK_TOKEN=$(openssl rand -hex 32)
OPENWORK_HOST_TOKEN=$(openssl rand -hex 32)
OPENWORK_PORT=8787
OPENWORK_WORKSPACE=/home/openwork/workspace
OPENWORK_TASKS_DIR=/etc/openwork/tasks
# Upstream's update hint points at the npm release, which has no memory feature.
# Update with: sudo openwork-vps update
OPENWORK_NO_UPDATE_CHECK=1
# Model for scheduled tasks when the workspace has no default model, e.g.
# OPENWORK_TASK_MODEL=anthropic/claude-haiku-5-5
EOF
  umask 022
fi
chown root:openwork /etc/openwork/openwork.env
chmod 0640 /etc/openwork/openwork.env

log "OpenWork scripts and services"
install -d /usr/local/lib/openwork-vps
fetch run-task.mjs /usr/local/lib/openwork-vps/run-task.mjs
fetch openwork-vps /usr/local/bin/openwork-vps
chmod 0755 /usr/local/bin/openwork-vps
fetch memory-sync.sh /usr/local/lib/openwork-vps/memory-sync.sh
chmod 0755 /usr/local/lib/openwork-vps/memory-sync.sh
install -d /usr/local/lib/openwork-vps/desktop
fetch desktop/session.sh /usr/local/lib/openwork-vps/desktop/session.sh
chmod 0755 /usr/local/lib/openwork-vps/desktop/session.sh
fetch desktop/openwork-desktop.service /usr/local/lib/openwork-vps/desktop/openwork-desktop.service
chmod 0644 /usr/local/lib/openwork-vps/desktop/openwork-desktop.service
fetch desktop.sh /usr/local/lib/openwork-vps/desktop.sh
chmod 0755 /usr/local/lib/openwork-vps/desktop.sh
fetch systemd/openwork.service /etc/systemd/system/openwork.service
fetch systemd/openwork-task@.service /etc/systemd/system/openwork-task@.service
systemctl daemon-reload

log "openwork-server (this fork's build, with memory)"
OPENWORK_FORK_REPO="$FORK_REPO" openwork-vps update

set_env() { # set_env <NAME> <value>: add or replace one line in openwork.env
  if grep -q "^$1=" /etc/openwork/openwork.env; then
    sed -i "s|^$1=.*|$1=$2|" /etc/openwork/openwork.env
  else
    echo "$1=$2" >>/etc/openwork/openwork.env
  fi
}

log "Port 8787"
listener="$(ss -Hltnp 'sport = :8787' 2>/dev/null || true)"
if [ -n "$listener" ] && ! systemctl is-active --quiet openwork.service; then
  die "something else already listens on port 8787: $listener"
fi

log "Tailscale (private HTTPS for your phone; no public ports)"
if ! command -v tailscale >/dev/null; then curl -fsSL https://tailscale.com/install.sh | sh; fi
systemctl enable --now tailscaled >/dev/null
if ! tailscale status >/dev/null 2>&1; then
  # A new node is named "openwork"; a machine already on your tailnet keeps its name.
  if [ -n "${TS_AUTHKEY:-}" ]; then
    tailscale up --ssh --hostname openwork --authkey "$TS_AUTHKEY"
  else
    echo "Open the link below and sign in to Tailscale (use the same account as your phone):"
    tailscale up --ssh --hostname openwork
  fi
fi
ts_name="$(tailscale status --json | jq -r '.Self.DNSName' | sed 's/\.$//')"
[ -n "$ts_name" ] && [ "$ts_name" != null ] || die "could not read this machine's Tailscale name"

# A homelab may already publish something on 443 with tailscale serve: never
# replace it. OPENWORK_HTTPS_PORT picks another port (e.g. 8443).
https_port="${OPENWORK_HTTPS_PORT:-443}"
serve_json="$(tailscale serve status --json 2>/dev/null || echo '{}')"
existing="$(jq -r --arg key "$ts_name:$https_port" '.Web[$key].Handlers["/"].Proxy // empty' <<<"$serve_json")"
taken="$(jq -r --arg port "$https_port" '.TCP[$port] // empty | tostring' <<<"$serve_json")"
if [ -n "$taken" ] && [ "$existing" != "http://127.0.0.1:8787" ]; then
  die "tailscale serve already uses HTTPS port $https_port on this machine; re-run with OPENWORK_HTTPS_PORT=8443"
fi
tailscale serve --bg --https="$https_port" http://127.0.0.1:8787 >/dev/null
public_url="https://$ts_name"
[ "$https_port" = 443 ] || public_url="$public_url:$https_port"
set_env OPENWORK_ALLOWED_HOSTS "$ts_name"
set_env OPENWORK_PUBLIC_URL "$public_url"

log "Starting OpenWork"
systemctl enable openwork.service >/dev/null
systemctl restart openwork.service
for _ in $(seq 1 90); do
  curl -fsS --max-time 3 http://127.0.0.1:8787/health >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS --max-time 3 http://127.0.0.1:8787/health >/dev/null || die "the server did not start; see: journalctl -u openwork -n 100"

cat <<EOF

OpenWork is running.

  Open on your phone (with the Tailscale app on):  $public_url
  Sign-in token (paste once):                      sudo openwork-vps token
  Memory files:                                    /home/openwork/.openwork/memory/
  Schedule a task:                                 sudo openwork-vps task add check-email "Mon..Fri 08:00"
  Everything else:                                 sudo openwork-vps help
EOF
