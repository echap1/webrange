# QEMU compiled to WebAssembly (qemu-wasm, a fork of QEMU 8.2), as Trynix
# builds and publishes it: the x86_64 machine behind amd64 boxes. Building
# it needs docker and a pinned emscripten SDK (Trynix's docs/engine.md), so
# the flake fetches Trynix's dated release by hash instead. Trynix's
# migration snapshot (vm.state) is not used: WebRange boots its own guest.
{ pkgs }:
let
  tag = "engine-20260913-2056";
  files = {
    "out.js" = "sha256-ZLpgSkrQrS3euwlAqYEuQ/D4pr1y/biL89RmZqGcxrc=";
    "qemu-system-x86_64.wasm" = "sha256-jg9PFzUom/DhEtzbJd4bie2A4shU5RjXCyFkJmj/zGI=";
    "qemu-system-x86_64.worker.js" = "sha256-jvqwKpy17mPO0i6YU7znTLuJXRWl+z1ROf74VcUPYuo=";
  };
  fetch = name: hash: pkgs.fetchurl { url = "https://github.com/fzakaria/trynix/releases/download/${tag}/${name}"; inherit hash; };
in
pkgs.runCommand "webrange-qemu-engine" { } ''
  mkdir -p $out
  ${pkgs.lib.concatStringsSep "\n" (pkgs.lib.mapAttrsToList (n: h: "cp ${fetch n h} $out/${n}") files)}
''
