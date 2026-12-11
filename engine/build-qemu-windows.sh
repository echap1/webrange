#!/usr/bin/env bash
# A QEMU for Windows machines without WSL2, from MSYS2's UCRT64 packages:
#   qemu-windows-x86_64.tar.gz   qemu/ (qemu-system-x86_64.exe, qemu-img.exe, DLLs, share/)
# Run in an MSYS2 UCRT64 shell (CI: msys2/setup-msys2).
#
#   engine/build-qemu-windows.sh OUTDIR
set -euo pipefail
out=$(realpath -m "${1:?usage: build-qemu-windows.sh OUTDIR}")
mkdir -p "$out"
pacman -S --noconfirm --needed mingw-w64-ucrt-x86_64-qemu mingw-w64-ucrt-x86_64-binutils >/dev/null
b=$(mktemp -d)/qemu
mkdir -p "$b/share"
cp /ucrt64/bin/qemu-system-x86_64.exe /ucrt64/bin/qemu-img.exe "$b/"
# Every DLL they load from MSYS2, all the way down (Windows' own come from
# the system). objdump's import lists, not ldd: ldd stops short.
todo=("$b"/*.exe)
while [ ${#todo[@]} -gt 0 ]; do
	f=${todo[0]}; todo=("${todo[@]:1}")
	for dll in $(objdump -p "$f" | awk '/DLL Name:/ { print $3 }'); do
		[ -e "$b/$dll" ] && continue
		src=/ucrt64/bin/$dll
		[ -e "$src" ] || continue
		cp "$src" "$b/"
		todo+=("$b/$dll")
	done
done
ls "$b" | wc -l
mkdir -p "$b/share"
for f in /ucrt64/share/qemu/*; do
	case $(basename "$f") in edk2-*|*.fd|*.img|*.dtb|keymaps|firmware|vgabios*|*.ndrv|openbios*|*.svg|*.bmp|*.png) ;; *) cp -a "$f" "$b/share/" ;; esac
done
pacman -Q mingw-w64-ucrt-x86_64-qemu > "$b/VERSION"
# Imports found in neither the bundle nor Windows (case-insensitively): there should be none.
sys32=$(ls /c/Windows/System32 | tr A-Z a-z)
for f in "$b"/*.exe "$b"/*.dll; do
	for dll in $(objdump -p "$f" | awk '/DLL Name:/ { print $3 }'); do
		l=$(echo "$dll" | tr A-Z a-z)
		case $l in api-ms-win-*|ext-ms-*) continue ;; esac
		[ -e "$b/$dll" ] || ls "$b" | tr A-Z a-z | grep -qx "$l" || echo "$sys32" | grep -qx "$l" || echo "missing: $dll (imported by $(basename "$f"))"
	done
done
# It must run from the bundle alone, with only Windows' own DLLs besides.
(cd "$b" && PATH=/c/Windows/System32:/c/Windows /usr/bin/timeout 60 ./qemu-system-x86_64.exe --version; echo "qemu-system: exit $?"; PATH=/c/Windows/System32:/c/Windows /usr/bin/timeout 60 ./qemu-img.exe --version; echo "qemu-img: exit $?")
(cd "$b" && /usr/bin/timeout 60 ./qemu-system-x86_64.exe --version) # (and with MSYS2's PATH)
tar -C "$(dirname "$b")" -czf "$out/qemu-windows-x86_64.tar.gz" qemu
ls -la "$out"
