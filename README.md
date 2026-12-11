# WebRange

A serverless cyber range that runs entirely in the browser. Every box is a
real Linux kernel booted in the page, and the boxes are joined by virtual
Ethernet switches written in JavaScript. There is no backend: the page is
static files, and the whole range (networks, boxes, packages, startup
scripts, comments and all) is encoded in the URL fragment, so a link *is*
the range.

What a range can have:

- **Boxes** on one or more CPU architectures: fast **arm64** boxes
  (Linux compiled to WebAssembly) and full **amd64** x86-64 PCs (QEMU
  compiled to WebAssembly), on the same switches.
- **Networks**: any number of switched IPv4 LANs, up to 4 network cards
  per box, DHCP with fixed addresses, and routers that forward between
  networks, with routes set up for you.
- **Nix packages** from cache.nixos.org on any box (`nmap`, `tcpdump`,
  `openssh`, `python3`, `wireshark`, ...), downloaded once into a shared
  store in the browser.
- **Docker / OCI images as boxes** (`image: nginx:alpine`), pulled
  straight from the registry by the page, or **built from a Dockerfile**
  in the page (`build:`), `RUN` steps online, each step cached like
  pulled layers.
- **GUI apps** such as Wireshark and xterm, opening as windows on the page,
  with **Vulkan** through the browser's WebGPU.
- **Web browser windows** per box: a page loads as if a browser ran in
  that box (its address, routes and names), drawn by your own browser,
  so nothing heavy runs in the box.
- **Your real network, optionally**: with a small helper running on your
  computer, boxes can reach your LAN, and ports on your computer can
  forward into the range.
- **Boxes on your computer, optionally**: with the same helper, container
  image boxes run as real containers at native speed (heavy amd64
  services such as a JVM answer in seconds), still on the range's
  networks with the in-browser boxes. In your Docker if you have one, or
  in the helper's own small VM: nothing to install, no admin rights.
- **CTF mode**: a `ctf:` section makes the range a set of challenges, with
  a Challenges window where players submit flags (checked in the page,
  stored as SHA-256 hashes), hints, unlocks and a score.
- **Importers** for other CTF and range formats: CTFd/ctfcli, kCTF, rCDS,
  OpenChallSpec, docker-compose, KYPO/CyberRangeCZ, Vagrant, containerlab,
  plain Dockerfiles and CTFd exports, and a **challenge library** to pick
  ready-made challenges from public GitHub repositories in one click.
- Terminal windows per box (tabs, copy/paste, find, zoom), a status
  sidebar, and a Settings window with a form editor and a YAML editor.

The default range: two Alpine boxes, `attacker` (10.10.0.10, with `nmap`
and `tcpdump` from Nix) and `target` (10.10.0.20, serving a toy HTTP page
on port 80), each with its own colour-labelled terminal window, on one
switched LAN.

## Contents

