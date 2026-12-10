# The x86 (amd64) box: what the page hands QEMU-wasm (src/qemu-worker.js).
#
#   bzImage              nixpkgs' x86_64 kernel, substituted from cache.nixos.org
#   initramfs.cpio.gz    Alpine's x86_64 minirootfs without apk (the same Alpine release as
#                        unkernel's arm64 image), the kernel modules the machine
#                        needs, wragent and the boot scripts in this directory
#   *.bin                SeaBIOS and the option ROMs QEMU's -L directory holds
#
# Everything here is a fetch or a repack, so any host can build it (an x86
# kernel is never compiled; wragent is cross-built with zig cc like tapvsock).
{ pkgs, x86, tlsrelay }:
let
  alpineVersion = "3.24.4";
  # Alpine's docker-alpine repository carries the release minirootfs per arch.
  minirootfs = pkgs.fetchurl {
    url = "https://raw.githubusercontent.com/alpinelinux/docker-alpine/0c9af76133a2dd9a31dedf3600e423087b29a879/x86_64/alpine-minirootfs-${alpineVersion}-x86_64.tar.gz";
    hash = "sha256-zao4y43jU3ln7ltsm2zQDMli2isBjm7qSGlrsnSSMBI=";
  };

  kernel = x86.linux;

  # Modules loaded at boot (rc) or likely wanted by a range: virtio devices,
  # the 9p store share, an image box's disk (virtio_blk; ext4 mounts its
  # ext2), packet sockets (tcpdump, nmap), TUN, bridges and
  # nftables. Their dependencies come from the kernel's modules.dep.
  modules = [
    "virtio_pci" "virtio_net" "virtio_console" "virtio-rng" "9pnet_virtio" "9p" "virtio_blk" "ext4"
    "af_packet" "tun" "bridge" "veth" "8021q"
    "nf_tables" "nft_chain_nat" "nft_ct" "nft_compat" "nft_masq" "nft_nat" "nft_reject_inet" "nft_fib_inet"
    "xt_conntrack" "xt_MASQUERADE" "xt_tcpudp" "xt_state" "xt_nat" "xt_LOG" "nf_log_syslog"
  ];

  # Pinned to the qemu-wasm commit the engine (nix/qemu-engine.nix) was built from.
  qemuWasmRev = "0ef7b4e2814b231705d8371dd7997f5b72e70baf";
  biosFiles = {
    "bios-256k.bin" = "sha256-8dTzlgERl+uYkCllnN4lB1HMcRwza4+75vd8/g3F3Ng=";
    "vgabios-stdvga.bin" = "sha256-ZRUTUZ+eDVuZ07BRqPXGjbaemHM5tZpEHTcQaMNMFGs=";
    "kvmvapic.bin" = "sha256-zfBXpxsH47UrGcviEL3vpZJQ0BqYELlg9/4fmO7ZWic=";
    "linuxboot_dma.bin" = "sha256-nEniVTQMePwS5U7QQ0YrygL7f8opt8+rYv+IpTRLaVA=";
  };
  bios = name: hash: pkgs.fetchurl {
    url = "https://raw.githubusercontent.com/ktock/qemu-wasm/${qemuWasmRev}/pc-bios/${name}";
    inherit hash;
  };

  wragent = pkgs.runCommand "webrange-wragent" { nativeBuildInputs = [ pkgs.zig ]; } ''
    export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
    mkdir -p $out
    zig cc -target x86_64-linux-musl -O2 -static -s -o $out/wragent ${./wragent.c}
    # enter (nix/enter): runs things inside a container image box's root, as on arm64.
    zig cc -target x86_64-linux-musl -O2 -static -s -o $out/enter ${../enter/enter.c}
  '';
in
pkgs.runCommand "webrange-x86-guest-${alpineVersion}" {
  nativeBuildInputs = [ pkgs.cpio pkgs.xz pkgs.gzip pkgs.gawk ];
  passthru = { inherit wragent kernel; };
} ''
  mkdir -p $out root
  tar -xzf ${minirootfs} -C root --no-same-owner --no-same-permissions --delay-directory-restore 2>/dev/null || tar -xzf ${minirootfs} -C root
  chmod -R u+w root
  # No apk: Nix is a box's only package manager (as on arm64, src/box.js NO_APK).
  rm -rf root/sbin/apk root/etc/apk root/lib/apk root/usr/share/apk root/var/cache/apk root/usr/lib/libapk.so*

  # Kernel modules: the list above and everything it depends on, uncompressed
  # (busybox modprobe reads plain .ko), with a modules.dep for just those.
  src=${kernel.modules}/lib/modules
  kver=$(ls $src)
  dst=root/lib/modules/$kver
  mkdir -p $dst
  awk -v want="${toString modules}" '
    BEGIN { n = split(want, w, " "); for (i = 1; i <= n; i++) { name = w[i]; gsub("-", "_", name); q[name] = 1 } }
    { key = $1; sub(":$", "", key); deps[key] = ""; for (i = 2; i <= NF; i++) deps[key] = deps[key] " " $i
      base = key; sub(".*/", "", base); sub("\\.ko(\\.xz)?$", "", base); gsub("-", "_", base); path[base] = key }
    END {
      for (m in q) if (m in path) stack[++sp] = path[m]; else print "missing module " m > "/dev/stderr"
      while (sp) { k = stack[sp--]; if (k in seen) continue; seen[k] = 1
        c = split(deps[k], d, " "); for (i = 1; i <= c; i++) if (!(d[i] in seen)) stack[++sp] = d[i] }
      for (k in seen) { line = k ":" deps[k]; gsub("\\.xz", "", line); print line }
    }' $src/$kver/modules.dep > $dst/modules.dep
  cut -d: -f1 $dst/modules.dep | while read -r ko; do
    mkdir -p $dst/$(dirname $ko)
    xz -dc $src/$kver/$ko.xz > $dst/$ko
  done
  cp $src/$kver/modules.builtin $src/$kver/modules.order $dst/ 2>/dev/null || true
  echo "modules: $(wc -l < $dst/modules.dep)"

  # Boot scripts, the agent, and the arm64 image's account "user".
  install -Dm755 ${./rc} root/usr/lib/webrange/rc
  install -Dm755 ${./agent} root/usr/lib/webrange/agent
  install -Dm755 ${wragent}/wragent root/usr/lib/webrange/wragent
  install -Dm755 ${wragent}/enter root/opt/webrange/enter
  # TLS for web browser windows' https: and wss: (nix/tls), run by wragent.
  install -Dm755 ${tlsrelay}/tlsrelay root/opt/webrange/tlsrelay
  install -Dm755 ${./net} root/usr/lib/kw/net
  install -m644 ${./inittab} root/etc/inittab
  echo 'user:x:1000:1000::/home/user:/bin/sh' >> root/etc/passwd
  echo 'user:x:1000:' >> root/etc/group
  echo 'user:*::0:99999:7:::' >> root/etc/shadow
  sed -i 's/^wheel:x:10:root$/wheel:x:10:root,user/' root/etc/group
  mkdir -p root/home/user root/nix
  install -m644 ${./profile.sh} root/etc/profile.d/webrange.sh
  ln -sf /sbin/init root/init

  (cd root && find . -mindepth 1 | LC_ALL=C sort | cpio --quiet -o -H newc -R 0:0) | gzip -9n > $out/initramfs.cpio.gz
  cp ${kernel}/bzImage $out/bzImage
  ${pkgs.lib.concatStringsSep "\n" (pkgs.lib.mapAttrsToList (n: h: "cp ${bios n h} $out/${n}") biosFiles)}
''
