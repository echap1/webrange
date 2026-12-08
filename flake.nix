{
  description = "WebRange: a serverless, in-browser cyber range of networked Linux boxes (unkernel)";

  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.xz";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

      # Pinned runtime files the page loads. Bump a version: change it here,
      # set the hash to "", run `nix build .#vendor`, paste the hash it prints.
      unkernelVersion = "0.3.0-261207-8a09fc1";
      sources = pkgs: {
        unkernel = pkgs.fetchurl {
          url = "https://registry.npmjs.org/unkernel/-/unkernel-${unkernelVersion}.tgz";
          hash = "sha256-gG7j4dkqldokGTveuwl7aWU8Sr18VbtaiSZKmotiOSA=";
        };
        xterm = pkgs.fetchurl {
          url = "https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz";
          hash = "sha256-kI5m4Er2yNxrAN07VN4Iji6B5e2GYoT9bC+zwtHHo/Y=";
        };
        xtermFit = pkgs.fetchurl {
          url = "https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz";
          hash = "sha256-JgA7RRehMrZOT/Io/Yil/aP/9eYGx2CT9tz/dy6ezsA=";
        };
        # Distro images ship as unkernel GitHub release assets, same version as the SDK.
        alpine = pkgs.fetchurl {
          url = "https://github.com/pithings/unkernel/releases/download/v${unkernelVersion}/alpine.erofs";
          hash = "sha256-jtOrINDiEk9ed9UwxyaIxNK90OCS4f66wG4zed/1zCM=";
        };
      };

      # tcpip.js (lwIP in wasm: the bridge between boxes) and @tcpip/dhcp,
      # bundled into one browser module. Deps pinned by nix/tcpip/package-lock.json.
      tcpipFor = pkgs: pkgs.buildNpmPackage {
        pname = "webrange-tcpip";
        version = "0.4.1";
        src = ./nix/tcpip;
        npmDepsHash = "sha256-qPVGtclSR3O1oogC+a57puK2iW/75j5DGAg8S0PlfOQ=";
        nativeBuildInputs = [ pkgs.esbuild ];
        dontNpmBuild = true;
        installPhase = ''
          mkdir -p $out/dist
          esbuild entry.js --bundle --format=esm --platform=browser \
            --external:fs --external:stream --external:node:* --outfile=$out/dist/tcpip.mjs
          cp node_modules/tcpip/tcpip.wasm $out/tcpip.wasm
          cp node_modules/tcpip/LICENSE $out/LICENSE
        '';
      };

      vendorFor = pkgs:
        let s = sources pkgs; in
        pkgs.runCommand "webrange-vendor-${unkernelVersion}" { } ''
          mkdir -p $out/unkernel $out/xterm $out/distros work
          tar -xzf ${s.unkernel} -C work && mv work/package work/unkernel
          cp -r work/unkernel/dist/. $out/unkernel/
          rm -f $out/unkernel/*.d.mts $out/unkernel/_chunks/*.d.mts \
                $out/unkernel/node.mjs $out/unkernel/cli.mjs $out/unkernel/_chunks/cli-imports.mjs
          tar -xzf ${s.xterm} -C work && cp work/package/lib/xterm.mjs work/package/css/xterm.css $out/xterm/ && rm -rf work/package
          tar -xzf ${s.xtermFit} -C work && cp work/package/lib/addon-fit.mjs $out/xterm/
          cp ${s.alpine} $out/distros/alpine.erofs
          cp -r ${tcpipFor pkgs} $out/tcpip
        '';

      siteFor = pkgs: pkgs.runCommand "webrange-site" { } ''
        mkdir -p $out
        cp ${./index.html} $out/index.html
        cp -r ${./src} $out/src
        cp -r ${vendorFor pkgs} $out/vendor
      '';

      serveFor = pkgs: root: pkgs.writeShellScriptBin "webrange-serve" ''
        exec ${pkgs.nodejs_24}/bin/node ${./scripts/serve.mjs} ${root} "$@"
      '';
    in
    {
      packages = forAll (pkgs: rec {
        vendor = vendorFor pkgs;
        tcpip = tcpipFor pkgs;
        # The deployable static site: copy result/ to any static host.
        site = siteFor pkgs;
        default = site;
      });

      apps = forAll (pkgs: {
        # nix run: serve the built site on http://localhost:8080/ (PORT=… to change).
        default = { type = "app"; program = "${serveFor pkgs (siteFor pkgs)}/bin/webrange-serve"; };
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
