#!/usr/bin/env bash
# A QEMU that runs on any Linux (glibc or musl, any distro) without
# installing anything: Alpine's qemu-system and every library it loads, run
# through the bundled musl loader. For Linux machines without QEMU:
#   qemu-linux-ARCH.tar.gz   bin/ lib/ share/qemu/
# Needs Docker (Alpine's packages).
#
#   engine/build-qemu-linux.sh OUTDIR
set -euo pipefail
out=$(realpath -m "${1:?usage: build-qemu-linux.sh OUTDIR}")
arch=$(uname -m)
case $arch in x86_64|aarch64) ;; *) echo "unsupported: $arch" >&2; exit 1 ;; esac
mkdir -p "$out"
docker run --rm -v "$out:/out" -e ARCH="$arch" "${ALPINE_IMAGE:-alpine:3.25}" sh -euc '
apk add -q qemu-system-$ARCH qemu-img
b=/tmp/qemu
mkdir -p $b/bin $b/lib $b/share/qemu $b/lib/qemu
cp /usr/bin/qemu-system-$ARCH /usr/bin/qemu-img $b/bin/
cp -a /usr/lib/qemu/. $b/lib/qemu/ 2>/dev/null || true
# Every library the programs and modules load (ldd is the musl loader).
for f in $b/bin/* $b/lib/qemu/*.so; do [ -e "$f" ] && ldd "$f" 2>/dev/null; done |
	awk "/=>/ { print \$3 }" | sort -u | while read -r l; do cp -L "$l" $b/lib/; done
cp -L /lib/ld-musl-$ARCH.so.1 $b/lib/
# Firmware for -kernel boots (no EFI images: they are big and unused).
for f in /usr/share/qemu/*; do
	case $(basename $f) in edk2-*|*.fd|*.img|*.dtb|keymaps|firmware|vgabios*|*.ndrv|openbios*|qemu-nsis*|*.svg|*.bmp|*.png) ;; *) cp -a $f $b/share/qemu/ ;; esac
done
apk info -v qemu-system-$ARCH > $b/VERSION
cd /tmp && tar -czf /out/qemu-linux-$ARCH.tar.gz qemu
'
ls -la "$out"
