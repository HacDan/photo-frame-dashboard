#!/usr/bin/env bash
# Create a Debian LXC for the Home HQ dashboard on a Proxmox VE host.
# This is an optional helper. The deploy workflow works on an existing
# container and does not need this script.
# Run this as root on the Proxmox host, or pipe it over SSH from the Mac:
#
#   ssh root@<proxmox> 'VMID=120 LXC_IP=192.168.1.50/24 GATEWAY=192.168.1.1 bash -s' \
#     < deploy/proxmox/create-lxc.sh
#
# Defaults: Debian, 1 core, 512 MB RAM, 4 GB disk, start at boot, DHCP.
# Set STORAGE when the script cannot find storage for containers.
# Set NESTING=1 only when you want Docker inside the LXC.
set -euo pipefail

VMID=${VMID:-}
CT_HOSTNAME=${CT_HOSTNAME:-home-dashboard}
CORES=${CORES:-1}
MEMORY=${MEMORY:-512}
SWAP=${SWAP:-512}
DISK_GB=${DISK_GB:-4}
STORAGE=${STORAGE:-}
TEMPLATE_STORAGE=${TEMPLATE_STORAGE:-local}
TEMPLATE=${TEMPLATE:-}
BRIDGE=${BRIDGE:-vmbr0}
LXC_IP=${LXC_IP:-dhcp}
GATEWAY=${GATEWAY:-}
VLAN_BRIDGE=${VLAN_BRIDGE:-}
VLAN_IP=${VLAN_IP:-dhcp}
NESTING=${NESTING:-0}

fail() {
  echo "Error: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run this script as root on the Proxmox host."
command -v pct >/dev/null || fail "pct not found. Run this on a Proxmox VE host."

if [ -z "$VMID" ]; then
  VMID=$(pvesh get /cluster/nextid)
fi
[[ "$VMID" =~ ^[0-9]+$ ]] || fail "VMID must be a number."
if pct status "$VMID" >/dev/null 2>&1; then
  fail "Container $VMID already exists."
fi

if [ -z "$STORAGE" ]; then
  STORAGE=$(pvesm status --content rootdir | awk 'NR > 1 { print $1; exit }')
fi
[ -n "$STORAGE" ] || fail "No storage for containers. Set STORAGE, for example STORAGE=local-lvm."

ARCH=$(dpkg --print-architecture)
if [ -z "$TEMPLATE" ]; then
  pveam update >/dev/null || true
  TEMPLATE=$(pveam available --section system \
    | awk '{ print $2 }' \
    | grep -E "^debian-1[23]-standard_.*_${ARCH}\.tar\.zst$" \
    | sort -V \
    | tail -1)
fi
[ -n "$TEMPLATE" ] || fail "No Debian template found. Set TEMPLATE to a name from pveam available --section system."
if ! pveam list "$TEMPLATE_STORAGE" | awk 'NR > 1 { print $1 }' | sed 's|.*/||' | grep -qx "$TEMPLATE"; then
  pveam download "$TEMPLATE_STORAGE" "$TEMPLATE"
fi

NET0="name=eth0,bridge=$BRIDGE,ip=$LXC_IP"
if [ -n "$GATEWAY" ]; then
  NET0="$NET0,gw=$GATEWAY"
fi
NETS=(--net0 "$NET0")
if [ -n "$VLAN_BRIDGE" ]; then
  NETS+=(--net1 "name=eth1,bridge=$VLAN_BRIDGE,ip=$VLAN_IP")
fi

FEATURES=()
if [ "$NESTING" = 1 ]; then
  # shellcheck disable=SC2054 # nesting=1,keyctl=1 is one pct value.
  FEATURES=(--features nesting=1,keyctl=1)
fi

echo "Creating container $VMID ($CT_HOSTNAME) on $STORAGE with template $TEMPLATE ..."
pct create "$VMID" "$TEMPLATE_STORAGE:vztmpl/$TEMPLATE" \
  --hostname "$CT_HOSTNAME" \
  --cores "$CORES" \
  --memory "$MEMORY" \
  --swap "$SWAP" \
  --rootfs "$STORAGE:$DISK_GB" \
  --arch "$ARCH" \
  --ostype debian \
  --unprivileged 1 \
  --onboot 1 \
  --start 1 \
  --tags homehq \
  --description "Home HQ dashboard" \
  "${NETS[@]}" \
  "${FEATURES[@]}"

for _ in $(seq 1 30); do
  LAN_ADDR=$(pct exec "$VMID" -- ip -4 -o addr show dev eth0 2>/dev/null | awk '{ print $4 }' | cut -d/ -f1 | head -1 || true)
  if [ -z "$LAN_ADDR" ]; then
    LAN_ADDR=$(pct exec "$VMID" -- hostname -I 2>/dev/null | awk '{ print $1 }' || true)
  fi
  [ -n "$LAN_ADDR" ] && break
  sleep 1
done
VLAN_ADDR=""
if [ -n "$VLAN_BRIDGE" ]; then
  for _ in $(seq 1 20); do
    VLAN_ADDR=$(pct exec "$VMID" -- ip -4 -o addr show dev eth1 2>/dev/null | awk '{ print $4 }' | cut -d/ -f1 | head -1 || true)
    [ -n "$VLAN_ADDR" ] && break
    sleep 1
  done
fi

echo
echo "Created container $VMID."
if [ -n "$LAN_ADDR" ]; then
  echo "LAN address (eth0): $LAN_ADDR"
fi
if [ -n "$VLAN_ADDR" ]; then
  echo "VLAN address (eth1): $VLAN_ADDR"
fi
echo "Use the address that the frame can reach for HOMEHQ_PUBLIC_HOST."
echo
echo "Next:"
echo "1. Make sure root SSH works in the container. Use 'pct enter $VMID' to add your key."
echo "2. Set HOMEHQ_PUBLIC_HOST to the frame address in dashboard/.env."
echo "3. From dashboard/, deploy:"
echo "   LXC_SSH=root@<container address> npm run deploy:proxmox"
