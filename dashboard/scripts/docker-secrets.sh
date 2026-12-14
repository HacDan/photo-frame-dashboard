#!/usr/bin/env bash
# Copy the Home Assistant token and the dashboard access key from dashboard/.env
# into Docker secret files. Neither value is printed. Run again after you change them.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

read_env() {
  local value
  value=$(sed -n "s/^$1=//p" .env | tail -1)
  value=${value%$'\r'}
  value=$(printf '%s' "$value" | sed -E 's/[[:space:]]+$//')
  if [[ ${value:0:1} == '"' && ${value: -1} == '"' ]]; then value=${value:1:${#value}-2}; fi
  if [[ ${value:0:1} == "'" && ${value: -1} == "'" ]]; then value=${value:1:${#value}-2}; fi
  printf '%s' "$value"
}

TOKEN=$(read_env HA_TOKEN)
KEY=$(read_env HOMEHQ_KEY)
IMMICH=$(read_env IMMICH_API_KEY)
PIHOLE=$(read_env PIHOLE_PASSWORD)
if [ -z "$TOKEN" ]; then
  echo "Set HA_TOKEN in dashboard/.env first." >&2
  exit 1
fi
if [ -z "$KEY" ]; then
  echo "Set HOMEHQ_KEY in dashboard/.env first." >&2
  exit 1
fi

umask 077
mkdir -p secrets
chmod 700 secrets
# The files are read-only after the last run. Make them writable for this user.
chmod 600 secrets/ha_token secrets/homehq_key secrets/immich_api_key secrets/pihole_password 2>/dev/null || true
printf '%s\n' "$TOKEN" > secrets/ha_token
printf '%s\n' "$KEY" > secrets/homehq_key
# Compose needs the Immich secret file even when family photos are off.
if [ -n "$IMMICH" ]; then
  printf '%s\n' "$IMMICH" > secrets/immich_api_key
elif [ ! -f secrets/immich_api_key ]; then
  : > secrets/immich_api_key
fi
# Compose needs the Pi-hole secret file even when Pi-hole is off.
if [ -n "$PIHOLE" ]; then
  printf '%s\n' "$PIHOLE" > secrets/pihole_password
elif [ ! -f secrets/pihole_password ]; then
  : > secrets/pihole_password
fi
# The container runs as a non-root user. The 700 directory still protects these files.
chmod 444 secrets/ha_token secrets/homehq_key secrets/immich_api_key secrets/pihole_password
echo "Wrote secrets/ha_token, secrets/homehq_key, secrets/immich_api_key and secrets/pihole_password. Docker mounts them read-only; do not commit them."
