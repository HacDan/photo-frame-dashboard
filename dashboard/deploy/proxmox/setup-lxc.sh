#!/usr/bin/env bash
# Prepare a Debian or Ubuntu LXC to run the Home HQ dashboard.
# Run this as root inside the container. The deploy script runs it once.
# It installs Node 22, creates the service user, and installs the systemd unit.
set -euo pipefail

NODE_VERSION=22.24.0
NODE_BASE=/usr/local/lib/nodejs
SERVICE_USER=homehq
APP_ROOT=/opt/home-dashboard

fail() {
  echo "Error: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run this script as root in the container."

case "$(uname -m)" in
  x86_64)
    NODE_ARCH=x64
    NODE_SHA=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
    ;;
  aarch64)
    NODE_ARCH=arm64
    NODE_SHA=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
    ;;
  *)
    fail "Unsupported CPU: $(uname -m). Install Node 22 by hand."
    ;;
esac

NODE_TARBALL="node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
NODE_DIR="$NODE_BASE/node-v$NODE_VERSION-linux-$NODE_ARCH"

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl xz-utils imagemagick

if [ ! -x "$NODE_DIR/bin/node" ]; then
  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  echo "Downloading Node $NODE_VERSION ..."
  curl -fsSLo "$WORK/$NODE_TARBALL" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_TARBALL"
  echo "$NODE_SHA  $WORK/$NODE_TARBALL" | sha256sum -c -
  install -d "$NODE_BASE"
  tar -xJf "$WORK/$NODE_TARBALL" -C "$NODE_BASE"
fi
ln -sfn "$NODE_DIR/bin/node" /usr/local/bin/node

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$APP_ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
fi
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 755 "$APP_ROOT" "$APP_ROOT/releases"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 700 "$APP_ROOT/state"

cat > /etc/systemd/system/home-dashboard.service <<'UNIT'
[Unit]
Description=Home HQ dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=homehq
Group=homehq
WorkingDirectory=/opt/home-dashboard/current
ExecStart=/usr/local/bin/node server/index.mjs
Environment=NODE_ENV=production
Restart=always
RestartSec=3
TimeoutStopSec=10
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ReadWritePaths=/opt/home-dashboard/state
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable home-dashboard.service >/dev/null
echo "Container is ready with Node $(/usr/local/bin/node --version)."
