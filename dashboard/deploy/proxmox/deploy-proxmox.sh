#!/usr/bin/env bash
# Build the dashboard and deploy it to a Proxmox LXC over SSH.
#
# From dashboard/:
#   LXC_SSH=root@192.168.1.238 npm run deploy:proxmox
#   LXC_SSH=root@192.168.1.238 npm run deploy:proxmox -- --rollback
#
# The script reads dashboard/.env. Set HOMEHQ_PUBLIC_HOST to the address the
# frame uses, or pass LXC_HOST. The server listens on that address by default;
# pass LXC_BIND to choose another one, or 0.0.0.0 for every interface.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

MODE=deploy
if [ "${1:-}" = "--rollback" ]; then
  MODE=rollback
fi

fail() {
  echo "Error: $*" >&2
  exit 1
}

read_env() {
  local value
  value=$(sed -n "s/^$1=//p" .env | tail -1)
  value=${value%$'\r'}
  value=$(printf '%s' "$value" | sed -E 's/[[:space:]]+$//')
  if [[ ${value:0:1} == '"' && ${value: -1} == '"' ]]; then value=${value:1:${#value}-2}; fi
  if [[ ${value:0:1} == "'" && ${value: -1} == "'" ]]; then value=${value:1:${#value}-2}; fi
  printf '%s' "$value"
}

[ -f .env ] || fail "No dashboard/.env. Copy .env.example and set the values."
LXC_SSH=${LXC_SSH:-}
LXC_HOST=${LXC_HOST:-$(read_env HOMEHQ_PUBLIC_HOST)}
LXC_BIND=${LXC_BIND:-$LXC_HOST}
PORT=$(read_env HOMEHQ_PORT)
PORT=${PORT:-8787}

[ -n "$LXC_SSH" ] || fail "Set LXC_SSH, for example LXC_SSH=root@192.168.1.238."
[ -n "$LXC_HOST" ] || fail "Set HOMEHQ_PUBLIC_HOST in dashboard/.env to the frame address, or pass LXC_HOST."
[[ "$PORT" =~ ^[0-9]+$ ]] || fail "HOMEHQ_PORT must be a number."

echo "Checking $LXC_SSH ..."
ssh -o ConnectTimeout=8 "$LXC_SSH" 'test -d /run/systemd/system && command -v systemctl >/dev/null' \
  || fail "Cannot reach systemd on $LXC_SSH. Check SSH."

# Photo resizing needs ImageMagick. Install it once on older containers; the setup script
# already includes it for a new container.
echo "Checking ImageMagick ..."
ssh -o ConnectTimeout=8 "$LXC_SSH" \
  'command -v convert >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y imagemagick' \
  || fail "Cannot install ImageMagick on $LXC_SSH."

STAGE=
TAR=
UPLOADED=0
REMOTE_SCRIPT=deploy/proxmox/remote.sh
cleanup() {
  if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
  if [ -n "$TAR" ]; then rm -f "$TAR"; fi
  # Do not leave a release archive with secrets in the container's /tmp when
  # the transfer or the remote run stops early.
  if [ "$UPLOADED" = 1 ] && [ -n "${STAMP:-}" ]; then
    ssh -o BatchMode=yes -o ConnectTimeout=5 "$LXC_SSH" \
      "rm -f '/tmp/homehq-$STAMP.tgz' /tmp/homehq-setup.sh" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

[ -f "$REMOTE_SCRIPT" ] || fail "Missing $REMOTE_SCRIPT."

if [ "$MODE" = rollback ]; then
  echo "Rolling back ..."
  ssh "$LXC_SSH" "bash -s -- rollback" < "$REMOTE_SCRIPT"
  echo
  echo "Rollback complete."
  echo "Frame URL: http://$LXC_HOST:$PORT/?key=***"
  exit 0
fi

KEY=$(read_env HOMEHQ_KEY)
TOKEN=$(read_env HA_TOKEN)
[ -n "$KEY" ] || fail "Set HOMEHQ_KEY in dashboard/.env."
[ -n "$TOKEN" ] || fail "Set HA_TOKEN in dashboard/.env."
[ ${#KEY} -ge 24 ] || echo "Warning: HOMEHQ_KEY is shorter than 24 characters."
[ -f .data/family.json ] || fail "No .data/family.json. Copy .data/family.example.json and edit it."

echo "Building ..."
npm run build >/dev/null
[ -f dist/index.html ] || fail "The build did not write dist/index.html."

STAMP=$(date +%Y%m%d-%H%M%S)
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/homehq-stage.XXXXXX")
TAR="${TMPDIR:-/tmp}/homehq-release-$STAMP.tgz"
SETUP=deploy/proxmox/setup-lxc.sh
TAR_ITEMS=(dist server .data .env)

mkdir -p "$STAGE/.data"
cp -R dist "$STAGE/dist"
cp -R server "$STAGE/server"
cp .data/family.json "$STAGE/.data/family.json"
awk '!/^(HOMEHQ_HOST|HOMEHQ_BIND|HOMEHQ_PUBLIC_HOST)=/' .env > "$STAGE/.env"
{
  printf 'HOMEHQ_HOST=%s\n' "$LXC_BIND"
  printf 'HOMEHQ_PUBLIC_HOST=%s\n' "$LXC_HOST"
  # Keep the frame history across releases.
  printf 'HOMEHQ_STATE_DIR=/opt/home-dashboard/state\n'
} >> "$STAGE/.env"
chmod 600 "$STAGE/.env"

# A native run reads the Immich key from this file. Copy it with the release so
# IMMICH_API_KEY_FILE in .env still works in the container.
if [ -f secrets/immich_api_key ] && [ -s secrets/immich_api_key ]; then
  mkdir -p "$STAGE/secrets"
  cp secrets/immich_api_key "$STAGE/secrets/immich_api_key"
  chmod 700 "$STAGE/secrets"
  chmod 600 "$STAGE/secrets/immich_api_key"
  TAR_ITEMS+=(secrets)
fi

xattr -cr "$STAGE" 2>/dev/null || true
umask 077
COPYFILE_DISABLE=1 tar -czf "$TAR" --exclude .DS_Store -C "$STAGE" "${TAR_ITEMS[@]}"
chmod 600 "$TAR"

echo "Copying the release to $LXC_SSH ..."
scp -q "$TAR" "$LXC_SSH:/tmp/homehq-$STAMP.tgz"
scp -q "$SETUP" "$LXC_SSH:/tmp/homehq-setup.sh"
UPLOADED=1

echo "Deploying release $STAMP ..."
ssh "$LXC_SSH" "bash -s -- deploy '$STAMP'" < "$REMOTE_SCRIPT"

echo
echo "Deployed release $STAMP to $LXC_SSH."
echo "Frame URL: http://$LXC_HOST:$PORT/?key=***"
if [ "$(read_env HOMEHQ_PUBLIC_HOST)" != "$LXC_HOST" ]; then
  echo "Set HOMEHQ_PUBLIC_HOST=$LXC_HOST in dashboard/.env so scripts/frame-url.sh uses this address."
fi
echo "Reload the frame. Run scripts/frame-url.sh --set if the address changed."
