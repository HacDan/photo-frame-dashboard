#!/usr/bin/env bash
# Build our SD-boot U-Boot for the PF1007L and the eMMC dump script. Run in Linux (or WSL) from
# the repository root:
#   bash scripts/a33-sdboot/build.sh /path/to/u-boot
# The U-Boot source must be the pinned v2025.10 commit (checked below). Output goes to
# diagnostics/a33-sdboot/ (git-ignored). See docs/allwinner-a33-sdcard-adb-wifi.md.
#
# A33_EMMC_4BIT=1 runs the eMMC at 4-bit, 26 MHz instead of 8-bit. Use it when the dump finds the
# eMMC (emmc_dev: ok) but the first chunk fails to read, as on the second Pastigio ZC002 and the
# SOMY M10R7. Only the device tree's &mmc2 node changes, in a copy of the source.
set -euo pipefail

SRC="${1:?usage: build.sh <u-boot source dir>}"
PIN=e50b1e8715011def8aff1588081a2649a2c6cd47
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$ROOT/diagnostics/a33-sdboot"
O="$OUT/build"

[ "$(git -C "$SRC" rev-parse HEAD)" = "$PIN" ] || { echo "FAIL: $SRC is not at $PIN" >&2; exit 1; }
EMMC="8-bit"
if [ "${A33_EMMC_4BIT:-0}" = 1 ]; then
  W="$OUT/src-4bit"
  DTS="$W/arch/arm/dts/sun8i-a33-sinlinx-sina33.dts"
  # Extract the pinned source once without .git (and without any build output the
  # source directory may have), then reuse it. The 4-bit build has its own output
  # directory so it does not invalidate the 8-bit build cache.
  if [ "$(cat "$W/.a33-source-pin" 2>/dev/null)" != "$PIN" ] || [ ! -f "$DTS" ]; then
    rm -rf "$W"
    mkdir -p "$W"
    git -C "$SRC" archive "$PIN" | tar -x -C "$W"
    printf '%s\n' "$PIN" > "$W/.a33-source-pin"
  fi
  if [ "$(grep -c 'bus-width = <8>;' "$DTS")" = 1 ]; then
    sed -i 's/bus-width = <8>;/bus-width = <4>;\n\tmax-frequency = <26000000>;/' "$DTS"
  elif [ "$(grep -c 'bus-width = <4>;' "$DTS")" != 1 ] || ! grep -q 'max-frequency = <26000000>;' "$DTS"; then
    echo "FAIL: unexpected &mmc2 in $DTS" >&2; exit 1
  fi
  SRC="$W"
  O="$OUT/build-4bit"
  EMMC="4-bit 26 MHz"
fi
mkdir -p "$O"
export CROSS_COMPILE=arm-linux-gnueabihf-

make -s -C "$SRC" O="$O" Sinlinx_SinA33_defconfig
"$SRC/scripts/kconfig/merge_config.sh" -m -O "$O" "$O/.config" "$HERE/a33.config" >/dev/null
make -s -C "$SRC" O="$O" olddefconfig

# Every setting from a33.config must have survived olddefconfig.
fail=0
while IFS= read -r line; do
  case "$line" in
    CONFIG_*) grep -qxF "$line" "$O/.config" || { echo "FAIL: not applied: $line" >&2; fail=1; } ;;
    "# CONFIG_"*) key="${line#\# }"; key="${key%% *}"
                  ! grep -q "^$key=" "$O/.config" || { echo "FAIL: still set: $key" >&2; fail=1; } ;;
  esac
done < "$HERE/a33.config"
[ "$fail" = 0 ] || exit 1

make -s -C "$SRC" O="$O" -j"$(nproc)"
cp "$O/u-boot-sunxi-with-spl.bin" "$OUT/"
if [ "$EMMC" != "8-bit" ]; then
  MMC2="$(dtc -I dtb -O dts "$O/u-boot.dtb" 2>/dev/null | grep -A30 'mmc@1c11000 {')"
  echo "$MMC2" | grep -q 'bus-width = <0x04>' && echo "$MMC2" | grep -q 'max-frequency = <0x18cba80>' \
    || { echo "FAIL: the built device tree is not 4-bit 26 MHz" >&2; exit 1; }
fi
echo "emmc: $EMMC"
"$O/tools/mkimage" -q -A arm -T script -C none -n "a33 emmc dump" \
  -d "$HERE/emmc-dump.cmd" "$OUT/a33.scr"
cd "$OUT"
sha256sum u-boot-sunxi-with-spl.bin a33.scr | tee SHA256SUMS
ls -l u-boot-sunxi-with-spl.bin a33.scr
