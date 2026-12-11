# The helper's VM

A small Linux VM with Docker Engine inside, which the local helper
(`helper/vm.mjs`) boots for "boxes on your computer" when there is no
Docker on the computer. See the main README's *Boxes on your computer*.

| File | What |
|---|---|
| `build-guest.sh` | Builds the VM for this machine's arch: `engine-ARCH.tar.gz` (kernel, initrd, squashfs root) for QEMU and vfkit, `wsl-ARCH.tar.gz` (the root as a WSL2 distro). Kernel and modules from nixpkgs, the root from the `docker:dind` image (Alpine, Docker Engine, BuildKit, iptables), streamed as one tar (`rootfs-tar.py`), never unpacked. |
| `init` | The initrd's program: loads the modules in `modules.txt`, finds the disks by content (squashfs root, `WEBRANGE` config disk, data disk), mounts the root under a tmpfs overlay. |
| `start.sh` | The VM's PID 1 (or, in WSL, a command the helper runs): formats and mounts the data disk, DHCP, Rosetta or QEMU for amd64 programs on arm64, proxy settings, then Docker and `webrange-engine`. |
| `proxy/` | `webrange-engine`: the VM's Docker API on TCP and vsock, refusing connections without the boot's token (and anything with an `Origin`), plus `/webrange/build` (BuildKit builds with the VM's CLI) and `/webrange/shutdown`. |
| `build-qemu-linux.sh` | A QEMU that runs on any Linux: Alpine's, its libraries and musl loader. |
| `build-qemu-windows.sh` | A QEMU for Windows without WSL2: the qemu.weilnetz.de build, unpacked from its installer. |
| `check-qemu-windows.py` | CI check that the Windows QEMU bundle has every DLL it loads and answers `--version`. |

CI (`.github/workflows/engine.yml`) builds all of it on x86-64 and arm64,
boots it with `scripts/vm.mjs` on Linux (KVM, software CPU, arm64) and
Windows, and on `main` publishes it to the `engine-v1` release with a
`manifest.json` of hashes, which the helper checks downloads against. A
change the helper of an older release can't boot needs a new release name
(`ENGINE_RELEASE` in `helper/vm.mjs` and `RELEASE` in the workflow).

Local build and test (Linux, Docker, Nix, Go):

```sh
engine/build-guest.sh /tmp/engine
WEBRANGE_ENGINE_URL=/tmp/engine node scripts/vm.mjs
ENGINE=vm WEBRANGE_ENGINE_URL=/tmp/engine node scripts/local.mjs
```
