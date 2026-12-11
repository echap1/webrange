#!/usr/bin/env bash
# Builds the helper's VM for this machine's architecture (x86_64 or aarch64):
#   engine-ARCH.tar.gz   kernel, initrd.img, rootfs.img (for QEMU and vfkit)
#   wsl-ARCH.tar.gz      the same root as a WSL2 distro (Windows)
# Needs Linux, Python 3, Go, Nix (kernel, static busybox and
# mkfs.ext4) and Docker (the root is the docker:dind image's: Alpine, Docker
# Engine, BuildKit, iptables).
#
#   engine/build-guest.sh OUTDIR
set -euo pipefail
out=$(realpath -m "${1:?usage: build-guest.sh OUTDIR}")
here=$(cd "$(dirname "$0")" && pwd)
arch=$(uname -m)
case $arch in
x86_64) plat=amd64 kimg=bzImage ;;
aarch64) plat=arm64 kimg=Image ;;
*) echo "unsupported: $arch" >&2; exit 1 ;;
esac
DIND_IMAGE=${DIND_IMAGE:-docker:29-dind}
BINFMT_IMAGE=${BINFMT_IMAGE:-tonistiigi/binfmt:qemu-v10.0.4}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"

nixpkg() {
	nix build --no-link --print-out-paths --impure --expr \
		"with (builtins.getFlake \"$(realpath "$here/..")\").inputs.nixpkgs.legacyPackages.$arch-linux; $1" | head -1
}
kernel=$(nixpkg linuxPackages.kernel)
modules=$(nixpkg linuxPackages.kernel.modules)
busybox=$(nixpkg pkgsStatic.busybox)
e2fs=$(nixpkg pkgsStatic.e2fsprogs.bin)
squashfs=$(nixpkg squashfsTools)
cpio=$(nixpkg cpio)
kver=$(ls "$modules/lib/modules")
echo "kernel $kver"

# --- The root: docker:dind, plus our proxy and start script ---------------
# Streamed as one tar (rootfs-tar.py), never unpacked: no root needed.
files=$work/files
mkdir -p "$files"
(cd "$here/proxy" && CGO_ENABLED=0 GOARCH=$plat go build -trimpath -ldflags=-s -o "$files/webrange-engine" .)
cat > "$files/wsl.conf" <<'WSL'
[boot]
systemd=false
[user]
default=root
[automount]
enabled=false
mountFsTab=false
[interop]
enabled=false
appendWindowsPath=false
WSL
echo webrange-vm > "$files/hostname"
version=$(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo dev)
echo "$version" > "$files/version"
add=(--add "$files/webrange-engine:/usr/local/bin/webrange-engine:755"
	--add "$e2fs/bin/mke2fs:/usr/local/sbin/mkfs.ext4:755"
	--add "$here/start.sh:/etc/webrange/start.sh:755"
	--add "$files/version:/etc/webrange/version:644"
	--add "$files/wsl.conf:/etc/wsl.conf:644"
	--add "$files/hostname:/etc/hostname:644")
if [ "$arch" = aarch64 ]; then
	# amd64 programs where Rosetta isn't there (Linux and Windows on arm64, Macs without Rosetta).
	cid=$(docker create --platform linux/arm64 "$BINFMT_IMAGE")
	docker cp "$cid:/usr/bin/qemu-x86_64" "$files/qemu-x86_64"
	docker rm "$cid" >/dev/null
	add+=(--add "$files/qemu-x86_64:/usr/local/bin/qemu-x86_64:755")
fi
cid=$(docker create --platform "linux/$plat" "$DIND_IMAGE")
# Not needed in the VM: compose, ctr (the helper drives the Engine API; builds use the CLI + buildx).
docker export "$cid" | python3 -I "$here/rootfs-tar.py" --rm .dockerenv --rm certs \
	--rm usr/local/bin/docker-compose --rm usr/local/bin/ctr --rm usr/local/libexec/docker/cli-plugins/docker-compose \
	"${add[@]}" > "$work/root.tar"
docker rm "$cid" >/dev/null

# --- initrd: static busybox, our init, the modules ------------------------
ird=$work/initrd
mkdir -p "$ird/bin" "$ird/lib/modules"
install -m 755 "$busybox/bin/busybox" "$ird/bin/busybox"
install -m 755 "$here/init" "$ird/init"
grep -v '^\s*\(#\|$\)' "$here/modules.txt" > "$work/want"
python3 -I - "$modules/lib/modules/$kver" "$work/want" "$ird/lib/modules" > "$ird/modules.order" <<'PY'
import lzma, os, sys
base, want, dest = sys.argv[1:4]
norm = lambda s: s.replace("-", "_")
name = lambda p: norm(os.path.basename(p).split(".ko")[0])
deps, path = {}, {}
for line in open(os.path.join(base, "modules.dep")):
    k, _, v = line.partition(":")
    path[name(k)] = k
    deps[name(k)] = [name(d) for d in v.split()]
builtin = {name(l.strip()) for l in open(os.path.join(base, "modules.builtin"))}
order, seen = [], set()
def load(m):
    if m in seen: return
    seen.add(m)
    for d in reversed(deps[m]): load(d)
    order.append(m)
for m in (norm(l.strip()) for l in open(want)):
    if m in path: load(m)
    elif m not in builtin: print(f"no module {m}", file=sys.stderr)
for m in order:
    src = os.path.join(base, path[m])
    data = open(src, "rb").read()
    if src.endswith(".xz"): data = lzma.decompress(data)
    open(os.path.join(dest, m + ".ko"), "wb").write(data)
    print(m + ".ko")
PY
echo "$(wc -l < "$ird/modules.order") modules"

# --- Pack ---------------------------------------------------------------
img=$work/engine
mkdir -p "$img"
cp "$kernel/$kimg" "$img/kernel"
# Apple's Virtualization framework boots only an uncompressed arm64 Image: unpack a gzip or EFI zboot one.
python3 -I - "$img/kernel" <<'PY'
import gzip, struct, sys
f = sys.argv[1]; b = open(f, "rb").read()
if b[:2] == b"\x1f\x8b": b = gzip.decompress(b)
elif b[:2] == b"MZ" and b[4:8] == b"zimg":
    off, size = struct.unpack_from("<II", b, 8)
    comp = b[24:32].rstrip(b"\0")
    if comp != b"gzip": sys.exit(f"zboot kernel compressed with {comp}: unpack it")
    b = gzip.decompress(b[off:off + size])
else: sys.exit(0)
open(f, "wb").write(b)
print("kernel unpacked")
PY
(cd "$ird" && find . | sort | "$cpio/bin/cpio" -o -H newc -R 0:0 --quiet | gzip -9n) > "$img/initrd.img"
"$squashfs/bin/sqfstar" -comp zstd -Xcompression-level 19 -quiet -no-progress "$img/rootfs.img" < "$work/root.tar"
echo "$version" > "$img/version"
tar -C "$img" -czf "$out/engine-$arch.tar.gz" kernel initrd.img rootfs.img version
gzip -9n < "$work/root.tar" > "$out/wsl-$arch.tar.gz"
ls -la "$out"
