#!/usr/bin/env bash
# A QEMU for Windows machines without WSL2: Stefan Weil's Windows build (the
# one qemu.org links to), unpacked from its installer without running it, so
# it carries every DLL it needs.
#   qemu-windows-x86_64.tar.gz   qemu/ (qemu-system-x86_64.exe, qemu-img.exe, DLLs, share/)
# Run on Windows in Git Bash (CI: windows runner), with 7-Zip on PATH.
#
#   engine/build-qemu-windows.sh OUTDIR [installer-url]
set -euo pipefail
out=$(realpath -m "${1:?usage: build-qemu-windows.sh OUTDIR [installer-url]}")
mkdir -p "$out"
base=https://qemu.weilnetz.de/w64
url=${2:-}
if [ -z "$url" ]; then
	# The newest release build (qemu-w64-setup-YYYYMMDD.exe).
	name=$(curl -fsSL "$base/" | grep -oE 'qemu-w64-setup-[0-9]{8}\.exe' | sort -u | tail -1)
	url=$base/$name
fi
work=$(mktemp -d)
echo "QEMU from $url"
curl -fsSL -o "$work/setup.exe" "$url"
sz=$(command -v 7z || command -v 7z.exe || echo "/c/Program Files/7-Zip/7z.exe")
"$sz" x -y -o"$work/x" "$work/setup.exe" >/dev/null
b=$work/qemu
ls "$work/x"
find "$work/x" -iname 'libcrypto*' -o -iname 'libssl*' -o -iname '*.dll' -path '*/*/*' | head -40
mkdir -p "$b/share"
cp "$work/x/qemu-system-x86_64.exe" "$work/x/qemu-img.exe" "$work"/x/*.dll "$b/"
for f in "$work"/x/share/*; do
	case $(basename "$f") in edk2-*|*.fd|*.img|*.dtb|keymaps|firmware|vgabios*|*.ndrv|openbios*|*.svg|*.bmp|*.png|*.ico) ;; *) cp -a "$f" "$b/share/" ;; esac
done
# Some builds keep the firmware next to the programs, not in share/.
for f in "$work"/x/*.bin "$work"/x/*.rom; do if [ -e "$f" ]; then cp "$f" "$b/share/"; fi; done
basename "$url" > "$b/VERSION"
# CI's Windows boot test checks that it runs from the bundle alone (with a
# time limit: a missing DLL can leave Windows waiting on an error box).
tar -C "$work" -czf "$out/qemu-windows-x86_64.tar.gz" qemu
ls -la "$out"
