#!/usr/bin/env bash
# Build the live dashboard URL for the photo frame and, with --set, save it in the kiosk.
#
# Usage:
#   dashboard/scripts/frame-url.sh          show the frame address with the key hidden
#   dashboard/scripts/frame-url.sh --set    save the URL in the kiosk and open it (frame on USB)
#   dashboard/scripts/frame-url.sh --url    print the full URL, including the key
#
# The address comes from HOMEHQ_PUBLIC_HOST (the Docker host), HOMEHQ_IP, or en0.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT/dashboard"

PORT=$(sed -n 's/^HOMEHQ_PORT=//p' .env | tail -1)
PORT=${PORT:-8787}
KEY=$(sed -n 's/^HOMEHQ_KEY=//p' .env | tail -1)
ENV_IP=$(sed -n 's/^HOMEHQ_PUBLIC_HOST=//p' .env | tail -1)
IP=${HOMEHQ_IP:-${ENV_IP:-$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)}}

if [ -z "$KEY" ]; then
  echo "Set HOMEHQ_KEY in dashboard/.env first." >&2
  exit 1
fi
if [ -z "$IP" ]; then
  echo "Set HOMEHQ_PUBLIC_HOST in dashboard/.env to the Docker host's LAN address, or set HOMEHQ_IP." >&2
  exit 1
fi

URL="http://$IP:$PORT/?key=$KEY"

case "${1:-}" in
  --set)
    "$ROOT/scripts/set-kiosk-url.sh" "$URL" | sed -E 's/([?&]key=)[^&[:space:]]*/\1***/g'
    ;;
  --url)
    printf '%s\n' "$URL"
    ;;
  *)
    printf 'Frame URL: http://%s:%s/?key=***\n' "$IP" "$PORT"
    echo 'Use --set with the Display on USB, or --url to print the full URL.'
    ;;
esac