- [Quick start](#quick-start)
- [Using the page](#using-the-page)
- [Range config](#range-config)
- [Boxes and architectures](#boxes-and-architectures)
- [Nix packages](#nix-packages)
- [Container images (Docker)](#container-images-docker)
- [GUI apps and Vulkan](#gui-apps-and-vulkan)
- [Host LAN and port forwards (local helper)](#host-lan-and-port-forwards-local-helper)
- [Boxes on your computer](#boxes-on-your-computer)
- [CTF mode](#ctf-mode)
- [Ansible provisioning](#ansible-provisioning)
- [Importing other formats](#importing-other-formats)
- [Building, deploying and testing](#building-deploying-and-testing)
- [How it works](#how-it-works)
- [Known limitations](#known-limitations)
- [Licences](#licences)

## Quick start

```sh
nix run github:echap1/webrange      # serves http://localhost:8080/ (PORT=… to change)
```

Open the page in a browser with JSPI: Chrome/Edge 137+, Firefox 153+ or
Safari 27+. The default range boots in a few seconds. Change it with
**Settings**, and share it with **Copy range link**.

## Using the page

- **Sidebar** (left): a tab per box with its colour, address and state.
  The selected box shows its details and the live status of its Nix
  packages, with download progress. Right-click a box for its menu (new
  window or tab, copy an address, configure the box).
- **Terminal windows**: one per box, framed in its colour. Drag by the
  title bar, resize from the corner, double-click to maximize. Tabs: `+`
  opens a new login shell, `×` closes one. Menus (File, Edit, View, Box)
  and keys: Ctrl+Shift+T new tab, Ctrl+Shift+N new window, Ctrl+Shift+W
  close tab, Ctrl+Shift+C / Ctrl+Shift+V copy and paste, Ctrl+Shift+F find,
  Ctrl+Shift+K clear, Ctrl +/-/0 text size. Closing a window closes its
  terminals; the sidebar reopens it.
- **Uploading files**: drag files or folders from your computer onto a
  terminal. While you drag, the window shows where they'll go: the box,
  the shell's working directory and the user who'll own them. Dropping
  opens a list of the files with their sizes, marks one that would
  replace a file already there, and lets you change the directory
  (a missing one is made) before **Upload**. Files land owned by the
  shell's user; ELF binaries and `#!` scripts come out executable. The
  sidebar's **Upload…** button (and File > Upload Files… in a terminal)
  picks files instead, into the box's current terminal. Works for boxes
  in the browser and for boxes in Docker on your computer.
- **Web browser windows**: the sidebar's **Web browser** button (or New
  Web Browser in a box's menu) opens one for that box. Type an address
  as the box would (`10.10.0.20`, `target`, `target:8080/admin`) or pick
  a box from the start page. Every request the page makes (the page, its
  CSS, scripts and images, forms, `fetch`) goes out from that box over
  its own network, so servers see the box's address and the box's routes
  and `/etc/hosts` apply. It works like a small browser: tabs (`+` or
  Ctrl+Shift+T, close with × or Ctrl+Shift+W; links for a new window and
  `window.open` open a tab), Back, Forward, Reload, Ctrl+L for the
  address, zoom (Ctrl+= / Ctrl+- / Ctrl+0, kept per site), find in page
  (Ctrl+F, Enter / Shift+Enter, with a match count), view source (Ctrl+U,
  or type `view-source:` before an address), history (Ctrl+H or
  `about:history`, per box, searchable, and offered as the address bar
  fills in), and downloads (the file comes from the box and your browser
  saves it; Ctrl+J or `about:downloads` lists them). The keys work with
  the page focused too. Each box keeps its own cookies and history,
  across reloads of WebRange.
  `https://` and `wss://` work too: the box makes the TLS connection, and
  a padlock by the address shows the TLS version, the certificate's
  subject, and whether the box's CA certificates verify it (a range's
  self-signed certificates load anyway, with a warning sign).
- **Settings** is a normal window on the desktop, not a modal: drag it,
  resize it, maximize it, and keep using the terminals while it's open.
  It edits a draft of the range, in four sections:
  - **Boxes**: every box setting the config file has: add/remove, name,
    colour, network cards and addresses, router on/off, container image
    with its command, environment variables and platform, CPU
    architecture, base system, memory (presets or any 64 to 4096 MiB),
    Nix packages (a search-as-you-type picker with versions and closure
    sizes), startup script.
  - **Networks**: add/remove, subnets, host LAN per network, and **Your
    computer**: the local helper's address and status, and port forwards
    (see [Host LAN and port forwards](#host-lan-and-port-forwards-local-helper)).
  - **Config file**: the whole range as YAML in a CodeMirror editor,
    two-way synced with the form, comments kept, errors and typos marked
    inline by line. Open or download a `.yaml`. **Reference** shows every
    key with its meaning, plus ready-to-copy example boxes (container
    image, image command, x86-64, GUI apps, router). The forms and the
    file cover the same settings, so either can do anything.
  - **Storage**: where the Nix store and container images live, asking
    the browser to keep them, clearing them.

  Package-only changes apply to the running boxes. Anything else restarts
  the range in the page (downloads are kept). Escape closes Settings, and
  asks before throwing away unapplied edits.
- **Copy range link** copies a URL that rebuilds the current range. The
  address bar always holds the current range too.
- **`window.webrange`** in the browser console exposes the live switches
  and boxes, e.g.
  `await webrange.boxes.get("target").vm.exec("sh", ["-c", "ip a"], { user: "root" })`.

## Range config

A range is one YAML file. The default:

```yaml
v: 1

# Each network is one switched LAN. Boxes on it get their address by
# DHCP from the network's bridge, which takes the last usable address.
networks:
  - name: lan
    subnet: 10.10.0.0/24

boxes:
  - name: attacker
    distro: alpine
    arch: arm64         # or amd64: an x86-64 PC under QEMU (slower to boot and run)
    color: "#d9480f"    # quote colours: a bare # starts a comment
    nics:               # eth0, eth1, ...: up to 4, one per network
      - net: lan
        ip: 10.10.0.10
    packages:           # Nix packages, built for the box's arch
      - nmap
      - tcpdump
    init: echo 'attacker ready'   # runs as root once the network is up

  - name: target
    distro: alpine
    color: "#1971c2"
    nics:
      - net: lan
        ip: 10.10.0.20
    init: |
      # a toy web service on :80 (busybox nc)
      ...
```

### Settings reference

Top level:

| Key | Required | Meaning |
| --- | --- | --- |
| `v` | | Config version, `1`. |
| `networks` | | List of networks (below). |
| `boxes` | yes | List of boxes (below). |
| `forwards` | | Port forwards from your computer into the range: a list of `{ port, box, to }`. Needs the local helper; see [Host LAN and port forwards](#host-lan-and-port-forwards-local-helper). |
| `helper` | `ws://127.0.0.1:7655` | Where the local helper listens. |
| `ctf` | | Makes the range a CTF: `title`, `description` and `challenges`. See [CTF mode](#ctf-mode). |

Each network:

| Key | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Lowercase letters, digits and dashes. |
| `subnet` | yes | IPv4 CIDR from /8 to /29, e.g. `10.10.0.0/24`. The second-to-last address (`.254` in a /24) is the network's own bridge and DHCP server; boxes can use the rest. |
| `hostLan` | | `true`, or a list of CIDRs: every box on this network reaches your computer's LAN through the local helper. See [Host LAN](#host-lan-and-port-forwards-local-helper). |

Each box:

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | (required) | Hostname: lowercase letters, digits and dashes. Every box can reach every other box by name (`/etc/hosts`). |
| `distro` | `alpine` | Base system: Alpine's musl and busybox, without `apk` (packages come from Nix). Alpine is the only one. |
| `arch` | `arm64` | `arm64` (also `aarch64`) or `amd64` (also `x86_64`, `x86`). See [Boxes and architectures](#boxes-and-architectures). |
| `color` | | Window and label colour, a **quoted** `"#rrggbb"`. |
| `memoryMiB` | `256` | Guest RAM, 64 to 4096. |
| `nics` | | Network cards, `eth0`, `eth1`, ... in order: a list of `{ net, ip }`, at most 4, one per network. A box with no cards has no network. |
| `router` | `true` with 2+ cards | Whether the box forwards packets between its networks. |
| `packages` | | Nix packages: `name`, `name@version` or `/nix/store/<hash>-name`. |
| `files` | | Files written into the box at boot: a list of `{ path, content \| base64 \| url, mode, owner }`. See [Files](#files). |
| `init` | | Shell script run as root once the network is up. Packages are already linked and `files` written, so it can use them. |
| `image` | | Run a container image as the box, e.g. `nginx:alpine` or `ghcr.io/owner/name:tag`. See [Container images](#container-images-docker). |
| `env` | | Image boxes: environment variables for the image's command, terminals and `init` (like `docker run -e`). |
| `command` | | Image boxes: replaces the image's `CMD` (its `ENTRYPOINT` stays). A list of arguments, or a string run with `sh -c`. |
| `platform` | the box's arch | Image boxes: which platform of a multi-platform image to run, e.g. `amd64`, `linux/arm/v7`. |
| `build` | | Instead of `image`: build the box's image from a Dockerfile, `{ dockerfile, context, args, target }`. See [Building from a Dockerfile](#building-from-a-dockerfile). |
| `hostLan` | its networks' | `true`, `false` or a list of CIDRs: whether this box reaches your computer's LAN (through the local helper). Wins over its networks' `hostLan`. |

Unknown keys are warnings (with a "did you mean" hint), never errors.
Duplicate names, duplicate addresses and addresses outside a subnet are
errors, marked on their line in the config editor.

By default there is no outside network: boxes reach each other, not your
LAN or the internet. Nix packages and images are downloaded by the page,
not by the boxes (and a Dockerfile build's `RUN` steps run in a builder
box of their own, not in the range). To let boxes reach your own network, see
[Host LAN and port forwards](#host-lan-and-port-forwards-local-helper).

### Files

`files:` puts files on a box's file system at boot, after its packages
are linked and before anything runs: an image box's command and the
`init` script both see them. In an image box they go inside the image.

```yaml
boxes:
  - name: web
    files:
      - path: /etc/motd                 # absolute; missing directories are made
        content: |
          Authorised users only.
      - path: /home/user/bin/hello
        mode: "755"                     # octal, default 644
        owner: user                     # user or user:group, default root
        content: |
          #!/bin/sh
          echo hello from $(hostname)
      - path: /opt/blob.bin
        base64: AAEC/w==                # binary files: the bytes as base64 (line breaks ignored)
      - path: /opt/linpeas.sh
        url: https://github.com/peass-ng/PEASS-ng/releases/latest/download/linpeas.sh   # downloaded at boot
        mode: "755"
```

| Key | Default | Meaning |
| --- | --- | --- |
| `path` | (required) | Absolute path. An existing file there is replaced (a symlink is replaced, not followed); symlinked parent directories are followed inside the box's own root. |
| `content` | | The file's text. |
| `base64` | | Instead of `content`: the file's bytes as base64, for binary files. With none of the three, the file is empty. |
| `url` | | Instead of `content`: an http(s) address the page downloads the file from when the box boots (once per page; a restart reuses it), so a big file stays out of the range link. The server must let other sites fetch it (CORS), as GitHub's raw files and release downloads do; a GitHub host the site's registry proxy relays is tried through it if the direct request can't be made. A file that can't be downloaded fails its box, saying why. |
| `mode` | `644` | Permissions in octal, e.g. `"755"`. |
| `owner` | `root` | `user` or `user:group`, names or numbers, looked up in the box's own `/etc/passwd` and `/etc/group` (the image's, in an image box). A user alone gets their own group. |

In Settings, each box's **Files** list edits the same keys: type the text,
or **Upload…** a file from your computer (text files become `content`,
anything else `base64`), or pick **Web address** for `url`. A file's
base64 (over 1 KB) or text (over 16 KB) stays folded away until you ask
to see it. Files travel in the range link like everything
else, so keep them small (or give a `url`): a link with a big file in it gets long. Binary
files ride in the link as raw bytes rather than base64 (see [Links](#links)).

### Example: two subnets and a router

Boxes on different networks reach each other through any box that has a
card on both. Every box gets static routes to the networks it isn't on.

```yaml
v: 1
networks:
  - name: dmz
    subnet: 10.0.1.0/24
  - name: internal
    subnet: 10.0.2.0/24
boxes:
  - name: attacker
    color: "#d9480f"
    nics: [{ net: dmz, ip: 10.0.1.10 }]
    packages: [nmap]
  - name: gw                      # on both networks: forwards between them
    color: "#2f9e44"
    nics:
      - { net: dmz, ip: 10.0.1.1 }
      - { net: internal, ip: 10.0.2.1 }
    # router: false               # make it a pure jump host instead
  - name: db
    color: "#1971c2"
    nics: [{ net: internal, ip: 10.0.2.10 }]
```

### Example: an SSH server with password login

Nix's OpenSSH `sshd` isn't linked to libcrypt, so without PAM it only
understands old DES password hashes. For normal SHA-512 hashes, turn on
`UsePAM` and point it at the `pam_unix` that comes with openssh's closure:

```yaml
  - name: jump
    color: "#2f9e44"
    nics: [{ net: lan, ip: 10.10.0.5 }]
    packages: [openssh]
    init: |
      adduser -S -D -H -h /var/empty -s /sbin/nologin sshd 2>/dev/null
      mkdir -p /etc/ssh /var/empty /etc/pam.d
      ssh-keygen -A
      pam=$(ls -d /nix/store/*-linux-pam-*/lib/security | head -n1)
      for t in auth account password session; do
        echo "$t required $pam/pam_unix.so"
      done > /etc/pam.d/sshd
      # pam_unix looks for its helper where NixOS puts it
      mkdir -p /run/wrappers/bin
      ln -sf "$pam/../../bin/unix_chkpwd" /run/wrappers/bin/unix_chkpwd
      cat > /etc/ssh/sshd_config <<'END'
      PermitRootLogin yes
      PasswordAuthentication yes
      KbdInteractiveAuthentication no
      UsePAM yes
      Subsystem sftp internal-sftp
      END
      echo 'root:webrange' | chpasswd -c sha512
      # sshd wants an absolute path
      "$(readlink -f /usr/local/bin/sshd)" -f /etc/ssh/sshd_config -E /var/log/sshd.log
```

Then `ssh root@jump` from any box with `openssh` (password `webrange`).

### Links

The config text, comments included, is the URL fragment:
whichever is shortest of `#x=base64url(lzma(container))`,
`#z=base64url(deflate-raw(container))` and `#c=base64url(deflate-raw(YAML))`.
The container is the YAML with each binary file's base64 block taken out
and its bytes carried raw beside it, since compressors do much better on
raw bytes than on their base64. LZMA (the `.lzma` format `xz` and 7-Zip
read, via lzma1, about 13 KB gzipped in the page) wins on anything big;
deflate's smaller header wins on short configs, so the default range's
link is still `#c=`. Measured by `scripts/link.mjs`: a 300 KB binary file
goes from 182 KiB of link to 121 KiB, a 43 KB text file from 23 to 21 KiB.
Whichever it is, the link opens to exactly the text you wrote. Older
`#c=`, `#z=` and `#r=` (JSON) links still open.
A missing or broken fragment opens the default range. Links get long with
long scripts; they're still only a URL.

## Boxes and architectures

| | `arch: arm64` (default) | `arch: amd64` |
| --- | --- | --- |
| Engine | [unkernel](https://github.com/pithings/unkernel): Linux compiled to WebAssembly | [qemu-wasm](https://github.com/ktock/qemu-wasm) (as [Trynix](https://github.com/fzakaria/trynix) builds it) emulating an x86-64 PC |
| Userland | aarch64 Alpine | x86_64 Alpine of the same release |
| Boot | a second or two | about a minute (BIOS, kernel, modules) |
| Speed | fast | several times slower |
| Nix packages | aarch64-linux | x86_64-linux |
| GUI apps, Vulkan | yes | not yet (no display device) |
| Needs | JSPI | JSPI and a cross-origin isolated page |

Both kinds sit on the same switches, take the same config keys, and open
the same terminal windows. amd64 boxes are for things that must be x86
from the kernel up; to just run an x86 program, an arm64 box can run it
through qemu-user (below), which boots much faster. An x86-64-only
container image gets an amd64 box unless the box says `arch: arm64`: it
boots a minute or two later, but serves several times faster.

## Nix packages

`packages` takes names (`nmap`), pinned versions (`python3@3.12.4`) or
store paths. They're built for the box's architecture, fetched by the page
from cache.nixos.org with signature and hash checks, and linked into
`/usr/local/bin`. Every box shares one store in the browser's private
storage (OPFS), so a package downloads once per browser, and a reload
downloads nothing. In a private window, or where site storage is blocked
or full, the store lives in memory for that page load; the status bar
says which.

The Settings picker searches the same index as trynix.dev
(nixpkgs-multiverse, live from nixmultiverse.com): pinned names first,
versions per package with closure sizes, and versions with no build for
the box's arch struck out. If the index can't be reached, the names the
site pins still come up.

Nix is the only package manager in a box: the Alpine base has no `apk`,
and a command that isn't there is just "not found" (unkernel's image
would otherwise install a package for any unknown command). Add what a
box needs to its `packages`. Foreign binaries (x86_64 on an arm64 box)
run through the box's `qemu-user` package, if it has one; container
image boxes keep whatever package manager their image ships, and get
their `packages` too, also when they run in Docker on your computer.

## Container images (Docker)

```yaml
  - name: web
    image: nginx:alpine                    # Docker Hub by default
    nics: [{ net: lan, ip: 10.10.0.30 }]

  - name: db
    image: mariadb:11
    memoryMiB: 512
    env:
      MARIADB_ROOT_PASSWORD: secret
    nics: [{ net: lan, ip: 10.10.0.31 }]

  - name: tool
    image: busybox
    command: "httpd -f -p 8080"            # instead of the image's CMD
    nics: [{ net: lan, ip: 10.10.0.32 }]
```

- **What runs:** the image's `ENTRYPOINT` + `CMD` (or `command`) as the
  box's service, as the image's `USER`, in its `WORKDIR`, with its `ENV`
  plus `env`. Its output goes to `/var/log/webrange-image.log` outside the
  image. Terminals open inside the image (its bash or sh). The `init`
  script and Nix packages work too (packages land in the image's
  `/usr/local/bin`). Networking, names and routes are the box's.
- **Registries:** Docker Hub, ghcr.io, quay.io, ECR Public, MCR, GCR and
  Artifact Registry, GitLab, registry.k8s.io, Elastic, NVIDIA and
  lscr.io, by tag or `@sha256:` digest. **Public images only**: there is
  no registry login yet.
- **Pulling:** the page pulls the image itself and checks every
  manifest, config and layer against its digest. Layers are kept once,
  decompressed, in OPFS, and a pulled tag is pinned, so a reload asks the
  registry nothing (Settings → Storage looks tags up again). Registries
  send no CORS headers, so the page pulls through a small pass-through
  proxy: `nix run` and `scripts/serve.mjs` serve one at `/_registry/`.
  See [Deploying](#deploy) for static hosts.
- **Architectures:** a box without `arch` runs the image's **arm64**
  build natively on arm64. An image with **only an amd64 build** (or
  `platform: amd64`) makes it an **amd64** box instead, a whole x86 machine
  on the QEMU engine: it boots a minute or two later, but the image's
  programs run far faster than under qemu-user (WordPress pages in 0.13 s
  rather than 3 s; new processes about 20 times faster). `arch: arm64`
  keeps such an image on arm64 under **qemu-user** (up sooner, slower);
  other machines' images (386, arm/v7, riscv64) always run that way.

### Building from a Dockerfile

Instead of `image:`, a box can build its image from a Dockerfile, in the
page, the way `docker build` does:

```yaml
  - name: app
    build:
      dockerfile: |
        FROM python:3.12-alpine
        RUN pip install flask
        COPY app.py /app/
        WORKDIR /app
        CMD ["python", "app.py"]
      context:                           # the build context: what COPY and ADD take
        - path: app.py
          content: |
            from flask import Flask
            ...
      args: { FLASK_VERSION: "3.1" }     # like --build-arg (optional)
      target: release                    # like --target (optional; default the last stage)
    nics: [{ net: lan, ip: 10.10.0.40 }]
```

The built image then runs like a pulled one: its `CMD` / `ENTRYPOINT` as
the box's service, as its `USER`, in its `WORKDIR`, and `env`, `command`,
`platform`, `files`, packages and `init` work the same. Settings > Boxes
edits the Dockerfile, its context files (text or uploaded), build args and
target. Importers turn the Dockerfiles they find (compose `build:`,
`image: .` challenges, a lone Dockerfile) into `build:`.

- **What it does:** every instruction. Multi-stage builds (`FROM ... AS`,
  `COPY --from=` a stage or an image, `--target`), `ARG` (global ones in
  `FROM`, build args, `TARGETARCH` and the other platform args), `ENV`,
  `RUN` (shell and exec form, heredocs), `COPY` and `ADD` from the context
  (files, directories, globs, `--chown`, `--chmod`, `COPY <<EOF`), `ADD`
  of local archives (unpacked) and of URLs, `WORKDIR`, `USER`, `SHELL`,
  `CMD`, `ENTRYPOINT`, `EXPOSE`, `LABEL`, `VOLUME`, `STOPSIGNAL`, parser
  directives (`# escape=`) and line continuations.
- **Where it runs:** in a builder box: an arm64 box of its own (not in
  the range), booted for the build and stopped after it. Each step that
  changes files (`RUN`, `COPY`, `ADD`, `WORKDIR`) runs in an overlay over
  the image so far; what it changed becomes the step's layer, with
  Docker's whiteouts for deleted files (`nix/enter/ovltar.c`). Images for
  other machines (an amd64-only base) run their `RUN` steps through
  qemu-user, as image boxes do. The sidebar shows the step it's on and the
  last lines of its output; the whole log is in the box at
  `/var/log/webrange-build.log`.
- **The internet:** `RUN` steps reach it through the site's **build
  egress**, a WebSocket that `nix run` and `scripts/serve.mjs` serve at
  `/_egress` (`scripts/egress.mjs`), named by `<meta
  name="webrange-build-egress">` in `index.html`. The builder's DNS is
  answered in the page with placeholder addresses, and a connection to
  one goes out by name, so the server resolves it (or hands it to its
  `HTTPS_PROXY`). It only connects to public addresses
  (`WEBRANGE_EGRESS_ALLOW_PRIVATE=1` allows your LAN too), only for pages
  from its own origin, and `WEBRANGE_EGRESS=0` turns it off. Range boxes
  never use it.
- **The cache:** each step has an id, the hash of the step before it and
  what the step does (its command and environment, or the files it copies,
  by content). A step whose id was built before isn't run again: its
  layer, kept in OPFS beside pulled layers, is reused. So a range builds
  once, a reload boots it with no builder at all, and a change in the
  Dockerfile reruns it from the changed step on, the way `docker build`
  reuses its layer cache. Settings > Storage > Clear images clears it.

## GUI apps and Vulkan

Add a GUI program to an arm64 box's packages and run it from its
terminal: it opens as a window on the page, framed in the box's colour.

```yaml
  - name: analyst
    memoryMiB: 1536          # Wireshark needs it
    nics: [{ net: lan, ip: 10.10.0.40 }]
    packages:
      - wireshark
      - xterm
      - xwayland-satellite   # only for X11 apps such as xterm
```

- **Wayland apps** (Qt, GTK, SDL) work out of the box. Qt and SDL apps get
  our title bar; GTK apps draw their own. Move with the title bar or
  Alt+drag; dialogs open over their window; × asks the app to close.
- **X11 apps** need `xwayland-satellite` in the box's packages; it starts
  on `:0` when the first X client connects.
- Every login shell has the display variables set
  (`/etc/profile.d/webrange-gui.sh`), and every box has DejaVu fonts. A
  shell from `exec()` doesn't read `/etc/profile`: source that file first.
- A box's terminals log in as its user (`user`, uid 1000), who owns the
  display session. **Live capture in Wireshark needs root**: run
  `sudo -i` first, then `wireshark` (a root login shell has the display
  too; plain `sudo wireshark` drops the display variables). Opening a
  capture file works as `user`.
- An idle box pays nothing: the display relay only connects when the first
  app does.
- **Vulkan**: where the browser has WebGPU (a real GPU, or a software
  adapter such as SwiftShader), programs see a Vulkan 1.2 device,
  "kwvk (WebGPU)", whose calls run on the page's WebGPU, and frames go to
  the window GPU to GPU. x86_64 programs under qemu-user get it too.
  **Without WebGPU, apps still work**: they find no Vulkan device and draw
  on the CPU.
- GUI apps run on **arm64 boxes** (image boxes included) and on **boxes
  on your computer** (any amd64 or arm64 image, see
  [below](#boxes-on-your-computer-docker)). In-browser `arch: amd64`
  boxes have no display path yet.
- Expect it to be slow to start: Wireshark is about 400 MB to download
  the first time (once per browser), every pixel is drawn by an emulated
  CPU, and `dumpcap` takes a few seconds to start capturing.

## CTF mode

A config with a `ctf:` section is a CTF: the page opens a **Challenges**
window beside the terminals, and the top bar's **Challenges** button shows
the score and opens it again. Each challenge has its task, the box it runs
on (with buttons for a terminal or web browser there), hints shown one at
a time, and a box for its flag. Challenges with `requires:` stay locked
until those are solved. **Settings > CTF** edits all of it.

```yaml
ctf:
  title: Two-subnet pivot
  description: Get from the attacker box to the database.
  challenges:
    - name: Open ports
      category: recon
      points: 100
      description: Something on target answers on an odd port.
      box: target
      connection: nc target 4444
      flags:
        - sha256:7644d4744c3ae2e47564e493f15496d84c90ddf870e564882596de965c7d062c   # flag{x}
      hints: [Scan every port.]
    - name: Root
      points: 200
      requires: [Open ports]
      flags: ["regex:flag\\{root_[0-9a-f]{8}\\}"]
      caseInsensitive: true
```

Each challenge:

| Key | Meaning |
| --- | --- |
| `name` | Unique; `requires` refers to it. |
| `category`, `points`, `description` | Shown to players. |
| `box`, `connection` | Where it runs and how to reach it. |
| `flags` | Accepted answers: `sha256:<hex>` (the SHA-256 of the flag, what Settings stores when you add one: `printf %s 'flag{x}' \| sha256sum`), `regex:<pattern>` (must match the whole answer), or the flag in plain text. |
| `caseInsensitive` | Any letter case; a `sha256:` flag is then the hash of the lowercase flag. |
| `hints` | Shown one at a time on request. |
| `requires` | Challenges to solve first. |

There is no server: flags are checked in the page, and progress (solved
challenges, hints shown) is kept in the player's browser, per range.
Hashing keeps flags out of the link's plain text, but the boxes hold the
flags they serve, so a player who reads the config's `files:` and `init:`
can find them. It's for training and practice, not for a scored
competition between strangers.

## Ansible provisioning

A range can set its boxes up with an Ansible playbook as they boot, the
way KYPO and Vagrant ranges provision their machines. The `ansible:`
section holds the project (the playbook and everything beside it: roles,
templates, files, `group_vars`, `host_vars`, `ansible.cfg`), inventory
groups, extra vars and an optional limit. **Settings > Ansible** edits all
of it, and **Add folder…** there takes a whole project folder at once.

```yaml
ansible:
  playbook: site.yml          # default: site.yml, playbook.yml or main.yml
  files:
    - path: site.yml
      content: |
        - hosts: web
          roles: [motd]
    - path: roles/motd/tasks/main.yml
      content: |
        - ansible.builtin.copy:
            dest: /etc/motd
            content: "{{ greeting }} on {{ inventory_hostname }}\n"
  groups:
    web: [web1, web2]         # members are boxes or other groups
  vars:
    greeting: hello           # extra vars (-e)
  # limit: all:!attacker      # only these boxes run it
```

How it runs:

- **On each box, as root, with connection local.** There is no SSH and no
  controller box: every box a play targets fetches Ansible from Nix (the
  `ansible` package, ansible-core with the community collections, about
  140 MB to download once per browser) and runs `ansible-playbook --limit
  <box>` against the whole range's inventory, all boxes at the same time.
  Image boxes run it inside their image (it needs a `/bin/sh` there).
- **The inventory is the range**: every box, with `ansible_host` its
  first address; the `groups:` (a member that's a group becomes a child);
  and a group per network, named after it with dashes as `_`
  (`dmz-net` is `dmz_net`). Boxes no play targets don't fetch Ansible.
- **When**: after the box's packages and files, before an image's command
  and the startup script (`init`), so those can use what the play set up.
- **Output** goes to `/var/log/webrange-ansible.log` in the box. The
  sidebar shows each box's run (running, done with the recap, or failed
  with the error); a failed run doesn't stop the box.

What to expect: boxes are Alpine without `apk` or a service manager, so
modules that install packages (`apt`, `yum`, `apk`, `package`) or manage
services (`systemd`, `service`) fail: give the box Nix packages and start
services in its startup script. Files, templates, users, `lineinfile`,
`command`, `shell` and the like work. Boxes have no internet, so
`ansible-galaxy` roles and collections must be in the project's `roles/`
(the community collections come with Ansible). Under emulation Ansible
takes about 20 s to start and 20–40 s a task, so a long playbook takes
minutes; the box is usable meanwhile. amd64 boxes can't run it yet: they
keep their packages in the emulator's memory, and Ansible is about 570 MB
unpacked.

## Importing other formats

**Settings > Config file > Import…** (files, or a `.zip` / `.tar` /
`.tar.gz`), **Import folder…**, or a drop on the config editor, turns
another format into a WebRange config. A folder or archive may hold many
challenges; they become one range. Flags are stored hashed, an `attacker`
box with `nmap`, `curl`, `netcat` (OpenBSD's; GNU netcat 0.7.1 doesn't
work on arm64) and `tcpdump` is added on every network
unless the source has one, challenge downloads go in its home folder, and
everything that couldn't carry over is listed above the editor and as
comments at the top of the config. Check it, then Apply.

**Browse challenges…** (beside Import, or from the CTF tab) does the same
for ready-made challenges on GitHub, without downloading anything
yourself. Pick a repository (Google CTF, Google's kCTF templates,
redpwnCTF 2021, TJCTF 2024, the CyberRangeCZ KYPO library, Vulhub, CTF Archives)
or paste any `owner/repo` or github.com folder link, and its challenge
folders are listed (any folder with a `challenge.yml`, compose file,
`topology.yml`, `Vagrantfile`, `*.clab.yml`, or else a `Dockerfile`), with
a filter, or folder by folder for repositories too big to list at once.
Click one and its folder is fetched and imported. The catalog is
`src/import/library.js`.

**Vulhub** is in the list too: hundreds of real vulnerable apps (Log4Shell,
Struts, Spring, Drupal, Redis...), one docker-compose per CVE. Its catalog
comes from Vulhub's `environments.toml` on the raw host, so listing it
costs no API calls; filter by product, CVE or name, or pick a tag (RCE,
SQL Injection, Deserialization...). Click an environment to read its README
(the setup and the proof of concept, English or Chinese, with its
screenshots), then **Import** fetches the folder without the screenshots.
If GitHub's allowance is spent, the compose file and README still come from
the raw host. Most Vulhub images are amd64 only.

### The README window

An imported challenge keeps its README: the shallowest `README.md` (or
`README`, `README.txt`) among the imported files becomes the config's
`readme:` key, and the range opens with a **README** window beside the
terminals (below the Challenges window in a CTF), so a Vulhub
environment's walkthrough stays at hand while you exploit it. The top
bar's README button hides and shows it. Imports from GitHub rewrite the
README's relative pictures to the raw host and its other relative links to
GitHub, so Vulhub's screenshots show although they aren't downloaded. A
folder of several challenges gets each README under its folder's heading.
Write or edit it in **Settings > README** (with a preview); README changes
apply without restarting the range. It is Markdown (headings, lists, code,
tables, links and `https` pictures), built as DOM nodes, never parsed as
HTML. It travels in the link, so it is capped at 64 KB.

Listing a repository is one GitHub API call; files come from
`raw.githubusercontent.com`, which isn't counted. Both send CORS headers,
so the page asks GitHub directly, and each visitor has their own
allowance (60 listings an hour; a GitHub token, kept in the browser and
sent only to GitHub, raises it to 5,000). When GitHub can't be reached
directly or the allowance is spent, requests go through the registry
proxy, which relays `api.github.com`, `raw.githubusercontent.com` and
`codeload.github.com` too.

| Format | Files | What carries over |
| --- | --- | --- |
| CTFd / ctfcli | `challenge.yml` | Name, category, description, value, static and regex flags (case-insensitive), hints, requirements, files, `connection_info`; `image: .` builds from the Dockerfile beside it, a registry image runs as it is, a `docker-compose.yml` beside it is imported. |
| CTFd export | the admin export `.zip` (`db/*.json`, `uploads/`) | Every challenge, flag, hint, requirement and file, and the CTF's name. Not the services behind them. |
| rCDS (redpwn) | `challenge.yaml` with `containers` / `expose` / `provide` | Containers (build or image, env, memory), the exposed port as the connection (also in place of `{{ nc }}` in the description), flag (string, `file:` or `regex:`), provided files. |
| OpenChallSpec | `challenge.yml` with `spec: 0.0.1` | Title, categories, flags (text and regex), hints, score, `service` or `deployment` containers, downloads, `unlocked_by`. |
| kCTF | `challenge.yaml` + `challenge/Dockerfile`, `challenge/flag` | The chroot stage built as the box, the challenge on port 1337 through `socat` instead of nsjail, the flag. |
| docker-compose | `docker-compose.yml`, `compose.yaml` | Services (image or build, command, entrypoint, environment, memory, platform, bind-mounted files), networks with their `ipam` subnets, fixed `ipv4_address`es. |
| KYPO / CyberRangeCZ | `topology.yml`, `training.json`, `provisioning/` | Hosts, routers, networks, addresses; training levels as challenges in order, with answers, hints and scores, info levels in the description; `provisioning/` as the [Ansible](#ansible-provisioning) project, with KYPO's `hosts`, `routers` and topology groups. |
| Vagrant | `Vagrantfile` | Machines, hostnames, `private_network` addresses, memory, `shell` provisioners as startup scripts (package installs as Nix packages), `ansible` / `ansible_local` provisioners as the [Ansible](#ansible-provisioning) project (playbook, `groups`, `extra_vars`, the machines that run it as `limit`). |
| containerlab | `*.clab.yml` | Nodes, each link as a two-box network, addresses from `ip addr add` in `exec`, other `exec` commands, images of `linux` nodes. |
| Dockerfile | `Dockerfile` | One box (below). |

**Dockerfiles** are built for real: the box gets a `build:` with the
Dockerfile and the context files its `COPY` and `ADD` steps take (less
what `.dockerignore` leaves out), and compose's build `args` and `target`
(see [Building from a Dockerfile](#building-from-a-dockerfile)).

**CTF jails.** redpwn's `pwn.red/jail` (also published as `redpwn/jail`)
is built and run as written, nsjail and all: the challenge is sandboxed as
on the real CTF (`/app/run` in `/app` inside `/srv`, as uid 1000, with the
jail's time, memory, process and syscall limits; its proof of work is
turned off with `JAIL_POW: 0`, since its solver comes from the internet).
The jail is amd64-only, so these boxes are amd64. nsjail makes namespaces
and cgroups of its own, and each place a box runs gives it what Docker
gives it with `--privileged`:

- an amd64 box in the page runs the image's command in a mount namespace
  whose root is the image itself (not a chroot, which can't make user
  namespaces) and in a cgroup with its own cgroup namespace;
- a box on your computer (your Docker or the helper's VM) is a privileged
  container, as the jail's own instructions ask (update and restart the
  helper if it says it's too old);
- an arm64 box (`arch: arm64`: the jail through qemu-user, which can't
  emulate nsjail's namespaces) runs the challenge without the sandbox:
  `socat` on the jail's port, `/app/run` in `/app` inside `/srv` as uid
  1000, with the `JAIL_ENV_` variables.

The jail's root is read-only once it starts (`JAIL_READ_ONLY`, as in
Docker), so files you upload to such a box later can't land in it.

kCTF's nsjail image is still run without its jail: the box runs the
system it jails (the stage or image copied under `/chroot`), with `socat`
on the challenge's port running the command after nsjail's `--`. When
that system is an image plus a few files, nothing is built: the image is
the box's image and the files its files; when it needs `RUN` steps, the
Dockerfile is built without the jail stage. kCTF's proof of work and
limits are left out.

The box's machine follows the challenge: an x86-64 binary among the files
a Dockerfile copies (a CTF's prebuilt challenge), or `FROM
--platform=linux/amd64`, makes it `platform: amd64`, so it runs on an
amd64 box (a whole x86 PC under QEMU: a minute or two to boot, then each
connection's process starts far faster than under qemu-user). x86-64
programs handed out to the player (a rev challenge's binary) run on the
arm64 attacker box too: it gets `qemu-user` and the x86-64 glibc and
libstdc++ (`glibc-x86_64`, `gcc-lib-x86_64`), so `./chall` just works.

What none of them get: Windows machines (KYPO, Vagrant and Ludus images),
per-player flags generated at deploy time (KYPO variant answers, CTFd
instancers), Puppet/Chef/Salt provisioning, dynamic scoring, hint
costs, attempt limits, team play and a shared scoreboard (there's no
server), and network operating systems (containerlab's SR Linux, cEOS).

## Host LAN and port forwards (local helper)

A web page can't open network connections of its own, so a range is
sealed off from your real network. The **local helper** is an optional
little program you run on your computer that opens them for the page,
the way websockify does for VNC. It comes as one file per OS, with
nothing else to install, from the
[`engine-v1` release](https://github.com/echap1/webrange/releases/tag/engine-v1)
(`webrange-helper-linux-x64`, `-linux-arm64`, `-darwin-arm64`,
`-darwin-x64`, `-windows-x64.exe`), or runs from the source with Node 18+
and no dependencies:

```sh
nix run github:echap1/webrange#helper     # or: node helper/webrange-helper.mjs

# macOS (Apple silicon), one file; curl doesn't mark it as downloaded, so
# Gatekeeper doesn't stop it (a browser download needs System Settings >
# Privacy & Security > Open Anyway the first time):
curl -LO https://github.com/echap1/webrange/releases/download/engine-v1/webrange-helper-darwin-arm64
chmod +x webrange-helper-darwin-arm64 && ./webrange-helper-darwin-arm64
```

It listens on `ws://127.0.0.1:7655` (`--port` to change, then set
`helper:` in the config). WebRange only connects to it when the range
uses one of the two features below, and nothing changes when it isn't
running. The sidebar shows whether it's connected, and **Settings >
Networks > Your computer** shows what it allows.

**Host LAN**: boxes reach your computer's network.

```yaml
networks:
  - name: lan
    subnet: 10.10.0.0/24
    hostLan: true              # every box on lan reaches your LAN
boxes:
  - name: scanner
    hostLan: [192.168.1.0/24]  # per box: true, false, or CIDRs; wins over its networks'
```

`true` means the IPv4 networks your computer is on (the helper reports
them); a list names CIDRs, or single addresses. The network's bridge, the
boxes' default gateway, then acts as a NAT router to those addresses: a
box connects to `192.168.1.20:22` and the helper makes that connection
from your computer. TCP and UDP work, and so does ping (through your
system's `ping`). Port scans behave: an open port answers, a closed one
refuses, and a silent one stays silent, so `nmap -sT` and `-sS` give the
same answers they would from your computer (ping-based host discovery
only sees hosts that answer ping; use `-Pn`). Addresses inside the
range's own networks always stay in the range; if your LAN overlaps one,
Settings and the sidebar warn you, and changing the range's subnet fixes
it. No inbound connections: the far side only sees your computer.

**Port forwards**: your computer reaches into the range.

```yaml
forwards:
  - port: 2222      # 127.0.0.1:2222 on your computer...
    box: target     # ...comes out of this box...
    to: 22          # ...to its port 22 (or host:port it can reach: 10.10.0.30:80, db:5432)
```

Then `ssh -p 2222 user@localhost` logs in to `target`. Forwards listen on
127.0.0.1 only, so only programs on your computer can use them.

**Safety.** The helper only accepts pages from local origins
(`http://localhost:*`, `http://127.0.0.1:*`); for a deployed copy, start
it with `--origin https://your.site`. Browsers send a page's origin with
every WebSocket and pages can't fake it, so other sites can't use it. It
only connects to your computer's own subnets unless you add more with
`--allow CIDR` (`--allow any` for everywhere, e.g. with
`hostLan: [0.0.0.0/0]` to give boxes the internet; `--only` drops the
default subnets). Chrome may ask to allow a deployed page to reach
"apps on this device" (Local Network Access); that is the page asking
for the helper.

## Boxes on your computer

Container image boxes (`image:` or `build:`) normally run in the page: an
arm64 box, or an emulated x86-64 PC for amd64-only images. That needs
nothing installed, but emulation is slow: a JVM (Solr, Tomcat) or a Python
web server under gunicorn can take minutes to answer, or never does. The
local helper can run those boxes as real containers on your computer
instead:

1. Run the helper (see [above](#host-lan-and-port-forwards-local-helper)).
2. In **Settings > Networks > Your computer**, set **Container boxes run**
   to **On your computer**, pick where (below), and restart the range.

**Where they run.** Under **On your computer**, Settings offers:

- **Automatic** (the default): your Docker when it is running, else the
  helper's VM.
- **Your Docker**: Docker Desktop, OrbStack, Colima, Rancher Desktop,
  Podman's Docker API or the Docker Engine; the helper finds it through
  `$DOCKER_HOST` or the usual sockets and says so when it starts.
- **The helper's VM**: a small Linux VM with Docker inside that the
  helper runs itself, for computers without Docker. No admin rights and
  nothing to install: the helper downloads it the first time a box needs
  it (about 100 MB, with progress on the box) and boots it with what the
  OS gives a normal user:

  | OS | Runs the VM with | amd64 images |
  |---|---|---|
  | macOS | Apple's Virtualization framework, through [vfkit](https://github.com/crc-org/vfkit) (downloaded too) | native on Intel; on Apple silicon Rosetta when installed (`softwareupdate --install-rosetta`), else QEMU in the VM (slower) |
  | Linux | QEMU: yours if installed, else a bundled one that runs on any distro. KVM when you can open `/dev/kvm` (most distros; on Debian and Ubuntu join the `kvm` group), else QEMU's software CPU | native on x86-64; QEMU in the VM on arm64 |
  | Windows | WSL2 when it is set up (the VM becomes a WSL distro, `webrange-engine`), else a bundled QEMU, fast when the Windows Hypervisor Platform feature is on | native |

  It boots in seconds with a hypervisor (about 25 s on QEMU's software
  CPU), keeps Docker's images and containers on its own disk between runs
  (sparse, up to `--vm-disk` GiB), and stops with the helper. It runs
  only Docker and `webrange-engine`, which guards the VM's Docker API
  with a token only the helper knows: other programs on your computer
  and web pages can't use it. The helper passes your `HTTPS_PROXY` and
  extra CA certificates (`NODE_EXTRA_CA_CERTS`) in for pulls. Options:
  `--vm-start` (boot it when the helper starts), `--vm-cpus`,
  `--vm-memory`, `--vm-disk`, `--vm-backend vfkit|qemu|wsl`, `--no-vm`.
  Downloads go in your cache directory (`~/.cache/webrange`,
  `~/Library/Caches/webrange`, `%LOCALAPPDATA%\webrange\cache`), the disk
  in `~/.local/share/webrange`, `~/.webrange` or `%LOCALAPPDATA%\webrange`;
  delete them to start over. How it is built: `engine/` and
  `.github/workflows/engine.yml`.

These choices belong to your browser, not to the range: a shared link runs
wherever whoever opens it chose. The sidebar's **Container boxes** line
shows it and links to the setting.

What changes, and what doesn't:

- **Images and builds** come from that Docker: `docker pull` (your
  machine's platform; `platform:` still picks one) and `docker build` with
  BuildKit (the `docker` CLI when it's installed, else the Engine's own
  builder; the helper's VM always has BuildKit). Docker's cache makes the
  second start instant.
- **Networks stay the range's.** Each range network with a local box gets
  a Docker bridge network with the same subnet, joined to the page's
  switch by a small agent container (the *pump*) that carries Ethernet
  frames both ways over the helper. In-browser and local boxes are on one
  LAN: same addresses, names, ARP, routing through router boxes on either
  side, host LAN through the switch, and Wireshark in a box sees it all.
  The Docker networks get no address on your computer's side, so they
  can't clash with your LAN and have no way out, like the range's own.
- **The box is the container**: the image's ENTRYPOINT and CMD (or
  `command:`), `env:`, `files:` (written in before it starts, owners
  looked up in the image), `init:` (run after it starts), its hostname
  and every box's name in `/etc/hosts`. A sidecar agent in the
  container's network namespace names its interfaces eth0, eth1, ... in
  the range's order and sets its routes.
- **Terminals** are `docker exec` shells (bash if the image has it), and
  **web browser windows** connect from inside the box (its sidecar), so
  `localhost` is the box.
- **Nix `packages:`** go on top of the image, built for the image's
  machine (`x86_64-linux` for an amd64 image): the page fetches and checks
  them as for any box, the helper keeps them in a Docker volume
  (`webrange-nix-store`, so each is sent once per computer), mounts it
  read-only at `/nix/store`, and links their programs into
  `/usr/local/bin`, all before the image's command starts. An image with
  a `/nix/store` of its own gets the paths copied into it instead.
  `docker volume rm webrange-nix-store` frees the space.
- **GUI apps** open as windows on the page, as for a box in the browser,
  but run at your computer's speed: add them to `packages:` (with
  `xwayland-satellite` for X11 apps) and run them from the box's
  terminal. The page puts wland's display relay (for the image's
  machine) in the container, with the display variables (`DISPLAY=:0`,
  `WAYLAND_DISPLAY`, ...) in its environment and the session owned by the
  image's user; the relay talks to the page through the box's sidecar
  (a unix socket in a volume they share, removed with the box). No
  Vulkan: apps draw on the CPU. Boxes with packages get DejaVu fonts too.
- **Not on local boxes**: Ansible (boxes the playbook targets
  stay in the browser), and `memoryMiB` (containers get what Docker
  allows). Plain boxes always run in the browser.
- **Cleanup**: everything the helper starts is labelled and removed when
  the page closes or reloads, and leftovers of a crashed helper are
  removed when it next starts.

**Safety.** The same origin rules as above decide which pages may use it,
and a page can only ask for what WebRange needs: it can't mount your
files, publish ports, run privileged containers or touch containers it
didn't start. `--no-docker` and `--no-vm` turn the two Dockers off. The agent containers
run `python:3.12-alpine` (`WEBRANGE_AGENT_IMAGE` to use another image
with Python 3 and busybox's `ip`) with the `NET_ADMIN` and `NET_RAW`
capabilities, for their network work only.

## Building, deploying and testing

Dependencies are pinned and fetched by Nix (`flake.nix` + `flake.lock`):
the unkernel SDK and kernel, the npm deps (tcpip.js, fzstd, xzwasm,
bundled with esbuild from `nix/deps/package-lock.json`), Trynix's Nix
client modules and qemu-wasm, wterm, wland, the Alpine images, and Node
and Chromium for development. There is no npm install step; `vendor/` is
built by Nix, not committed.

```sh
nix run github:echap1/webrange      # or `nix run` in a checkout: serves http://localhost:8080/
nix build                           # result/ is the deployable static site
nix build .#vendor -o vendor        # just the vendored deps, for serving the working tree
nix develop                         # dev shell: links vendor/ into the tree, sets CHROME and PLAYWRIGHT_CORE
node scripts/serve.mjs [root]       #   serve the working tree (PORT=… to change)
```

To bump a pinned file, change its version in `flake.nix`, set its `hash`
to `""`, run `nix build .#vendor`, and paste the hash Nix reports.

### Deploy

Copy `result/` to any static host that answers HTTP range requests (every
common one does).

- **Caching and compression**: the site build writes `file.br` beside every
  file brotli shrinks (unkernel.wasm goes from 13 MB to 3.9 MB), and
  `scripts/serve.mjs` sends it to browsers that take brotli, gzips other
  text, and answers every file with a content-hash ETag, so a reload is a
  round of 304s. Behind a reverse proxy (Caddy, nginx) nothing more is
  needed; don't add on-the-fly compression in front of it. Another static
  host should serve the `.br` files itself (Caddy's `file_server
  { precompressed br }`, nginx's `brotli_static on`).

- **amd64 boxes** need the page cross-origin isolated (QEMU's threads use
  SharedArrayBuffer): serve it with `Cross-Origin-Opener-Policy:
  same-origin` and `Cross-Origin-Embedder-Policy: require-corp`
  (`scripts/serve.mjs` does). On hosts that can't set headers, such as
  GitHub Pages, `coi-serviceworker.js` beside `index.html` adds them from a
  service worker (one extra reload on the first visit).
- **Image boxes** need the registry proxy. A static host has none, so run
  `scripts/registry-proxy.mjs` as a Cloudflare Worker
  (`npx wrangler deploy scripts/registry-proxy.mjs`) and point
  `<meta name="webrange-registry-proxy">` in `index.html` at it. It only
  relays GET/HEAD to an allowlist of registry hosts
  (`WEBRANGE_REGISTRY_HOSTS` adds more, comma-separated), drops the token
  on CDN redirects, and needs no trust: the page checks every digest.
- **Dockerfile builds** need the build egress for `RUN` steps that
  download. A static host has none: builds still work there, but their
  `RUN` steps have no internet. Serve the site with `scripts/serve.mjs`
  (or `nix run`) where builds should download, or point
  `<meta name="webrange-build-egress">` at a server that runs
  `scripts/egress.mjs`.

### Tests

There is no CI: these headless-Chromium scripts are the tests. Each serves
the site on a free port, boots a range and checks it. They take an
optional site root (default: the working tree, which needs `vendor/`), and
read `CHROME` (browser path) and `PLAYWRIGHT_CORE` (playwright-core's
`index.mjs`), both set by `nix develop`. `SHOT=dir/` saves screenshots.

| Script | Checks | Notes |
| --- | --- | --- |
| `node scripts/smoke.mjs` | The default range: ping both ways, names, the web page, 8 MiB of TCP, `nmap` from Nix, the store reloading from OPFS with zero downloads, typing in both terminals, the Settings window. | `NO_OPFS=1` runs it as a browser that denies OPFS. |
| `node scripts/settings.mjs` | Settings forms and config file cover the same keys: a config using image, command, env, platform, arch alias, distro, memory outside the presets, router overrides, files (text and base64, mode, owner), host LAN (per network and per box), the helper address and port forwards, and every key of `ansible:` (playbook, limit, files, groups, vars) shows in the form; typing, switching forms and uploading text and binary files (a 3 MB one keeps its base64 folded and the form quick), a web address (`url:`); form edits of each land in the YAML; the Reference lists every key and its examples parse; a `readme:` written in Settings > README applies without a restart, opens the README window and rides in the link. | No downloads; only the README is applied. |
| `node scripts/link.mjs` | Range links: configs come back from their link character for character (base64 laid out every way, odd layouts kept inline), binaries and big configs ride as `#x=` (LZMA), short ones stay `#c=`, old `#c=` and `#z=` links open; prints link sizes and encode times for a binary and big text files. | No downloads. |
| `node scripts/multinet.mjs` | Four boxes on three networks through two routers: ping and 4 MiB TCP end to end, TCP over a router's `eth1`, adding a card in Settings. | |
| `node scripts/picker.mjs` | The package picker. | Fakes nixmultiverse.com; runs offline. |
| `node scripts/browser.mjs` | Web browser windows: a page, its CSS, links, redirects, cookies, a form POST, gzip and chunked bodies, loaded from a box through a router; the server sees the box's address; script navigations, window.open and pushState stay in the view; the page is on its own origin and can't reach the tab; a strict CSP page still runs the runtime; document.cookie both ways, HttpOnly hidden; cookies kept across a reload; a WebSocket echo (text, binary, 70 KB, clean close); two fetches share one kept-alive connection; Basic auth sign-in, retry and user:password@host; absolute URLs in attributes, srcset, style, CSS and script go through the view, page text untouched; HTTPS and wss: from the box with a padlock that turns verified once the box trusts the range CA, and an error page for TLS to a plain-HTTP port; tabs (window.open, _blank, +, ×), zoom per site from keys pressed in the page, find with counts, view source with find, attachment and download-attribute downloads, history search and history kept after the window closes. | `X86=1`: browse from an amd64 box (about 4 min). `VIEW_PORT=0`: no view origin (the two isolation checks then fail, by design). Downloads python3 for the test's web server; needs `openssl` on the host for the test certificates. |
| `node scripts/x86.mjs` | An amd64 box between two arm64 boxes: CPU, ping, names and bulk TCP both ways, routing through the x86 box, x86_64 `nmap` from Nix, typing in its terminal. | About 4 minutes. |
| `node scripts/x86-bench.mjs` | Not a pass/fail test: times an x86-64 image (`IMAGE`, default `vulhub/wordpress:6.9.4`) under qemu-user on arm64 and on an amd64 box: range up, its web service answering another box, request latency, and work inside the image. | Needs Docker Hub (`NODE_USE_ENV_PROXY=1` behind a proxy). About 15 minutes. |
| `node scripts/images.mjs` | Image boxes: `nginx:alpine` natively, busybox with `command` and `env`, an amd64 image through qemu-user, terminals and packages in images, zero pulls on reload. | Needs Docker Hub. `X86_IMAGES=1` adds an `arch: amd64` image box; `IMAGE_PREFIX=mirror.gcr.io/library/` avoids Docker Hub's rate limit; `NODE_USE_ENV_PROXY=1` behind an HTTPS proxy. |
| `node scripts/build.mjs` | Dockerfile builds: an amd64 stage's `RUN` through qemu-user, a two-stage build (build args and `ARG` defaults, `ENV`, `RUN`, a deleted file staying deleted, `COPY` of a file, a directory and a glob with `--chown` and `--chmod`, `ADD` of a `.tar.gz`, `COPY <<EOF`, `COPY --from`, `WORKDIR`, `USER`, `CMD`); `RUN` downloading through the egress by address and by name; the image running its `CMD` as its user; a reload building nothing; a changed last step rerunning only that step; the build in Settings. | Needs a registry (`IMAGE_PREFIX`, `NODE_USE_ENV_PROXY` as for `images.mjs`). About a minute. |
| `node scripts/upload.mjs` | Uploads: files dropped on a terminal go into its shell's directory (the overlay names box, directory and user; the list marks a replaced file and an executable), owned by the shell's user, byte for byte, with no partial files left; the box's Upload… button picks a file into an image box's terminal, into a new directory; `url:` files are downloaded at boot, and one that can't be fails its box. | `LOCAL=1` runs the image box in local Docker through the helper (needs dockerd; `WEBRANGE_AGENT_IMAGE` as for `local.mjs`); `IMAGE_PREFIX`, `NODE_USE_ENV_PROXY` as for `images.mjs`. Downloads the README from raw.githubusercontent.com. |
| `node scripts/files.mjs` | Box files: text, binary and a big chunked binary byte for byte, modes and owners, directories made, symlinked parents, files there before `init`, and in an image box inside the image before its command (busybox httpd serves one); the page's `#x=` link boots the same files. | `X86=1` adds an amd64 box (about 3 min more); `NO_IMAGE=1` skips the image box; `IMAGE_PREFIX`, `NODE_USE_ENV_PROXY` as for `images.mjs`. |
| `node scripts/hostlan.mjs` | Host LAN and port forwards through the real helper: a banner, a refused port, 5 MiB each way and UDP echo from a box to a server on this machine's LAN address; `hostLan` per network, per box (a list) and off (`false`, and a network without it); a forward from `127.0.0.1` into a box; the helper's status in the sidebar and Settings. | Runs offline. `X86=1` makes the per-box host LAN box amd64 (about 2 min more). |
| `node scripts/local.mjs` | Boxes on your computer through the real helper and this machine's Docker: a pulled image and a Dockerfile build run as containers while plain boxes stay in the page, all on the range's networks; HTTP and 5 MiB each way between an in-browser box and a container, container to in-browser box and to container, an in-browser box reaching a container through a container router, `files:` owners, hostname and routes, a terminal on a pty, `openTcp` from inside the box (and a refused port), the sidebar and Settings, and every container and network gone when the page closes. | Needs Docker and image pulls (`IMAGE_PREFIX=mirror.gcr.io/library/` and `WEBRANGE_AGENT_IMAGE=mirror.gcr.io/library/python:3.12-alpine` avoid Docker Hub's limit). `HEAVY=1` adds Vulhub's flask/ssti and log4j Solr and times their first answer. `ENGINE=vm` runs it all in the helper's VM instead (`WEBRANGE_ENGINE_URL=` a directory of `engine/build-guest.sh` output, `WEBRANGE_QEMU=` a QEMU); `HELPER_BIN=` tests a one-file helper. About 30 s with images cached (VM, no KVM: about 3 min). |
| `node scripts/vm.mjs` | The helper's VM on this OS (QEMU, vfkit or WSL2): its API refuses requests without the token; pull, run, a BuildKit build with a heredoc, `AMD64=1` an amd64 image on arm64; stops cleanly and boots again with its disk. CI runs it on Linux (KVM, software CPU, arm64) and Windows. | `WEBRANGE_ENGINE_URL=` the VM's files (default: the release). About 2 min on QEMU's software CPU. |
| `node scripts/library.mjs` | Challenge library (an imported Vulhub README becomes `readme:` with absolute picture links): a repository's challenge folders listed and filtered, one click imports a kCTF and an rCDS folder (source in the config's head, executables kept), folder browsing, a truncated repository browsed folder by folder, an organization's repositories, the proxy fallback, the rate-limit message. `LIVE=1` also imports Google's real kCTF pwn template and checks `serve.mjs` relays `raw.githubusercontent.com`. | Offline (GitHub answered from fixtures); `LIVE=1` needs raw.githubusercontent.com (`NODE_USE_ENV_PROXY=1` behind a proxy). |
| `node scripts/ctf.mjs` | CTF mode and the importers: every format (CTFd/ctfcli with a Dockerfile, rCDS with a jail image, OpenChallSpec, kCTF, docker-compose, KYPO topology, training and provisioning, Vagrant with shell and Ansible provisioners, containerlab, CTFd export, a `.zip` and a `.tar.gz`) gives a clean config with hashed flags, and imported Ansible projects keep their groups, vars and limit; Import in Settings; every key in Settings > CTF; an imported Vagrant CTF boots, the flag comes from the target over the range network and is submitted in the Challenges window, and stays solved after a reload. | No image pulls; `socat` from the pinned Nix packages. |
| `node scripts/jail.mjs` | An imported redpwn jail challenge (`redpwn/jail` with the system copied from an image) is built as written and runs on an amd64 box with nsjail itself (its log shows the sandboxed connection), and on an arm64 copy of the box without it (`socat`); from both, `nc` from the attacker gets the challenge's greeting (in `/app`, on x86_64, as uid 1000), answer and flag; a real x86-64 glibc program runs on the arm64 attacker box, as the player. About 5 min. | Needs a registry (`IMAGE_PREFIX`, `NODE_USE_ENV_PROXY=1` as for images.mjs; `JAIL_IMAGE=mirror.gcr.io/redpwn/jail:v0.0.2` if Docker Hub refuses). |
| `node scripts/ansible.mjs` | Ansible provisioning: a role, templates with facts and extra vars, `vars_files`, `group_vars`, a file's mode, a handler, `import_playbook`, a user, plays picking boxes by group and network group, the startup script after the play, a box no play targets left without Ansible, a failing play shown on its box, a play inside a container image, the sidebar's status. | Downloads Ansible (~140 MB); about 10 min. `PROFILE=dir` with a fixed `PORT` keeps the download between runs; `NO_IMAGE=1`, `IMAGE_PREFIX`, `NODE_USE_ENV_PROXY` as for `images.mjs`. |
| `node scripts/gui.mjs` | Wireshark (window, live capture, keys, dialogs), xterm through Xwayland, `vulkaninfo` and `vkcube` for aarch64 and x86_64. | Downloads ~500 MB. `NO_WEBGPU=1` tests the CPU fallback. |
| `node scripts/local-gui.mjs` | GUI apps on boxes on your computer: two amd64 images in this machine's Docker, the display relay up in each and its session owned by the image's user (one image has `USER app`); xterm through Xwayland opens a window in the box's colour, takes typing, and ends when its window is closed; Wireshark opens, draws and captures pings from an in-browser box; the GUI volumes go with the containers. | Needs Docker, image pulls and cache.nixos.org (`IMAGE_PREFIX`, `WEBRANGE_AGENT_IMAGE` as for `local.mjs`). Wireshark's x86_64 closure is ~400 MB: `NO_WIRESHARK=1` skips it (about 1 min). |

Run them one at a time: two test browsers at once can run out of memory.
For Vulkan in headless Chromium, `gui.mjs` passes
`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPUService
--use-vulkan=swiftshader --use-angle=vulkan --enable-unsafe-swiftshader`.
`globalThis.WEBRANGE_DEBUG = 1` before the page loads traces amd64 boot
and the guest control channel to the console.

## How it works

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
- **Host LAN and forwards** (`src/hostnet.js`, `helper/webrange-helper.mjs`).
  When the config uses them, the page opens one WebSocket to the local
  helper and multiplexes connections over it. A switch port hands every
  frame a box sends to the bridge's MAC for an allowed host-LAN address to
  `HostNet.take` instead of the bridge. UDP goes out on a helper socket per
  flow; ICMP echo becomes one run of the system `ping`; TCP ends in the
  page, in a small TCP of its own (in-order receive, go-back-N
  retransmit, the box's window respected, window updates when the
  WebSocket drains): the box's SYN waits for the helper's `connect()`,
  then gets SYN-ACK, RST or nothing, as a real host would give. Forwards
  run the other way: the helper accepts on 127.0.0.1 and the page opens
  the box's side with `Box.openTcp` (tcpvsock, as browser windows do).
- **Boxes on your computer** (`src/local.js`, `helper/docker.mjs`, `helper/vm.mjs`, `engine/`,
  `helper/agent.py`). The same WebSocket carries Docker requests (`d.*`
  messages); the helper speaks the Engine API on the local socket
  (hijacked connections for attach and exec). A local box keeps its
  switch ports, but `LocalDocker` attaches them instead of a worker:
  frames the bridge sends a port go to the helper (TSO frames segmented,
  partial checksums finished, one copy of each broadcast per network, and
  nothing that a local box sent, which Docker already delivered), and
  frames from Docker enter the switch through the port of the box whose
  MAC sent them. In Docker, each such network is a bridge with
  `inhibit_ipv4` (no host address), no masquerade and gateway mode
  `nat-unprotected` (Docker's internal-network and direct-routing filters
  would drop routed frames under bridge netfilter); the pump agent sits on
  all of them with `AF_PACKET` sockets in promiscuous mode. Each box's
  sidecar agent shares its network namespace: it renames interfaces by
  MAC, turns off TSO/GSO/checksum offload with `SIOCETHTOOL` (so frames
  leave whole and checksummed), sets routes with busybox `ip`, and relays
  TCP (and TLS, with Python's `ssl`) for `openTcp`. Agents speak a framed
  protocol on their attached stdio: u8 type, u32 id, u32 length.
- **Range config** (`src/config.js`, `src/range.js`): networks, boxes, IPs,
  colours, memory, Nix packages and an init script per box, as one
  commented YAML file that maps 1:1 onto the range spec. The YAML text
  itself, comments included, is the fragment:
  `#c=base64url(deflate-raw(YAML))`, or `#x=` (LZMA) / `#z=` (deflate)
  with binary files' bytes carried raw, whichever is shortest
  (`encodeConfig`); "Copy range link" shares it. Older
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
  the sidebar reopens it. **Settings** (a non-modal `<dialog>` on the desktop, dragged and stacked with the terminals) edits the range on a draft: boxes
  (every box key: name, colour, cards and routing, image with command,
  env and platform, arch, distro, memory, Nix packages, startup script), networks (add/remove, subnets), the **config file**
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
- **Dockerfile builds** (`src/build/`, `scripts/egress.mjs`,
  `nix/enter/ovltar.c`). `builder.js` parses the Dockerfile
  (`dockerfile.js`: continuations, heredocs, flags, ARG scoping and
  variable substitution as BuildKit does), works out the stages the target
  needs, and runs them in order. Config instructions change the image
  config and roll the step id; steps that change files are looked up by
  their id in `webrange-oci-v1/builds/` and, if missing, run in a builder
  box (unkernel, 2 GiB, on a switch of its own). The stage's layers so far
  are served into it over 9p (`mount-image`, the same `OciFs` image boxes
  use) as the bottom of an overlay, with each step's upper directory
  stacked on top once it's done; the build context is a read-only
  in-memory file system (`mount-files`), and the guest writes each step's
  layer tar into `/webrange/io`, which the page reads and stores like a
  pulled layer (`ImageStore.putLayer`, keyed by its SHA-256). The builder's
  network (`build/net.js`) is `hostnet.js`'s gateway pointed at the
  site's egress, answering DNS itself with placeholders in 198.18.0.0/15
  that go out as names.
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
  x86 QEMU engine, a whole x86 machine, and so does an image box with no
  `arch` whose image is amd64 only (or `platform: amd64`): `arch: arm64`
  keeps qemu-user. The QEMU worker merges the layers into an ext2 disk
  image in memory (`src/ext2.js`, with 512 MiB free to write into), the
  guest mounts it from a virtio disk and uses it as the image's root as it
  is (owners, hard links and xattrs native), and the x86 build of `enter`
  does the rest as on arm64. It boots like any amd64 box (a minute or two
  more than arm64), but every program is x86 from the kernel up, which runs
  services far faster than qemu-user: `scripts/x86-bench.mjs` times both.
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
- **Web browser windows** (`src/browse/`, `src/ui/browser-window.js`,
  `nix/tcpvsock`). The window is an iframe on a URL under a service
  worker's scope (`src/browse/sw.js`):
  `src/browse/view/<tab>/<window>/<box>/http/<host:port>/<path>`, on **its
  own origin**: index.html's `webrange-view-origin` meta tag names it
  (`port+1` by default, which `scripts/serve.mjs` also serves; or the
  site's URL on another origin), so a page in a range can't script the
  WebRange tab. Where that origin doesn't answer, views fall back to
  WebRange's origin and the start page says so. The tab embeds a hidden
  bridge frame there (`src/browse/bridge.html`), which registers the
  worker and carries its requests to the tab over a MessagePort. The
  worker hands every request from the frame (whatever its URL: absolute
  paths and `http://<address>/...` map onto the same box; another box's
  view is refused) to the WebRange tab (`src/browse/client.js`), which
  opens a TCP connection **from inside
  the box** and speaks HTTP/1.1 over it (`src/browse/http.js`: chunked
  bodies, gzip/deflate, kept-alive connections reused per box and server,
  closed after 30 s idle; HTTP Basic auth asks in the window, and
  `user:password@host` in the address works), then streams the answer back as the frame's
  Response. On arm64 boxes the connection goes over vsock to
  **tcpvsock** (`nix/tcpvsock`, a static aarch64 helper served at
  `/opt/webrange`, started the first time a box browses), which resolves
  the name with the box's resolver and connects from its network stack;
  amd64 boxes do the same in wragent (`T` messages). **HTTPS** is TLS
  inside the box too (`nix/tls`, mbedTLS compiled with zig: TLS 1.2 and
  1.3, SNI, ALPN `http/1.1`): tcpvsock speaks it itself, and wragent runs
  `/opt/webrange/tlsrelay` for amd64 boxes; the page only sees plaintext.
  Certificates are checked against the box's
  `/etc/ssl/certs/ca-certificates.crt` (append a range CA there to make
  its sites verify), but an unverified one is still used, as a range
  needs. Redirects are
  rewritten into the view, `X-Frame-Options` and CSP `frame-ancestors`
  are dropped so the page can be framed, and the frame gets COEP headers
  to load in the isolated page. Set-Cookie can't reach a service worker's
  frame, so the tab keeps a cookie jar per box (in localStorage, so a
  reload keeps it) and sends its cookies with that box's requests; the
  runtime's `document.cookie` reads and writes the same jar (HttpOnly
  cookies hidden, as in a browser). **WebSockets**: the runtime's
  `WebSocket` stand-in asks the window for a socket, which the tab opens
  from the box and speaks RFC 6455 over (`src/browse/ws.js`). **Absolute
  URLs** (`http://10.10.0.20/logo.png`, `//target/x.css`) in pages' URL
  attributes, `srcset`, style attributes, `<style>` and CSS files are
  rewritten into view URLs as they stream through the worker
  (`src/browse/rewrite.js`), and the runtime maps them in `fetch`, XHR,
  `EventSource`, element `src`/`href` and `setAttribute`: on a WebRange
  served over HTTPS the browser would otherwise block them as mixed
  content before the worker saw them. Page text and scripts are left as
  they are. Every HTML page gets the **view runtime**
  (`src/browse/runtime.js`) inline at the top of `<head>` (added to the
  page's CSP by hash): it keeps navigations in the view (the Navigation
  API sees links, forms, `location = ...`, meta refresh; `window.open`,
  `form.submit()` and `history.pushState` are wrapped), opens new-window
  links as new tabs, and reports the address and title to the window,
  which can't read them across origins; it also passes the window's keys
  on and runs find in page (`window.find`, with its own match count).
  Zoom scales the cross-origin frame (laid out at 1/z the size, drawn z
  times larger), which is what browser zoom does to a page's layout.
  View source fetches the page again from the box, as browsers do; find
  in our own pages (source, history) uses CSS highlights. History and the
  downloads list live in localStorage per box (`src/browse/history.js`); a
  navigation answered with `Content-Disposition: attachment` is left to
  the browser to save and the tab stays on its page. `node scripts/browser.mjs` checks it end
  to end through a router (`X86=1`: from an amd64 box).
- **`window.webrange`** exposes the live switches and boxes for debugging.

## Known limitations

- **No outside network without the helper.** Boxes talk to each other
  only, unless the [local helper](#host-lan-and-port-forwards-local-helper)
  runs. Through it: IPv4 TCP, UDP and ping only (no other protocols, no IP
  fragments, no inbound connections except forwards); DNS isn't set up
  for the outside, so use addresses (or a `files:` entry for
  `/etc/resolv.conf` naming a server the box may reach). Your own computer
  joins the range through forwards, not as a host on its networks.
- **Container images**: public images only (no registry login yet).
  Docker Hub's anonymous pull limit applies (100 manifests per 6 hours per
  IP). Devices and fifos in layers are skipped (the box's `/dev` is its
  own). Images whose command expects to be PID 1 (s6, systemd) don't
  start their services. amd64 images under qemu-user are much slower than
  arm64 ones, and some don't work there: the old MariaDB in
  `vulnerables/web-dvwa` deadlocks at startup (prefer images with an
  arm64 build, such as `mariadb:11`, which runs natively, or leave `arch`
  unset or `amd64`). Hard links on amd64 image boxes' disks work; the
  disk has 512 MiB free for the box's writes.
- **Dockerfile builds**: `RUN --mount` (cache, secret and bind mounts)
  is ignored, `ONBUILD` triggers are recorded but never run, and
  `HEALTHCHECK` does nothing. Extended attributes (file capabilities)
  don't survive into a step's layer. A `RUN` step runs as root in a chroot
  in the builder box, without namespaces, so builds that need privileges
  beyond that (nested containers, mounting) fail. `ADD <url>` is cached by
  its URL, not checked again. Builds run one at a time, in a 2 GiB builder.
- **amd64 boxes** cold-boot (BIOS, kernel, module probing): about a
  minute to a shell in headless Chromium. Resuming a migration snapshot,
  as Trynix does, would cut that to seconds, but needs a native build of
  the same QEMU fork to take it. Under emulation they run several times
  slower than arm64 boxes; TCP out of an amd64 box measured about
  0.4 MiB/s (into it, 2 MiB/s). Each amd64 box keeps its own copy of the
  store paths it uses in memory, and every amd64 box reserves QEMU's fixed
  2.3 GB wasm heap (virtual; the browser commits what the guest touches).
  They have no GUI or Vulkan yet.
- **GUI apps**: pixels travel as the relay's compressed damage rectangles
  (`--buffers copy`), compressed by the emulated CPU. `--buffers kwshm`
  (the page reading app buffers straight from guest memory) needs the
  compositor to read the worker's memory, one round trip per commit. GL
  apps render in software (unkernel's `gl`/`gpu`, virgl on WebGL2, is not
  wired up yet). Apps render at scale 1. vkcube dlopens
  libwayland-client by name: every box has one in `LD_LIBRARY_PATH` for
  aarch64, but an x86_64 one must be given.
- **Downloads**: no lazy download-on-first-use yet (Trynix has it), so a
  package's whole closure downloads before it's linked. Wireshark's
  closure is about 400 MB to download (1.7 GB in OPFS), once per browser.
- **Web browser windows**: pages share one view origin, so pages of different boxes
  could reach each other's frames (not the WebRange tab). A static
  deploy with no second origin shares WebRange's origin. Browsers
  without the Navigation API (older Firefox and Safari) let a script's
  `location = "/x"` leave the view. A page's `document.cookie` sees
  cookies other requests set a moment after they land, not at once.
  Find in page needs `window.find` (Chrome, Firefox; not Safari) and an
  HTML page; Ctrl+T, Ctrl+W and Ctrl+Tab stay the browser's own, hence
  the Ctrl+Shift tab keys.
- **Packet captures on the switch**: kwnet uses checksum offload and TSO,
  so frames on the switch carry partial checksums and up to 64 KiB TCP
  segments. Guests accept them; a capture from the page's tap will need to
  segment and fix checksums (`src/segment.js` does the TCP part). Captures
  inside a box (tcpdump, Wireshark) are fine.
- **One CPU per box.** Each box's kernel runs in its own Web Worker;
  there is no SMP.
- **Safari** lacks `createWritable()` on the main thread, which the store
  writes with, so it falls back to the in-memory store.
- **Nix OpenSSH**: `sshd` isn't linked to libcrypt, so password login
  needs `UsePAM yes` (see the [SSH example](#example-an-ssh-server-with-password-login)).

## Licences

WebRange's own code is MIT. unkernel's SDK is MIT and its kernel GPL-2.0
(so is the x86_64 kwvk we build from it); wterm is Apache-2.0; wland is
MPL-2.0 and MIT; tcpip.js, fzstd, xzwasm and the Trynix modules are MIT;
lzma1 is MIT or Apache-2.0.
qemu-wasm is QEMU (GPL-2.0), built by Trynix from its published sources and
patches; SeaBIOS is LGPL-3.0; the x86 guest's Linux kernel is GPL-2.0 and
Alpine's packages carry their own licences; coi-serviceworker is MIT.
