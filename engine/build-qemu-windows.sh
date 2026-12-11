#!/usr/bin/env bash
# A QEMU for Windows machines without WSL2: Stefan Weil's Windows build (the
# one qemu.org links to), unpacked from its installer without running it, so
# it carries every DLL it needs.
#   qemu-windows-x86_64.tar.gz   qemu/ (qemu-system-x86_64.exe, qemu-img.exe, DLLs, share/)
# Run on Windows in Git Bash (CI: windows runner), with 7-Zip and Python.
#
#   engine/build-qemu-windows.sh OUTDIR [installer-url]
#
# Without a URL it takes the newest installer that passes
# check-qemu-windows.py (every DLL present, --version answers): some builds
# ship broken (the 202612xx ones link libcrypto-3 but carry libcrypto-4).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$(realpath -m "${1:?usage: build-qemu-windows.sh OUTDIR [installer-url]}")
mkdir -p "$out"
base=https://qemu.weilnetz.de/w64
if [ -n "${2:-}" ]; then
	urls=$2
else
	# Every build is kept under its year: this year's and last year's, newest first.
	y=$(date +%Y)
	urls=$(for d in $((y - 1)) "$y"; do curl -fsSL "$base/$d/" || true; done |
		grep -oE 'qemu-w64-setup-[0-9]{8}\.exe' | sort -u | tail -10 | tac |
		sed -E "s|^qemu-w64-setup-([0-9]{4}).*|$base/\1/&|")
fi
python -m pip install -q pefile
sz=$(command -v 7z || command -v 7z.exe || echo "/c/Program Files/7-Zip/7z.exe")

bundle() { # url work -> $work/qemu
	local url=$1 work=$2
	curl -fsSL -o "$work/setup.exe" "$url"
	"$sz" x -y -o"$work/x" "$work/setup.exe" >/dev/null
	local b=$work/qemu f
	mkdir -p "$b/share"
	cp "$work/x/qemu-system-x86_64.exe" "$work/x/qemu-img.exe" "$work"/x/*.dll "$b/"
	for f in "$work"/x/share/*; do
		case $(basename "$f") in edk2-*|*.fd|*.img|*.dtb|keymaps|firmware|vgabios*|*.ndrv|openbios*|*.svg|*.bmp|*.png|*.ico) ;; *) cp -a "$f" "$b/share/" ;; esac
	done
	# Some builds keep the firmware next to the programs, not in share/.
	for f in "$work"/x/*.bin "$work"/x/*.rom; do if [ -e "$f" ]; then cp "$f" "$b/share/"; fi; done
	basename "$url" > "$b/VERSION"
}

for url in $urls; do
	echo "== $url"
	work=$(mktemp -d)
	bundle "$url" "$work"
	if python "$here/check-qemu-windows.py" "$work/qemu"; then
		tar -C "$work" -czf "$out/qemu-windows-x86_64.tar.gz" qemu
		ls -la "$out"
		exit 0
	fi
	rm -rf "$work"
done
echo "no working QEMU installer among:" $urls >&2
exit 1
