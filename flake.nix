{
  description = "WebRange: a serverless, in-browser cyber range of networked Linux boxes (unkernel)";

  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.xz";
  # Trynix's page-side Nix client (MIT): narinfo/closure walk, signature
  # and NAR-hash checks, NAR parsing, nixpkgs-multiverse lookups.
  inputs.trynix = {
    url = "git+https://github.com/fzakaria/trynix?rev=4891a14f1ee9bb5e438be13158e9a75f5c223a5e&shallow=1";
    flake = false;
  };

  # unkernel's source at the pinned release's commit, for its guest Vulkan
  # driver (kwvk), which we also build for x86_64 programs (qemu-user).
  inputs.unkernel-src = {
    url = "git+https://github.com/pithings/unkernel?rev=8a09fc177abc18a8b5b92dba0ddb2f1ee2a0ae2f&shallow=1";
    flake = false;
  };

  outputs = { self, nixpkgs, trynix, unkernel-src }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

      # Pinned runtime files the page loads. Bump a version: change it here,
      # set the hash to "", run `nix build .#vendor`, paste the hash it prints.
      unkernelVersion = "0.3.0-261207-8a09fc1";
      wlandVersion = "0.1.0-261208-e72f4c9";
      sources = pkgs: {
        unkernel = pkgs.fetchurl {
          url = "https://registry.npmjs.org/unkernel/-/unkernel-${unkernelVersion}.tgz";
          hash = "sha256-gG7j4dkqldokGTveuwl7aWU8Sr18VbtaiSZKmotiOSA=";
        };
        # Distro images ship as unkernel GitHub release assets, same version as the SDK.
        # Adds COOP/COEP from a service worker on hosts that can't send headers
        # (GitHub Pages), so amd64 (QEMU) boxes get SharedArrayBuffer there too.
        coi = pkgs.fetchurl {
          url = "https://registry.npmjs.org/coi-serviceworker/-/coi-serviceworker-0.1.7.tgz";
          sha256 = "05ln49m3gfi5x71azfbvmb0ww13ii2xmvkr3x46j45g2913nsm3a";
        };
        alpine = pkgs.fetchurl {
          url = "https://github.com/pithings/unkernel/releases/download/v${unkernelVersion}/alpine.erofs";
          hash = "sha256-jtOrINDiEk9ed9UwxyaIxNK90OCS4f66wG4zed/1zCM=";
        };
        # wland (MPL-2.0 AND MIT): a Wayland compositor in wasm for the page,
        # and wlandr, its relay, which runs in each box (GUI apps).
        wland = pkgs.fetchurl {
          url = "https://registry.npmjs.org/wland/-/wland-${wlandVersion}.tgz";
          hash = "sha256-FBJbE0qHcqhYVl3NjdXeW1McLlOlcMxsK/+aAMDr4Ms=";
        };
      };

      # npm deps bundled into one browser module (nix/deps, pinned by its
      # package-lock.json): tcpip.js + @tcpip/dhcp (the bridge between
      # boxes), fzstd and xzwasm (NAR decompression), wterm (terminals),
      # yaml + CodeMirror (the range config editor), lzma1 (range links). xzwasm gets Trynix's
      # fix for its reused output buffer.
      depsFor = pkgs: pkgs.buildNpmPackage {
        pname = "webrange-deps";
        version = "1";
        src = ./nix/deps;
        npmDepsHash = "sha256-wXxmssortQcFXLiRAHipP2lOVntv0x/QuxWMb8vWLgw=";
        nativeBuildInputs = [ pkgs.esbuild ];
        dontNpmBuild = true;
        installPhase = ''
          for p in ${trynix}/patches/xzwasm/*.patch; do patch -p1 -d node_modules/xzwasm/dist/package < "$p"; done
          mkdir -p $out/dist
          esbuild entry.js --bundle --format=esm --platform=browser \
            --minify --external:fs --external:stream --external:node:* --outfile=$out/dist/deps.mjs
          cp node_modules/tcpip/tcpip.wasm $out/tcpip.wasm
          cp node_modules/@wterm/dom/src/terminal.css $out/dist/wterm.css
        '';
      };

      # tapvsock (nix/tapvsock): the guest helper behind eth1, eth2, ... A
      # static aarch64 binary (the boxes' userland), cross-built with zig cc
      # on any host; the page serves it to each box at /opt/webrange.
      tapvsockFor = pkgs: pkgs.runCommand "webrange-tapvsock" { nativeBuildInputs = [ pkgs.zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
        mkdir -p $out
        zig cc -target aarch64-linux-musl -O2 -static -s -o $out/tapvsock ${./nix/tapvsock/tapvsock.c}
      '';

      # mbedTLS (nixpkgs' source, Apache-2.0) as a static library for a zig
      # target: the TLS in boxes' https: and wss: connections (nix/tls).
      mbedtlsFor = pkgs: target: pkgs.runCommand "webrange-mbedtls-${target}" { nativeBuildInputs = [ pkgs.zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
        mkdir -p $out/lib obj
        cp -r ${pkgs.mbedtls.src}/include $out/include
        for f in ${pkgs.mbedtls.src}/library/*.c; do
          zig cc -target ${target} -O2 -I $out/include -I ${pkgs.mbedtls.src}/library -c $f -o obj/$(basename $f .c).o &
          [ $(jobs -r | wc -l) -ge $NIX_BUILD_CORES ] && wait -n
        done
        wait
        zig ar rcs $out/lib/libmbedtls.a obj/*.o
        cp ${pkgs.mbedtls.src}/LICENSE $out/LICENSE
      '';

      # tcpvsock (nix/tcpvsock): TCP (and TLS, nix/tls) connections out of a
      # box for the page's web browser windows (src/browse/). Static aarch64,
      # like tapvsock.
      tcpvsockFor = pkgs: let tls = mbedtlsFor pkgs "aarch64-linux-musl"; in
        pkgs.runCommand "webrange-tcpvsock" { nativeBuildInputs = [ pkgs.zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
        mkdir -p $out
        zig cc -target aarch64-linux-musl -O2 -static -s -I ${tls}/include -I ${./nix/tls} -o $out/tcpvsock \
          ${./nix/tcpvsock/tcpvsock.c} ${./nix/tls}/tls.c ${tls}/lib/libmbedtls.a
      '';
      # tlsrelay (nix/tls): TLS connections out of an amd64 box, run by wragent.
      tlsrelayX86For = pkgs: let tls = mbedtlsFor pkgs "x86_64-linux-musl"; in
        pkgs.runCommand "webrange-tlsrelay-x86_64" { nativeBuildInputs = [ pkgs.zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
        mkdir -p $out
        zig cc -target x86_64-linux-musl -O2 -static -s -I ${tls}/include -o $out/tlsrelay \
          ${./nix/tls}/tlsrelay.c ${./nix/tls}/tls.c ${tls}/lib/libmbedtls.a
      '';

      # enter (nix/enter): runs terminals, exec and the image's command
      # inside a container image box's root. Static aarch64, like tapvsock.
      # kwvk, unkernel's guest Vulkan ICD (GPL-2.0+), for x86_64 programs: the
      # base system carries only the aarch64 one, so x86_64 programs run
      # through qemu-user (amd64 images, x86_64 store paths) load this. Built
      # as unkernel's vk/icd/build.sh builds the guest's, for x86_64 glibc
      # 2.36, against nixpkgs' Vulkan headers. It speaks to the same renderer
      # (vsock port 1018, which qemu-user passes through).
      kwvkX86For = pkgs: pkgs.runCommand "webrange-kwvk-x86_64" { nativeBuildInputs = [ pkgs.zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
        mkdir -p $out
        cd ${unkernel-src}/vk/icd
        zig cc -target x86_64-linux-gnu.2.36 -mcpu=x86_64 -O2 -g0 -fPIC -fvisibility=hidden -s \
          -I ${pkgs.vulkan-headers}/include -D_GNU_SOURCE \
          -shared -Wl,-soname,libvulkan_kw.so -o $out/libvulkan_kw.so \
          icd.c link.c spirv.c wsi.c -lpthread -ldl -lm
        cat > $out/kw_icd.json <<EOF
        {
            "file_format_version": "1.0.0",
            "ICD": { "library_path": "/usr/lib/kw/x86_64/libvulkan_kw.so", "api_version": "1.0.314" }
        }
        EOF
      '';

      enterFor = pkgs: pkgs.runCommand "webrange-enter" { nativeBuildInputs = [ pkgs.zig ]; } ''
        export ZIG_GLOBAL_CACHE_DIR=$TMPDIR/zig-global ZIG_LOCAL_CACHE_DIR=$TMPDIR/zig-local
        mkdir -p $out
        zig cc -target aarch64-linux-musl -O2 -static -s -o $out/enter ${./nix/enter/enter.c}
        # ovltar: a build step's overlay upper directory as an image layer (src/build/).
        zig cc -target aarch64-linux-musl -O2 -static -s -o $out/ovltar ${./nix/enter/ovltar.c}
      '';

      # The Trynix modules WebRange reuses, unmodified, beside our config.js.
      trynixModules = [ "cache.js" "closure.js" "hash.js" "multiverse.js" "nar.js" "substituters.js" ];
      trynixFor = pkgs: pkgs.runCommand "webrange-trynix" { } ''
        mkdir -p $out
        for m in ${toString trynixModules}; do cp ${trynix}/site/js/$m $out/; done
        cp ${./nix/trynix/config.js} $out/config.js
        mkdir -p $out/site-cache && echo '{"paths":[],"drivers":[]}' > $out/site-cache/drivers.json
        cp ${trynix}/LICENSE $out/LICENSE
      '';

      # Package names a range can use without any index lookup: each name's
      # store path in the pinned nixpkgs, for aarch64-linux (arm64 boxes) and
      # x86_64-linux (amd64 boxes). Other names resolve through the
      # nixpkgs-multiverse index.
      pinnedPackages = [ "hello" "curl" "nmap" "tcpdump" "tshark" "socat" "netcat-gnu" "netcat-openbsd" "python3" "openssh" "iproute2" "strace" "file" "wireshark" "dejavu_fonts" "xwayland-satellite" "xterm" "qemu-user" "vulkan-tools" "wayland" "ansible" ];
      # amd64 (QEMU) boxes get the same names built for x86_64-linux, under bySystem.
      pinsOf = sys: let a = nixpkgs.legacyPackages.${sys}; in
        nixpkgs.lib.genAttrs pinnedPackages (n:
          let p = if n == "tshark" then a.wireshark-cli else if n == "dejavu_fonts" then a.dejavu_fonts.minimal else a.${n}; in "${builtins.unsafeDiscardStringContext p.outPath}");
      pinsFor = pkgs:
        pkgs.writeText "pins.json" (builtins.toJSON {
          system = "aarch64-linux";
          nixpkgs = nixpkgs.rev or "unknown";
          # x86-64 glibc and libstdc++ for arm64 boxes: x86-64 programs (a CTF's
          # handed-out binaries) run on them through qemu-user with these.
          packages = pinsOf "aarch64-linux" // (let x = nixpkgs.legacyPackages.x86_64-linux; o = p: "${builtins.unsafeDiscardStringContext p.outPath}"; in {
            "glibc-x86_64" = o x.glibc;
            "gcc-lib-x86_64" = o x.stdenv.cc.cc.lib;
          });
          bySystem."x86_64-linux" = pinsOf "x86_64-linux";
        });

      # amd64 boxes: QEMU-wasm (nix/qemu-engine.nix) booting an x86_64
      # Alpine guest (nix/x86-guest). Both are fetches and repacks, so any
      # host builds them; the x86 kernel comes from cache.nixos.org.
      qemuFor = pkgs: import ./nix/qemu-engine.nix { inherit pkgs; };
      x86GuestFor = pkgs: import ./nix/x86-guest { inherit pkgs; x86 = nixpkgs.legacyPackages.x86_64-linux; tlsrelay = tlsrelayX86For pkgs; };

      # scripts/serve.mjs sends file.br in place of file when the browser takes
      # brotli: write one beside every file over 1 KiB that brotli shrinks by
      # at least a tenth (wasm, JS, ELF binaries; not bzImage or .gz).
      precompress = pkgs: dir: ''
        find ${dir} -type f -size +1k ! -name '*.br' ! -name '*.gz' -print0 \
          | xargs -0 -r -P "$NIX_BUILD_CORES" -I{} sh -c '
              ${pkgs.brotli}/bin/brotli -q 11 -w 24 -f -o "$1.br" "$1"
              if [ $(( $(stat -c %s "$1.br") * 10 )) -gt $(( $(stat -c %s "$1") * 9 )) ]; then rm "$1.br"; fi' _ {}
      '';

      vendorFor = pkgs:
        let s = sources pkgs; in
        pkgs.runCommand "webrange-vendor-${unkernelVersion}" { nativeBuildInputs = [ pkgs.brotli ]; } ''
          mkdir -p $out/unkernel $out/distros $out/wland work
          tar -xzf ${s.unkernel} -C work && mv work/package work/unkernel
          cp -r work/unkernel/dist/. $out/unkernel/
          rm -f $out/unkernel/*.d.mts $out/unkernel/_chunks/*.d.mts \
                $out/unkernel/node.mjs $out/unkernel/cli.mjs $out/unkernel/_chunks/cli-imports.mjs
          cp ${s.alpine} $out/distros/alpine.erofs
          # The browser side of wland (ES modules + wland.wasm, served as is), and
          # the aarch64 relay the boxes run (served at /opt/webrange),
          tar -xzf ${s.wland} -C work && mv work/package work/wland
          for f in work/wland/dist/*.mjs work/wland/dist/wland.wasm work/wland/LICENSE; do cp "$f" $out/wland/; done
          rm -f $out/wland/cli.mjs $out/wland/index.mjs
          # Windows present on a CPU-backed 2D canvas: with Chromium's Vulkan backend on
          # (Linux), GPU-backed 2D canvases lose everything drawn into them (fillRect and
          # putImageData read back 0,0,0,0; the window shows black), and WebGL ones show
          # black too (src/gui.js presents on 2D). willReadFrequently keeps the canvas in CPU memory.
          substituteInPlace $out/wland/present.mjs --replace-fail '{ desynchronized: true }' '{ willReadFrequently: true }'
          brotli -d -c work/wland/dist/wlandr-linux-arm64.br > $out/wland/wlandr-arm64
          # and the x86_64 one, for amd64 boxes on your computer (local Docker, src/local.js).
          brotli -d -c work/wland/dist/wlandr-linux-x64.br > $out/wland/wlandr-x64
          tar -xzf ${s.coi} -C work package/coi-serviceworker.js && cp work/package/coi-serviceworker.js $out/coi-serviceworker.js
          cp -r ${depsFor pkgs} $out/deps
          cp -r ${trynixFor pkgs} $out/trynix
          cp ${pinsFor pkgs} $out/pins.json
          cp -r ${tapvsockFor pkgs} $out/tapvsock
          cp -r ${tcpvsockFor pkgs} $out/tcpvsock
          cp -r ${qemuFor pkgs} $out/qemu
          cp -r ${x86GuestFor pkgs} $out/x86
          cp -r ${enterFor pkgs} $out/enter
          cp -r ${kwvkX86For pkgs} $out/kwvk-x86_64
          chmod -R u+w $out
          ${precompress pkgs "$out"}
        '';

      siteFor = pkgs: pkgs.runCommand "webrange-site" { } ''
        mkdir -p $out
        cp ${./index.html} $out/index.html
        # The isolation shim must sit beside index.html (a service worker's scope is its directory).
        cp ${vendorFor pkgs}/coi-serviceworker.js $out/coi-serviceworker.js
        cp -r ${./src} $out/src
        cp -r ${vendorFor pkgs} $out/vendor
        chmod -R u+w $out
        ${precompress pkgs "$out/index.html $out/coi-serviceworker.js $out/src"}
      '';

      helperFor = pkgs: pkgs.writeShellScriptBin "webrange-helper" ''
        exec ${pkgs.nodejs_24}/bin/node ${./helper}/webrange-helper.mjs "$@"
      '';

      serveFor = pkgs: root: pkgs.writeShellScriptBin "webrange-serve" ''
        exec ${pkgs.nodejs_24}/bin/node ${./scripts}/serve.mjs ${root} "$@"
      '';
    in
    {
      packages = forAll (pkgs: rec {
        vendor = vendorFor pkgs;
        deps = depsFor pkgs;
        tapvsock = tapvsockFor pkgs;
        tcpvsock = tcpvsockFor pkgs;
        qemu = qemuFor pkgs;
        x86-guest = x86GuestFor pkgs;
        # The deployable static site: copy result/ to any static host.
        site = siteFor pkgs;
        # The site with its server (bin/webrange-serve): what a host runs.
        # Deploy: nix build .#serve --print-out-paths, then nix copy that path.
        serve = serveFor pkgs site;
        helper = helperFor pkgs;
        default = site;
      });

      apps = forAll (pkgs: {
        # nix run: serve the built site on http://localhost:8080/ (PORT=… to change).
        default = { type = "app"; program = "${serveFor pkgs (siteFor pkgs)}/bin/webrange-serve"; }; # = packages.serve
        # nix run .#helper: the optional local helper (host LAN and port forwards; see the README).
        helper = { type = "app"; program = "${helperFor pkgs}/bin/webrange-helper"; };
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs_24 ] ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.chromium;
          PLAYWRIGHT_CORE = "${pkgs.playwright-driver}/index.mjs";
          shellHook = ''
            # The working tree serves vendor/ straight from the Nix store.
            if [ -e vendor ] && [ ! -L vendor ]; then
              echo "vendor/ is a real directory; move it aside to use the Nix-built one" >&2
            else
              ln -sfn ${vendorFor pkgs} vendor
            fi
            ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''export CHROME=''${CHROME:-${pkgs.chromium}/bin/chromium}''}
            echo "webrange dev shell: 'node scripts/serve.mjs' to serve, 'node scripts/smoke.mjs' to test"
          '';
        };
      });
    };
}
