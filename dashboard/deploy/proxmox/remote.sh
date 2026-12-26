#!/usr/bin/env bash
# Run inside the LXC as root. deploy-proxmox.sh sends this file over SSH.
#
#   bash remote.sh deploy <stamp>
#   bash remote.sh rollback
#
# A release is a directory under /opt/home-dashboard/releases. The current
# symlink points at the active one. A release that fails its health check goes
# to /opt/home-dashboard/failed, and the previous release starts again.
set -euo pipefail

MODE=$1
STAMP=${2:-}
APP=/opt/home-dashboard
RELEASES=$APP/releases
FAILED=$APP/failed
SERVICE=home-dashboard
TAR="/tmp/homehq-${STAMP}.tgz"
SETUP=/tmp/homehq-setup.sh

die() {
  echo "Error: $*" >&2
  exit 1
}

cleanup() {
  rm -f "$TAR" "$SETUP"
}
trap cleanup EXIT

unquote() {
  local value=$1
  if [[ ${value:0:1} == '"' && ${value: -1} == '"' ]]; then value=${value:1:${#value}-2}; fi
  if [[ ${value:0:1} == "'" && ${value: -1} == "'" ]]; then value=${value:1:${#value}-2}; fi
  printf '%s' "$value"
}

health() {
  local env_file host port key
  env_file="$APP/current/.env"
  host=$(unquote "$(sed -n 's/^HOMEHQ_HOST=//p' "$env_file" | tail -1)")
  port=$(unquote "$(sed -n 's/^HOMEHQ_PORT=//p' "$env_file" | tail -1)")
  key=$(unquote "$(sed -n 's/^HOMEHQ_KEY=//p' "$env_file" | tail -1)")
  host=${host:-127.0.0.1}
  port=${port:-8787}
  if [ "$host" = 0.0.0.0 ]; then host=127.0.0.1; fi
  curl -fsS --max-time 2 "http://$host:$port/api/health?key=$key" >/dev/null 2>&1
}

wait_health() {
  for _ in $(seq 1 20); do
    if health; then return 0; fi
    sleep 0.5
  done
  return 1
}

current_release() {
  readlink "$APP/current" 2>/dev/null | sed 's|^releases/||' || true
}

# The service runs with ProtectSystem=strict, so it can only write where the unit names
# a path. Older units have no such path; add it before the restart.
ensure_state() {
  mkdir -p "$APP/state"
  chown homehq:homehq "$APP/state"
  chmod 700 "$APP/state"
  local unit=/etc/systemd/system/$SERVICE.service
  [ -f "$unit" ] || return 0
  grep -q "^ReadWritePaths=$APP/state" "$unit" && return 0
  if grep -q '^ReadWritePaths=' "$unit"; then
    sed -i "s|^ReadWritePaths=.*|& $APP/state|" "$unit"
  elif grep -q '^ProtectSystem=strict' "$unit"; then
    sed -i "/^ProtectSystem=strict/a ReadWritePaths=$APP/state" "$unit"
  else
    return 0
  fi
  systemctl daemon-reload || true
}

switch_to() {
  case "$1" in
    ''|*[!A-Za-z0-9._-]*) die "Bad release name: $1" ;;
  esac
  test -d "$RELEASES/$1" || die "Release $1 is missing."
  ln -sfn "releases/$1" "$APP/current"
}

newest_other() {
  local current name
  current=$(current_release)
  for name in $(ls -1dt "$RELEASES"/* 2>/dev/null | sed 's|.*/||' || true); do
    [ "$name" = "$current" ] && continue
    echo "$name"
    return 0
  done
  return 1
}

# Keep three releases and three failed releases. The failed copies also contain
# .env, so do not let them grow without limit.
prune() {
  ls -1dt "$RELEASES"/* 2>/dev/null | tail -n +4 | xargs -r rm -rf || true
  ls -1dt "$FAILED"/* 2>/dev/null | tail -n +4 | xargs -r rm -rf || true
}

if [ "$MODE" = deploy ]; then
  [ -n "$STAMP" ] || die "No release name."

  if ! test -x /usr/local/bin/node || ! test -f /etc/systemd/system/home-dashboard.service; then
    echo "Preparing the container (this installs Node once) ..."
    bash "$SETUP"
  fi

  OLD=$(current_release)
  ensure_state

  echo "Unpacking release $STAMP ..."
  mkdir -p "$RELEASES/$STAMP"
  chmod 700 "$RELEASES/$STAMP"
  tar -xzf "$TAR" -C "$RELEASES/$STAMP" --warning=no-unknown-keyword
  test -f "$RELEASES/$STAMP/dist/index.html"
  chown -R homehq:homehq "$RELEASES/$STAMP"
  chmod 600 "$RELEASES/$STAMP/.env"
  # State that must outlive a release: the frame history.
  mkdir -p "$APP/state"
  chown homehq:homehq "$APP/state"
  chmod 700 "$APP/state"

  switch_to "$STAMP"
  systemctl restart "$SERVICE" || true

  if ! wait_health; then
    echo "The service did not answer its health check." >&2
    journalctl -u "$SERVICE" -n 40 --no-pager >&2 || true
    if [ -n "$OLD" ] && test -d "$RELEASES/$OLD"; then
      switch_to "$OLD"
    else
      rm -f "$APP/current"
    fi
    systemctl restart "$SERVICE" || true
    mkdir -p "$FAILED"
    mv "$RELEASES/$STAMP" "$FAILED/$STAMP" || true
    prune
    if wait_health; then
      die "Health check failed. Release $STAMP is in $FAILED; the old release is running."
    fi
    die "Health check failed. Release $STAMP is in $FAILED; the old release did not start."
  fi

  prune
  echo "Release $STAMP is live."
  exit 0
fi

if [ "$MODE" = rollback ]; then
  ensure_state
  TARGET=$(newest_other) || die "No other release to roll back to."
  switch_to "$TARGET"
  systemctl restart "$SERVICE" || true
  wait_health || die "The rollback did not start. Check journalctl -u $SERVICE."
  echo "Rolled back to $TARGET."
  exit 0
fi

die "Unknown mode: $MODE"
