# WebRange

A serverless cyber range that runs entirely in the browser. Every box is a
real Linux kernel booted in the page, and the boxes are joined by a virtual
Ethernet switch written in JavaScript. A box is one of two CPU
architectures, set per box with `arch:` in the range config:

- **`arm64`** (the default): [unkernel](https://github.com/pithings/unkernel),
  Linux compiled to WebAssembly running an aarch64 Alpine userland. Boots
  in a second or two.
- **`amd64`**: an emulated x86-64 PC, [qemu-wasm](https://github.com/ktock/qemu-wasm)
  (QEMU compiled to WebAssembly, as [Trynix](https://github.com/fzakaria/trynix)
  builds it) running an x86_64 Alpine of the same release. Takes about a
  minute to boot and runs several times slower, but runs x86 programs and
  x86_64-linux Nix packages.

Both kinds sit on the same switches, take the same Nix packages (built for
their own architecture) and open the same terminal windows. There is no backend: the
page is static files, and the range itself is encoded in the URL fragment.

The default range: two Alpine boxes, `attacker` (10.10.0.10, with `nmap`
and `tcpdump` from Nix) and `target` (10.10.0.20, serving a toy HTTP page
on port 80), each with its own colour-labelled terminal window, on one
switched LAN.

## Run it

Dependencies are pinned and fetched by Nix (`flake.nix` + `flake.lock`):
the unkernel SDK and kernel, the npm deps (tcpip.js, fzstd, xzwasm,
bundled with esbuild from `nix/deps/package-lock.json`), Trynix's Nix
client modules, wterm and the Alpine image, plus Node and
Chromium for development. There is no npm install step.

```sh
nix run github:echap1/webrange      # or `nix run` in a checkout: serves http://localhost:8080/
nix build                           # result/ is the deployable static site
nix develop                         # dev shell: links vendor/ into the tree, sets CHROME
node scripts/serve.mjs              #   serve the working tree
node scripts/smoke.mjs [root]       #   headless smoke test (default root: the working tree)
node scripts/picker.mjs [root]      #   package picker test (fakes nixmultiverse.com, runs offline)
node scripts/x86.mjs [root]         #   amd64 (QEMU) boxes beside arm64 ones (takes a few minutes)
node scripts/images.mjs [root]      #   container image boxes (needs Docker Hub; NODE_USE_ENV_PROXY=1 behind a proxy)
node scripts/gui.mjs [root]         #   GUI apps: Wireshark, xterm, Vulkan (downloads ~500 MB once)
```

Deploy by copying `result/` to any static host (it must answer HTTP range
requests, which every common one does). Needs a browser with JSPI:
Chrome/Edge 137+, Firefox 153+ or Safari 27+. amd64 boxes need the page
cross-origin isolated (QEMU's threads use SharedArrayBuffer): serve it with
`Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` (`scripts/serve.mjs` does).
On hosts that can't set headers, such as GitHub Pages,
`coi-serviceworker.js` beside `index.html` adds them from a service worker
(one extra reload on the first visit), so GitHub Pages still works.

To bump a pinned file, change its version in `flake.nix`, set its `hash`
to `""`, run `nix build .#vendor`, and paste the hash Nix reports.

The smoke test boots the range in headless Chromium, pings both ways,
resolves names, fetches `target`'s web page, pushes 8 MiB of TCP across
the bridge, runs `nmap` from the Nix store against `target`, reloads to
check the store came from OPFS (zero NAR downloads), and types into both
terminal windows. `NO_OPFS=1` runs it as a browser that denies OPFS.

`node scripts/x86.mjs` boots an amd64 box between two arm64 boxes on two
networks and checks each box's CPU, ping and names both ways, bulk TCP both
ways, routing through the x86 box, an x86_64 `nmap` from Nix scanning an
arm64 box, and typing in the x86 box's terminal.

`node scripts/multinet.mjs` checks boxes on several subnets: four boxes on
three networks joined by two routers (`a — r1 — r2 — c`), with ping and
4 MiB of TCP end to end both ways, TCP over a router's `eth1`, and adding
a network card in Settings.

## How it fits together

```
 index.html ── src/main.js (App) ── Box (src/box.js) ── RemoteVm ═══ Web Worker: box-worker.js ── createKernel({ net: port })
                   │                    │   postMessage: frames, exec, pty I/O       (unkernel, one per box)
                   │                    │ kwnet frames
                   │                 SwitchPort ◄──► VirtualSwitch  (src/switch.js, page thread)
                   │                   (tcpip.js tap)   ├─ tcpip.js bridge (lwIP in wasm): MAC learning, forwarding
                   │                                    ├─ @tcpip/dhcp on the bridge: fixed lease per box MAC
                   │                                    └─ tap(fn): every frame (pcap later)
                   └── TermWindow ── vm.spawn() pty ◄──► wterm   (Konsole-style windows/tabs in the box's colour)
```

- **Networking.** unkernel's guest NIC (kwnet) hands raw Ethernet frames
  to a host `NetDevice`. Instead of unkernel's NAT stack, each box's NIC is
  a tap interface on a [tcpip.js](https://github.com/chipmk/tcpip.js)
  bridge, so guests talk to each other with their own Linux TCP/IP stacks
  (ARP, ICMP, TCP, UDP, anything). The bridge has the subnet's last usable
  address and serves DHCP from it, so the guests' normal boot configures
  `eth0`. The same lwIP stack can later route, NAT and open TCP connections
  into boxes from the page.
- **More than one network per box.** kwnet is the kernel's only network
  driver, so a box's `eth1`, `eth2`, ... (up to 4 cards) are TAP devices
  made in the guest by `tapvsock` (`nix/tapvsock`, a ~10 KB static aarch64
  binary cross-built by the flake with `zig cc`, served read-only at
  `/opt/webrange`). It relays frames over vsock to the box's worker, which
  hands them to that network's bridge like eth0's. A box with two or more
  cards forwards between them (`router: false` turns that off), and every
  box gets static routes, through routers, to each network it is not on
  (`routesFor` in `src/range.js`). tapvsock finishes the partial checksums
  kwnet senders leave (tun has no "already checked" flag) and hands big TSO
  frames in as GSO; a router's eth0 gets TSO frames split into MTU-sized
  segments (`src/segment.js`), since Linux can't forward a 64 KiB packet
  out of a 1500-byte link.
- **Range config** (`src/config.js`, `src/range.js`): networks, boxes, IPs,
  colours, memory, Nix packages and an init script per box, as one
  commented YAML file that maps 1:1 onto the range spec. The YAML text
  itself, comments included, is the fragment:
  `#c=base64url(deflate-raw(YAML))`; "Copy range link" shares it. Older
  `#r=` (JSON) links still open. New spec fields only need an entry in
  `SCHEMA` in `config.js` (unknown keys warn but never block).
- **Nix packages** (`src/nix-store.js`, `src/store-fs.js`). A box's
  `packages` (names, `name@version`, or store paths) are aarch64-linux
  store paths fetched straight from cache.nixos.org (it serves CORS) by the
  page, using [Trynix](https://github.com/fzakaria/trynix)'s client
  modules, vendored unmodified at a pinned rev (closure walk, Ed25519
  signature and NAR hash checks, NAR parsing, nixpkgs-multiverse lookups).
  Names in `vendor/pins.json` (built by the flake from its own nixpkgs)
  need no lookup; others go to the multiverse index. Each store path is
  unpacked once into **one shared store in OPFS**, which every box's worker
  serves into its guest read-only at `/nix/store` over 9p; programs are
  linked into `/usr/local/bin`. A second visit downloads nothing.
  The page asks `navigator.storage.persist()` so the browser doesn't evict
  the store. Where OPFS is unavailable (private windows, blocked site
  data) or fills up, paths are kept in memory and copied to each box for
  that page load instead; the status bar says which.
- **UI** (`src/ui/`). A status sidebar on the left with a tab per box
  (colour, address, state) and, for the selected box, its details and the
  live status of its Nix packages with download progress. One window per
  box, framed in its colour, with terminal tabs: `+` opens a login shell
  on a new pty, `×` closes it; closing the window closes its terminals and
  the sidebar reopens it. **Settings** edits the range on a draft: boxes
  (add/remove, name, colour, network, address, memory, Nix packages,
  startup script), networks (add/remove, subnets), the **config file**
  (the whole range as YAML in a CodeMirror editor, two-way synced with the
  form tabs, comments kept, errors and typos marked inline by line; open
  or download a `.yaml`) and storage (where the store lives, asking to
  keep it, clearing it). Package-only changes apply
  to the running boxes; anything else restarts the range in the page (the
  Nix store stays). The link always holds the current range.
  Packages are picked with a search-as-you-type picker
  (`src/ui/package-search.js`) over the same index trynix.dev searches,
  nixpkgs-multiverse, read live from nixmultiverse.com through Trynix's
  `multiverse.js`: matches as you type (the site's pinned names first),
  arrow keys and Enter to add, and a version list per package with
  aarch64-linux closure sizes, versions with no aarch64 build struck out.
  If the index can't be reached, pinned names still come up.
- **GUI apps** (`src/gui.js`). Wayland apps in a box open as windows on
  the page, framed in the box's colour next to its terminals: add
  `wireshark` to a box's packages and run `wireshark` in its terminal.
  Each box runs [wland](https://github.com/pithings/wland)'s relay
  (`wlandr`, a static aarch64 binary from its npm package, served at
  `/opt/webrange`) on `$XDG_RUNTIME_DIR/wayland-0`; it dials vsock only
  when the first app connects, so an idle box pays nothing. The worker
  hands that connection to the page, where wland's compositor (wasm, one
  per box) paints each surface into a canvas inside a `.win.gui` frame.
  Apps that let the compositor decorate them (Qt, SDL) get our title bar;
  GTK apps keep their own. Their move/resize requests and Alt+drag move
  our frame, dialogs open centred over the window they came from, and the
  title bar's × asks the app to close. Every login shell gets the session
  variables (`/etc/profile.d/webrange-gui.sh`: `WAYLAND_DISPLAY`,
  `QT_QPA_PLATFORM=wayland;xcb`, `DISPLAY=:0`, ...), and every box gets
  DejaVu fonts from Nix with a fontconfig file that also finds the fonts
  of any package it installs. **X11 apps** work once the box has
  `xwayland-satellite` (which brings Xwayland): the relay starts it on :0
  for the first X client. Apps render at scale 1, since every pixel a
  program draws on the CPU is drawn by the emulated CPU; Wireshark wants
  `memoryMiB: 1536`.
- **Vulkan** for GUI apps, where the browser has WebGPU (a GPU, or a
  software adapter such as SwiftShader): every box boots with unkernel's
  `vk` option, and its guest Vulkan driver (kwvk, in the base system)
  sends a program's Vulkan calls over vsock to a renderer on the box
  worker's WebGPU device, which programs see as "kwvk (WebGPU)", Vulkan
  1.2. Nothing loads until a program creates a VkInstance. The relay runs
  with `--external-buffers`, so a Vulkan window's frames go from the
  renderer to wland's canvas as ImageBitmaps, GPU to GPU, with no
  readback. x86_64 programs run through qemu-user (amd64 images, x86_64
  store paths) get kwvk built for x86_64 from unkernel's source at the
  pinned release (`kwvkX86For` in `flake.nix`), through `QEMU_SET_ENV`.
  Without WebGPU the worker leaves `vk` off and shells get no Vulkan
  variables: programs find no Vulkan device and draw on the CPU, as
  before. `node scripts/gui.mjs` checks Wireshark (window, live capture,
  keys, its dialogs), xterm through Xwayland, and vulkaninfo and vkcube
  for aarch64 and x86_64; `NO_WEBGPU=1` runs it with WebGPU off. GUI apps
  and Vulkan need unkernel's vsock, so they run on arm64 boxes, image
  boxes included (amd64 images there run through qemu-user); boxes with
  `arch: amd64` run on QEMU, which has no display device yet.
- **amd64 boxes** (`src/arch.js`, `src/qemu-worker.js`, `nix/x86-guest`).
  `arch.js` holds everything that differs per architecture (worker, Nix
  system, how extra NICs are made); `RemoteVm` picks the worker, and both
  workers speak the same messages, so `Box` and the UI don't care which
  engine a box runs on. The amd64 worker runs Trynix's published qemu-wasm
  build (`nix/qemu-engine.nix`, pinned by hash) booting nixpkgs' x86_64
  kernel and an initramfs the flake packs from Alpine's x86_64
  minirootfs, the few kernel modules the machine needs, and **wragent**
  (`nix/x86-guest/wragent.c`, static, cross-built with `zig cc`). The
  machine: each NIC is a virtio-net card on a QEMU socket netdev, which
  emscripten turns into a WebSocket that the worker replaces with one
  carrying frames straight to the box's switch ports (unkernel's TSO
  frames and partial checksums are segmented and finished on the way in,
  `src/segment.js`); a virtio-serial port on QEMU's stdio is the control
  channel, where wragent serves `exec()` and pty sessions the way
  unkernel's agent does for arm64; and the box's Nix closure is copied from
  the shared store into QEMU's memory and shared read-only at `/nix` over
  virtio-9p. A box can also be given a root file system
  (`RemoteVm({ image: { entries } })`), shared at `/webrange/image`: the
  hook for running container images on amd64 boxes (container image boxes
  run on the arm64 engine for now, amd64 images through qemu-user). `WEBRANGE_DEBUG = 1` in the page before it loads
  traces the guest's boot and the control channel to the console.
- **Container images** (`src/oci.js`, `src/oci-fs.js`, `src/tar.js`,
  `nix/enter`). A box with `image: nginx:alpine` (any Docker Hub, ghcr.io,
  quay.io, ECR Public, MCR, GCR/Artifact Registry or GitLab reference, by
  tag or `@sha256:` digest) runs that image as the box. The page pulls it
  with the registry API (anonymous bearer tokens), picks the arm64 image
  from a multi-platform index (`platform:` picks another), checks the
  manifest, config and every layer against their digests (streaming
  SHA-256), and keeps each layer once, decompressed, in OPFS
  (`webrange-oci-v1/`, by digest, with a member index); a pulled tag is
  pinned in the browser, so a reload asks the registry nothing (Settings,
  Storage looks tags up again). The box's worker merges the layers
  (whiteouts, opaque directories, hard links, owners and modes) into one
  read-only file system served over 9p at `/webrange/image`; the box boots
  Alpine as usual, lays an overlay with a tmpfs upper layer over the image
  at `/webrange/c` with `/proc`, `/sys`, `/dev` and `/nix/store` inside,
  and from then on everything runs in it through `enter` (a static helper
  served at `/opt/webrange`: chroot, the image's `USER`, `WORKDIR` and
  `ENV`): the image's `ENTRYPOINT` + `CMD` as the box's service (output in
  the host's `/var/log/webrange-image.log`), terminals (the image's bash or
  sh), the range's `init` script and Nix packages (linked into the image's
  `/usr/local/bin`). `env:` adds variables (like `docker run -e`) and
  `command:` replaces the image's `CMD` (a list, or a string run with
  `sh -c`). Networking, names and routes are the box's, as for any box. An image built only for another machine (amd64, 386, arm/v7,
  riscv64), or `platform: amd64`, runs through qemu-user from the Nix store
  (pinned `qemu-user`, registered with binfmt_misc's `F` flag so it works
  inside the image's root): slower, but no download beyond the first.
  An image box with `arch: amd64` instead runs its amd64 image on the
  x86 QEMU engine, a whole x86 machine: the page hands the merged image to
  the QEMU worker as a file list, the guest copies it into a tmpfs root
  (QEMU-wasm's 9p share can't be an overlay's lower layer) and puts its
  owners back, and the x86 build of `enter` does the rest as on arm64.
  It boots like any amd64 box (minutes, not seconds), but every program
  is x86 from the kernel up.
  Registries send no CORS headers, so the page pulls through a
  pass-through proxy named by `<meta name="webrange-registry-proxy">` in
  `index.html`: `scripts/serve.mjs` (and `nix run`) serves one at
  `/_registry/`; for a static deploy, run `scripts/registry-proxy.mjs` as a
  Cloudflare Worker (`npx wrangler deploy scripts/registry-proxy.mjs`) and
  point the meta tag at it. It relays GET/HEAD to an allowlist of registry
  hosts only (`WEBRANGE_REGISTRY_HOSTS` adds more), drops the token on CDN
  redirects, and needs no trust: digests are checked in the page. Private
  images and Docker Hub's anonymous rate limit (100 manifests per 6 h per
  IP) are not handled yet.
- **`window.webrange`** exposes the live switches and boxes for debugging.

## Known limits / next steps

- kwnet uses checksum offload and TSO, so frames on the switch carry
  partial checksums and up to 64 KiB TCP segments. Guests accept them; a
  packet capture will need the tap to segment and fix checksums
  (`src/segment.js` does the TCP part).
- Each box's kernel runs in its own Web Worker (unkernel inline inside our
  worker, because unkernel's built-in worker mode only takes network specs
  that wrap its NAT). Frames, exec and pty traffic cross via postMessage
  with transferred buffers. SMP boxes (`cpus > 1`) would additionally need
  cross-origin isolation headers.
- One NIC per box (kwnet is a single `eth0`); multi-homed routers need
  VLANs or a second device.
- The store is written from the page with `createWritable()`, which Safari
  lacks on the main thread; Safari falls back to the in-memory store.
- amd64 boxes cold-boot (BIOS, kernel, module probing): about a minute to a
  shell in headless Chromium. Resuming a migration snapshot, as Trynix
  does, would cut that to seconds, but needs a native build of the same
  QEMU fork to take it. Under emulation they run several times slower than
  arm64 boxes; TCP out of an amd64 box measured about 0.4 MiB/s (into it,
  2 MiB/s). Each amd64 box keeps its own copy of the store paths it uses
  in memory, and every amd64 box reserves QEMU's fixed 2.3 GB wasm heap
  (virtual; the browser commits what the guest touches).
- Container images: public images only (no registry login yet), Docker
  Hub's anonymous pull limit applies, and devices or fifos in layers are
  skipped (the box's `/dev` is its own). amd64 images under qemu-user are
  much slower than arm64 ones, and some don't work there: the old MariaDB
  in `vulnerables/web-dvwa` deadlocks at startup (prefer images with an
  arm64 build, such as `mariadb:11`, which runs natively). Images whose
  command expects to be PID 1 (s6, systemd) don't start their services.
- Not yet: lazy download-on-first-use (Trynix has it). Wireshark's
  closure is about 400 MB to download (1.7 GB in OPFS), once per browser.
- GUI pixels travel as the relay's compressed damage rectangles
  (`--buffers copy`), compressed by the emulated CPU. `--buffers kwshm`
  (the page reading app buffers straight from guest memory) needs the
  compositor to read the worker's memory, one round trip per commit. GL
  apps render in software (unkernel's `gl`/`gpu`, virgl on WebGL2, is not
  wired up yet). vkcube dlopens libwayland-client by name: every box has
  one in `LD_LIBRARY_PATH` for aarch64, but an x86_64 one must be given.
  amd64 boxes on QEMU (system emulation) have no GUI or Vulkan path yet.

## Licences

WebRange's own code is MIT. unkernel's SDK is MIT and its kernel
GPL-2.0 (so is the x86_64 kwvk we build from it); wterm is Apache-2.0; wland is MPL-2.0 and MIT; tcpip.js, fzstd, xzwasm and the Trynix modules are MIT.
qemu-wasm is QEMU (GPL-2.0), built by Trynix from its published sources and
patches; SeaBIOS is LGPL-3.0; the x86 guest's Linux kernel is GPL-2.0 and
Alpine's packages carry their own licences; coi-serviceworker is MIT. `vendor/` is built by Nix, not committed.
