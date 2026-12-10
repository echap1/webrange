#!/usr/bin/env bash
# A QEMU for Windows machines without WSL2, from MSYS2's UCRT64 packages:
#   qemu-windows-x86_64.tar.gz   qemu/ (qemu-system-x86_64.exe, qemu-img.exe, DLLs, share/)
# Run in an MSYS2 UCRT64 shell (CI: msys2/setup-msys2).
#
#   engine/build-qemu-windows.sh OUTDIR
set -euo pipefail
out=$(realpath -m "${1:?usage: build-qemu-windows.sh OUTDIR}")
mkdir -p "$out"
pacman -S --noconfirm --needed mingw-w64-ucrt-x86_64-qemu >/dev/null
b=$(mktemp -d)/qemu
mkdir -p "$b/share"
cp /ucrt64/bin/qemu-system-x86_64.exe /ucrt64/bin/qemu-img.exe "$b/"
# The DLLs they load from MSYS2 (Windows' own come from the system).
for f in "$b"/*.exe; do ldd "$f"; done | awk '/\/ucrt64\// { print $3 }' | sort -u | while read -r l; do cp "$l" "$b/"; done
mkdir -p "$b/share"
for f in /ucrt64/share/qemu/*; do
	case $(basename "$f") in edk2-*|*.fd|*.img|*.dtb|keymaps|firmware|vgabios*|*.ndrv|openbios*|*.svg|*.bmp|*.png) ;; *) cp -a "$f" "$b/share/" ;; esac
done
pacman -Q mingw-w64-ucrt-x86_64-qemu > "$b/VERSION"
tar -C "$(dirname "$b")" -czf "$out/qemu-windows-x86_64.tar.gz" qemu
ls -la "$out"
