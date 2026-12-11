// One box of a running range: its kernel (in a worker, remote-vm.js), its
// switch port, its Nix packages and their install state. UI pieces
// subscribe with box.listeners and read the fields below.

import { RemoteVm } from "./remote-vm.js";
import { ARCHES, QEMU_BINFMT, normalizeArch } from "./arch.js";
import { GUI_PORT, NIC_PORT_BASE, TCP_PORT, boxMac, bytesToBase64, fileBytes, fileMode, isRouter, parseSubnet, routesFor } from "./range.js";
import { BoxGui } from "./gui.js";
import { Builds } from "./build/builder.js";
import { ANSIBLE_DIR, ANSIBLE_LOG, ANSIBLE_PACKAGE, inventoryOf, runCommand } from "./ansible.js";
import { LocalVm, runsLocally, storeLinks, wlandrFor } from "./local.js";
import { resolveSh } from "./upload.js";
import { withUrlBytes } from "./web-file.js";
import { jailFallback, jailOfImage } from "./jail.js";

const DISTROS = { alpine: new URL("../vendor/distros/alpine.erofs", import.meta.url).href };
/**
 * The distro image as a blob: URL, fetched once per page for every box.
 * unkernel reads it lazily with Range requests, and Chrome's HTTP cache
 * keeps a file read that way (several workers at once, ranges plus a
 * whole-file prefetch) so badly that every reload fetched it again, once per
 * box. One plain GET revalidates with a 304; blob: URLs answer Range
 * requests too. Where a browser's don't, boxes use the site URL as before.
 */
const distroBlobs = new Map();
function distroUrl(url) {
	let p = distroBlobs.get(url);
	if (!p) {
		p = (async () => {
			const probe = URL.createObjectURL(new Blob([new Uint8Array(4)]));
			const ranged = await fetch(probe, { headers: { range: "bytes=1-2" } }).then((r) => r.status === 206 && r.headers.get("content-range") === "bytes 1-2/4", () => false);
			URL.revokeObjectURL(probe);
			if (!ranged) return url;
			const r = await fetch(url);
			if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
			return URL.createObjectURL(await r.blob());
		})().catch((e) => {
			distroBlobs.delete(url);
			console.warn(`[box] distro image: ${e?.message ?? e}; reading it from the site`);
			return url;
		});
		distroBlobs.set(url, p);
	}
	return p;
}
/** Guest helpers served at /opt/webrange (box-worker.js). */
const TOOLS = {
	tapvsock: new URL("../vendor/tapvsock/tapvsock", import.meta.url).href,
	tcpvsock: new URL("../vendor/tcpvsock/tcpvsock", import.meta.url).href,
	enter: new URL("../vendor/enter/enter", import.meta.url).href,
	wlandr: new URL("../vendor/wland/wlandr-arm64", import.meta.url).href,
	"kwvk-x86_64.so": new URL("../vendor/kwvk-x86_64/libvulkan_kw.so", import.meta.url).href,
};
/**
 * Packages every box gets, not listed in the range: a font, so GUI apps
 * have text, and libwayland-client, which the Vulkan ICD (and vkcube)
 * dlopen by name, put where every program looks (GUI_ENV LD_LIBRARY_PATH).
 */
const SYSTEM_PACKAGES = ["dejavu_fonts", "wayland"];
/** kwvk's manifests: the base's aarch64 driver, and our x86_64 build for programs under qemu-user. */
const VK_ICD = "/usr/share/vulkan/icd.d/kw_icd.json";
const VK_ICD_X86 = "/etc/webrange/kw_icd_x86_64.json";
const KWVK_X86_JSON = JSON.stringify({ file_format_version: "1.0.0", ICD: { library_path: "/usr/lib/kw/x86_64/libvulkan_kw.so", api_version: "1.0.314" } });
/**
 * GUI apps (gui.js): the session environment every login shell gets, and
 * the fontconfig file that finds fonts linked from the Nix store.
 */
const GUI_ENV = {
	XDG_RUNTIME_DIR: "/run/wland",
	WAYLAND_DISPLAY: "wayland-0",
	DISPLAY: ":0",
	XDG_SESSION_TYPE: "wayland",
	QT_QPA_PLATFORM: "wayland;xcb",
	GDK_BACKEND: "wayland,x11",
	SDL_VIDEODRIVER: "wayland",
	MOZ_ENABLE_WAYLAND: "1",
	FONTCONFIG_FILE: "/etc/webrange/fonts.conf",
	// Vulkan: unkernel's ICD (kwvk) in the base, drawn on the page's WebGPU (glibc, so Nix
	// programs load it). x86_64 programs run by qemu-user get our x86_64 build of it instead:
	// qemu sets QEMU_SET_ENV's variables for the programs it runs, and only for them.
	VK_DRIVER_FILES: VK_ICD,
	VK_ICD_FILENAMES: VK_ICD,
	QEMU_SET_ENV: `VK_DRIVER_FILES=${VK_ICD_X86},VK_ICD_FILENAMES=${VK_ICD_X86}`,
	LD_LIBRARY_PATH: "/etc/webrange/lib",
};
/** Where a box on your computer has wland's relay (a volume its sidecar shares, helper/docker.mjs GUI_DIR). */
const LOCAL_WLANDR = "/opt/webrange/wlandr";
const FONTS_CONF = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/usr/share/fonts</dir>
  <cachedir>/var/cache/fontconfig</cachedir>
  <include ignore_missing="yes">/etc/fonts/conf.d</include>
</fontconfig>
`;

/** Link a store path's programs onto PATH, and its fonts where fontconfig looks (FONTS_CONF), under `root` (an image box's). */
const linkCmd = (r, root = "") =>
	`for f in ${r}/bin/* ${r}/sbin/*; do [ -e "$f" ] && ln -sf "$f" ${root}/usr/local/bin/; done; ` +
	`[ -d ${r}/share/fonts ] && mkdir -p ${root}/usr/share/fonts && ln -sfn ${r}/share/fonts ${root}/usr/share/fonts/${r.split("/").pop()}`;
export const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Nix is the only package manager in a box. unkernel's Alpine image comes
 * with apk wired to install things on its own: a command-not-found hook
 * (kw-apk.sh) that runs `apk add cmd:NAME` for any unknown command, a curl
 * shim and node/bun/uv/claude/... shims that download and apk-add on first
 * use, and a binfmt handler (/etc/kw-qemu) that apk-adds qemu-user for
 * foreign binaries. All of that goes, with apk itself, before any terminal
 * opens: an unknown command is just "not found", and programs come from
 * the box's `packages:` (Nix). Foreign binaries run through the box's own
 * qemu-user package, if it has one. The x86 guest is built without apk
 * (nix/x86-guest).
 */
const NO_APK = [
	"rm -f /etc/profile.d/kw-apk.sh /etc/kw-apk-install /etc/kw-apk-enable /etc/kw-apk-lazy /usr/local/bin/curl",
	"rm -f /sbin/apk /usr/lib/libapk.so* /var/log/apk.log",
	"rm -rf /etc/apk /lib/apk /usr/share/apk /var/cache/apk /var/cache/kw-apk",
	"for f in /usr/lib/kw/bin/*; do [ \"$(readlink \"$f\")\" = ../shim ] && rm -f \"$f\"; done",
	`cat > /etc/kw-qemu <<'EOF'
#!/bin/sh
# binfmt_misc interpreter for foreign binaries (/etc/kw-binfmt.sh): the
# box's qemu-user from Nix (packages: [qemu-user]). webrange has no apk.
case $(od -An -tx1 -j18 -N1 "$1" 2>/dev/null) in
*3e) arch=x86_64 ;; *f3) arch=riscv64 ;; *03) arch=i386 ;; *28) arch=arm ;;
*) echo "$1: cannot tell the architecture" >&2; exit 126 ;;
esac
q=/usr/local/bin/qemu-$arch
[ -x $q ] || { echo "$1: $arch binary: add the qemu-user package to this box to run it" >&2; exit 126; }
f=$1 a0=$2
shift 2
# x86-64 glibc programs: the loader is /lib64's link into the glibc-x86_64
# package; libstdc++ and libgcc_s come from gcc-lib-x86_64 (the loader skips
# the arm64 ones on this path).
if [ $arch = x86_64 ] && [ -z "$LD_LIBRARY_PATH" ]; then
	l=; for d in /nix/store/*-gcc-*-lib/lib; do [ -e "$d/libstdc++.so.6" ] && l=$l\${l:+:}$d; done
	[ -n "$l" ] && exec $q -E LD_LIBRARY_PATH=$l -0 "$a0" "$f" "$@"
fi
exec $q -0 "$a0" "$f" "$@"
EOF`,
	"chmod 755 /etc/kw-qemu",
	`[ -d /home/user ] && cat > /home/user/README <<'EOF'
This is a webrange box: Alpine Linux's base system (musl, busybox) on
unkernel, with no apk. Programs come from Nix: add them to the box's
packages in Settings (or the range's YAML), and they appear on PATH
(/usr/local/bin). "sudo -i" gives a root shell.
EOF`,
	"true",
].join("\n");

/** Base64 characters per exec when writing a box's files (well under any argument limit). */
const CHUNK = 48 * 1024;

/** Where a container image box's root is, in its Alpine host (an overlay over /webrange/image). */
const IMAGE_ROOT = "/webrange/c";
const ENTER = "/opt/webrange/enter";

export class Box {
	/**
	 * @param {object} spec   the box's entry in the range spec (kept, and mutated for live package edits)
	 * @param {number} index  position in the range (stable MAC)
	 * @param {object} range  the running range (store, switches, boxes, spec, save())
	 */
	constructor(spec, index, range) {
		this.spec = spec;
		this.index = index;
		this.range = range;
		this.name = spec.name;
		this.color = spec.color ?? "#868e96";
		this.mac = boxMac(index, 0);
		/**
		 * The engine's machine, "arm64" or "amd64" (arch.js); unknown names are
		 * config errors, so default here. An image box runs on its arch's engine
		 * too; on arm64, images for other machines run through qemu-user. An
		 * image box with no `arch` whose image turns out to be amd64 moves to
		 * the amd64 engine once pulled (boot: autoArch).
		 */
		this.arch = normalizeArch(spec.arch) ?? "arm64";
		this.vm = null;
		/** Switch port per NIC (eth0, eth1, ...). */
		this.ports = [];
		this.sh = null;
		this.ready = null;
		/** The pulled container image ({ ref, digest, platform, config, ... }), for image boxes. */
		this.image = null;
		/** booting | pulling | installing | provisioning | running | failed | stopped */
		this.state = "booting";
		this.error = null;
		/** Package spec -> { state: queued|resolving|downloading|linking|ready|failed, storePath?, error? } */
		this.packages = new Map((spec.packages ?? []).map((p) => [p, { state: "queued" }]));
		/**
		 * Ansible provisioning (ansible.js), for a box the range's playbook
		 * targets: { state: queued|running|ok|failed, recap?, error? }, else null.
		 * Ansible itself comes as one more package, not written to the spec.
		 */
		this.provision = range.ansibleTargets?.has(spec.name) ? { state: "queued" } : null;
		/**
		 * Whether the box runs on the user's computer, in Docker through the
		 * local helper (local.js): container image boxes when the page's
		 * backend is "local" (Settings > Networks > Your computer).
		 */
		this.local = runsLocally(spec, range.backend, range.ansibleTargets);
		// amd64 (QEMU) boxes copy the packages they use into the emulator's memory, and Ansible with its collections is ~570 MB.
		if (this.provision && normalizeArch(spec.arch) === "amd64") this.provision = { state: "failed", error: "Ansible runs on arm64 boxes only: x86-64 boxes hold their packages in memory, and Ansible is about 570 MB" };
		else if (this.provision && !this.packages.has(ANSIBLE_PACKAGE)) this.packages.set(ANSIBLE_PACKAGE, { state: "queued", auto: true });
		/** Download progress of the current install: { done, total, bytes, totalBytes } or null. */
		this.progress = null;
		this.bootedAt = null;
		this.listeners = new Set();
		/** GUI app windows (gui.js), made when the box's first app connects. */
		this.gui = new BoxGui(this, range);
	}

	/**
	 * The GUI session's variables. Without a WebGPU adapter (the worker
	 * found none) the Vulkan ones are left out: programs then find no
	 * Vulkan device and draw on the CPU, as everywhere before Vulkan.
	 */
	get guiEnv() {
		if (this.archInfo.engine !== "unkernel") return {}; // no display on QEMU boxes yet
		if (this.vm?.vk) return GUI_ENV;
		const { VK_DRIVER_FILES, VK_ICD_FILENAMES, QEMU_SET_ENV, ...cpu } = GUI_ENV;
		return cpu;
	}

	/**
	 * A box on your computer's GUI session variables (local.js runSpec): no
	 * Vulkan (Docker has no WebGPU), and none the image sets itself.
	 */
	get localGuiEnv() {
		const { VK_DRIVER_FILES, VK_ICD_FILENAMES, QEMU_SET_ENV, LD_LIBRARY_PATH, ...env } = GUI_ENV;
		const own = new Set((this.image?.config?.Env ?? []).map((e) => String(e).split("=")[0]));
		return Object.fromEntries(Object.entries(env).filter(([k]) => !own.has(k)));
	}

	/**
	 * The files a box on your computer needs for GUI apps (local.js boot):
	 * wland's relay for the image's machine, fontconfig's file and the X11
	 * helper's launcher. Null for images of other machines (no relay for them).
	 */
	async localGuiFiles() {
		const relay = await wlandrFor(normalizeArch(this.image?.platform?.architecture));
		if (!relay) return null;
		const enc = new TextEncoder();
		return [
			{ path: LOCAL_WLANDR, bytes: relay, mode: "755" },
			{ path: "/etc/webrange/fonts.conf", content: FONTS_CONF },
			{ path: "/etc/webrange/xwayland-satellite", content: `#!/bin/sh\nexec /usr/local/bin/xwayland-satellite "$@"\n`, mode: "755" },
		].map((f) => (f.content != null ? { path: f.path, bytes: enc.encode(f.content), mode: f.mode } : f));
	}

	/**
	 * A box on your computer's side of GUI apps, once it runs: the session's
	 * directories, owned by the image's user (its terminals' and commands'),
	 * and wland's relay as that user. The relay dials its link (the
	 * sidecar's socket, helper/docker.mjs) only when the first app starts.
	 */
	async startLocalGui() {
		const X = GUI_ENV.XDG_RUNTIME_DIR;
		const user = this.image?.config?.User || "0";
		const r = await this.sh([
			`U=${shq(user)}`,
			`mkdir -p -m 1777 /tmp/.X11-unix /var/cache/fontconfig; chmod 1777 /tmp/.X11-unix`,
			`mkdir -p /usr/share/fonts /var/log ${X}`,
			`if chown "$U" ${X} 2>/dev/null; then chmod 700 ${X}; else chmod 1777 ${X}; fi`,
			`touch /var/log/wland.log; chown "$U" /var/log/wland.log 2>/dev/null || chmod 666 /var/log/wland.log`,
		].join("\n"));
		if (r.exitCode) throw new Error(r.stderr.trim() || `exited ${r.exitCode}`);
		const relay = `${LOCAL_WLANDR} --link unix:/opt/webrange/gui.sock --link-on-demand --display ${GUI_ENV.WAYLAND_DISPLAY} ` +
			`--xwayland /etc/webrange/xwayland-satellite --xwayland-display 0 </dev/null >>/var/log/wland.log 2>&1 &`;
		// As the image's user (exec's default), in a session of its own where the image has setsid.
		const s = await this.vm.exec("/bin/sh", ["-c", `export XDG_RUNTIME_DIR=${X}; if command -v setsid >/dev/null 2>&1; then setsid ${relay} else ${relay} fi`]);
		if (s.exitCode) throw new Error(s.stderr.trim() || `the relay exited ${s.exitCode}`);
	}

	/** Whether the box runs a container image: pulled (`image:`) or built from a Dockerfile (`build:`). */
	get isImage() {
		return !!(this.spec.image || this.spec.build);
	}

	/** The image's name for messages: its reference, or "the image built from its Dockerfile". */
	get imageName() {
		return this.spec.image ?? "the built image";
	}

	/** Where the box's root is in its Alpine host: "" for plain and local boxes, the image's root for in-browser image boxes. */
	get root() {
		return this.isImage && !this.local ? IMAGE_ROOT : "";
	}

	/**
	 * The platform to pull an image for: the box's `platform` if given, else
	 * its machine (`arch`, arm64 by default). Images without it fall back to
	 * another platform, emulated (oci.js choosePlatform).
	 */
	get wantPlatform() {
		return this.spec.platform ?? normalizeArch(this.spec.arch) ?? "arm64";
	}

	/** enter's options for the image's user, working directory and environment. */
	enterArgs({ user } = {}) {
		const c = this.image?.config ?? {};
		const args = [];
		const u = user ?? c.User;
		if (u) args.push("-u", u);
		if (c.WorkingDir) args.push("-w", c.WorkingDir);
		// GUI apps (gui.js) find the box's session; the image's own Env can override it.
		for (const [k, v] of Object.entries(this.guiEnv)) args.push("-e", `${k}=${v}`);
		for (const e of c.Env ?? []) args.push("-e", e);
		// The range's own env comes last, so it wins (like docker run -e).
		for (const [k, v] of Object.entries(this.spec.env ?? {})) args.push("-e", `${k}=${v}`);
		return args;
	}

	/** A shell command inside the image (as root unless `user`), from the host. */
	enterSh(cmd, { user = "0" } = {}) {
		return this.vm.exec(ENTER, [...this.enterArgs({ user }), "--", "/bin/sh", "-c", cmd], { user: "root" });
	}

	/** A login shell on a new pty: the distro's, or the image's for image boxes. */
	spawnShell(options = {}) {
		if (!this.isImage || this.local) return this.vm.spawn(undefined, undefined, options);
		return this.vm.spawn(ENTER, [...this.enterArgs(), "-l"], { ...options, user: "root" });
	}

	get nic() {
		return this.spec.nics?.[0] ?? null;
	}

	get nics() {
		return this.spec.nics ?? [];
	}

	/** eth<n>'s MAC. */
	macOf(n) {
		return boxMac(this.index, n);
	}

	/** Tell the UI something changed. */
	changed() {
		for (const fn of this.listeners) fn(this);
	}

	setState(state, error = null) {
		this.state = state;
		this.error = error;
		this.changed();
	}

	/** Plug each NIC into its network's switch (a new port before the switch is bridged, a spare one after). */
	async connect() {
		this.ports = [];
		for (const [n, nic] of this.nics.entries()) {
			const sw = this.range.switches.get(nic.net);
			this.ports.push(await sw.port(`${this.name}/eth${n}`, this.macOf(n), nic.ip));
		}
	}

	/** Give the box's switch ports back (it leaves a running range: main.js apply). */
	unplug() {
		for (const p of this.ports) p.sw.releasePort(p);
		this.ports = [];
	}

	/**
	 * The range's names changed (boxes added, removed or readdressed) while
	 * this box runs on: its hosts file's range lines (boot, or the
	 * container's ExtraHosts) swapped for the new ones, the rest kept.
	 * Lines are "ip<TAB>name".
	 */
	async updateHosts(before, after) {
		if (!this.sh || this.state !== "running") return;
		const files = this.root ? ["/etc/hosts", `${this.root}/etc/hosts`] : ["/etc/hosts"];
		// Plain sh (an image may have no awk or sed), and not a new file put in place: a container's
		// /etc/hosts is a bind mount, which can only be rewritten.
		const script = [
			`NL='\n'`,
			`D="$NL"${shq(before.join("\n"))}"$NL" T=/tmp/.webrange-hosts`,
			`for f in ${files.join(" ")}; do`,
			`[ -f "$f" ] || continue`,
			`: > $T`,
			`while IFS= read -r l || [ -n "$l" ]; do case "$D" in *"$NL$l$NL"*) ;; *) printf '%s\n' "$l" >> $T ;; esac; done < "$f"`,
			...(after.length ? [`printf '%s\n' ${shq(after.join("\n"))} >> $T`] : []),
			`cat $T > "$f"`,
			`done`,
			`rm -f $T`,
		].join("\n");
		const r = await this.sh(script).catch((e) => ({ exitCode: 1, stderr: e.message }));
		if (r.exitCode) console.warn(`[${this.name}] updating /etc/hosts exited ${r.exitCode}:`, r.stderr);
	}

	start() {
		this.ready = this.boot().catch((e) => {
			this.setState("failed", e.message);
			throw e;
		});
		return this.ready;
	}

	get archInfo() {
		if (this.local) {
			const d = this.range.local?.docker;
			return { label: `Your computer (${d?.engine === "vm" ? "the helper's VM" : "Docker"}${d?.arch ? `, ${d.os}/${d.arch}` : ""})`, engine: "docker", nixSystem: ARCHES[this.arch]?.nixSystem, bootSeconds: 2 };
		}
		return ARCHES[this.arch];
	}

	/**
	 * An image box that doesn't name its arch runs an amd64 image (one with no
	 * arm64 build, or `platform: amd64`) on the amd64 engine, a whole emulated
	 * x86 PC, rather than through qemu-user on arm64: it boots a minute or two
	 * later, but its programs run several times faster (qemu-user translates
	 * every new process from scratch; scripts/x86-bench.mjs). Not for boxes
	 * Ansible provisions (arm64 only), nor on a page that can't run QEMU.
	 */
	autoArch() {
		if (this.spec.arch != null || this.arch !== "arm64" || this.provision) return;
		if (normalizeArch(this.image.platform?.architecture) !== "amd64") return;
		if (ARCHES.amd64.needsIsolation && !self.crossOriginIsolated) return;
		this.arch = "amd64";
		this.autoArched = true;
		this.changed();
	}

	async boot() {
		// url: files download while the box boots (web-file.js); writing them waits for them.
		this.filesReady = withUrlBytes(this.spec.files ?? []);
		this.filesReady.catch(() => {});
		if (this.local) return this.bootLocal().catch((e) => {
			// Its networks no longer wait for it in Docker (one Docker refused stays out of the next ones).
			this.range.local?.removeBox(this);
			throw e;
		});
		const distro = DISTROS[this.spec.distro ?? "alpine"];
		if (!distro) throw new Error(`unknown distro ${this.spec.distro}`);
		if (this.archInfo.needsIsolation && !self.crossOriginIsolated)
			throw new Error("x86-64 boxes need the page served cross-origin isolated (COOP/COEP headers); reload, or see the README");
		// The kernel runs in its own Web Worker (box-worker.js for arm64,
		// qemu-worker.js for amd64), with the shared Nix store at /nix/store.
		let image;
		if (this.spec.build) await this.buildImage();
		else if (this.spec.image) {
			this.setState("pulling");
			try {
				this.image = await this.range.images.pull(this.spec.image, this.wantPlatform, (pr) => {
					this.progress = pr;
					this.changed();
				});
			} catch (e) {
				throw new Error(`pulling ${this.spec.image}: ${e.message}`);
			} finally {
				this.progress = null;
			}
		}
		if (this.isImage) {
			this.autoArch();
			this.setState("booting");
			image = { layers: this.image.layers, memory: this.image.memory, created: Date.parse(this.image.config?.created ?? "") || undefined };
			const imgArch = normalizeArch(this.image.platform?.architecture);
			if (this.arch !== "arm64" && imgArch !== this.arch)
				throw new Error(`${this.imageName} has no ${this.arch} image (got ${this.image.platform?.architecture}); use an arm64 box for it`);
		}
		this.vm = new RemoteVm({
			name: this.name,
			arch: this.arch,
			distro: this.arch === "arm64" ? await distroUrl(distro) : distro,
			mac: this.ports.length ? this.mac : undefined,
			macs: this.ports.map((_, n) => this.macOf(n)),
			ports: this.ports,
			tools: TOOLS,
			segment: isRouter(this.spec),
			memoryMiB: this.spec.memoryMiB ?? 256,
			image,
			log: (m) => console.debug(`[${this.name}]`, m),
			onGui: (stream) => this.gui.connect(stream),
		});
		for (const [basename, p] of this.range.store.memory) this.vm.addStorePath({ basename, ...p });
		await this.vm.booted;
		this.vm.exited.then((e) => {
			if (this.state !== "stopped") this.setState("stopped", e.reason ?? e.kind);
		});
		const sh = (this.sh = (cmd) => this.vm.exec("sh", ["-c", cmd], { user: "root" }));
		// The guest's own boot ran udhcpc on eth0, which the switch answers;
		// wait for that job, then name the box.
		if (this.archInfo.engine === "unkernel") {
			const r = await sh(NO_APK);
			if (r.exitCode) console.warn(`[${this.name}] removing apk exited ${r.exitCode}:`, r.stderr);
		}
		await sh("/usr/lib/kw/net wait");
		await sh(`hostname ${this.name} && echo ${this.name} > /etc/hostname`);
		await this.configureNetwork();
		if (this.isImage) await this.layOutImage();
		// Every box of the range resolves by name.
		const hosts = this.range.spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => `${n.ip}\t${b.name}`)).join("\n");
		await sh(`printf '%s\\n' ${shq(hosts)} >> /etc/hosts`);
		if (this.root) await sh(`printf '%s\\n' ${shq(hosts)} >> ${this.root}/etc/hosts`);
		// GUI apps need unkernel's vsock (the relay's link, kwvk's renderer); amd64 (QEMU) boxes have no display yet.
		const gui = this.archInfo.engine === "unkernel";
		if (gui) await this.startGui();
		this.bootedAt = Date.now();
		this.setState("installing");
		await Promise.all([gui && this.installSystem(), this.installPackages([...this.packages.keys()])]);
		// The range's files: after packages (a file wins over a package's link), before the image's command and init.
		await this.writeFiles();
		if (this.buildLog) await this.writeFiles([{ path: "/var/log/webrange-build.log", content: `${this.buildLog.join("\n")}\n` }]);
		// Ansible: after packages and files, before the image's command and init (which may start what it set up).
		if (this.provision?.state === "queued") await this.runAnsible();
		if (this.isImage) await this.startImage();
		this.setState("running");
		if (this.spec.init) {
			// Detached into its own session so services it starts outlive the exec.
			// In an image box it runs inside the image, as root (with the host's sh if the image has none).
			const inner = `setsid sh -c ${shq(this.spec.init)} </dev/null >/var/log/webrange-init.log 2>&1 & sleep 0.2`;
			const r = this.isImage && this.imageHasSh ? await this.enterSh(inner) : await sh(inner);
			if (r.exitCode) console.warn(`[${this.name}] init exited ${r.exitCode}:`, r.stderr);
		}
	}

	/**
	 * A box on the user's computer (local.js): Docker pulls or builds its
	 * image and runs it on the range's networks; the image's own command is
	 * the container's. Nix packages (for the image's machine) and files go
	 * in before it starts, `init` runs after.
	 */
	async bootLocal() {
		const vm = (this.vm = new LocalVm(this, this.range.local));
		await vm.boot({
			beforeRun: async () => {
				if (!this.packages.size) return null;
				this.setState("installing");
				const nix = await this.localPackages([...this.packages.keys()]);
				this.setState("booting");
				return nix;
			},
		});
		for (const [p, st] of this.packages) if (st.state === "linking") this.packages.set(p, { ...st, state: "ready" });
		const d = this.range.local.docker;
		this.arch = normalizeArch(d?.arch) ?? this.arch;
		vm.exited.then((e) => {
			if (this.state !== "stopped") this.setState("stopped", e.reason ?? e.kind);
		});
		this.sh = (cmd) => vm.exec("/bin/sh", ["-c", cmd], { user: "root" });
		this.imageHasSh = true;
		if (vm.gui) await this.startLocalGui().catch((e) => console.warn(`[${this.name}] GUI apps:`, e.message));
		this.bootedAt = Date.now();
		this.setState("running");
		if (this.spec.init) {
			// Detached, like in the browser; its output in /var/log/webrange-init.log in the container.
			const inner = `mkdir -p /var/log; if command -v setsid >/dev/null 2>&1; then setsid sh -c ${shq(this.spec.init)} </dev/null >/var/log/webrange-init.log 2>&1 & else sh -c ${shq(this.spec.init)} </dev/null >/var/log/webrange-init.log 2>&1 & fi; sleep 0.2`;
			const r = await this.sh(inner).catch((e) => ({ exitCode: 1, stderr: e.message }));
			if (r.exitCode) console.warn(`[${this.name}] init exited ${r.exitCode}:`, r.stderr);
		}
	}

	/**
	 * The box's `build:`: its image built from the Dockerfile (build/builder.js),
	 * or taken from the build cache. `build` holds the progress for the UI:
	 * { step, total, text, cached, output }, and `buildLog` the build's lines
	 * (written to /var/log/webrange-build.log inside the image once it runs).
	 */
	async buildImage() {
		this.setState("building");
		this.build = { step: 0, total: 0, text: "Reading the Dockerfile" };
		this.changed();
		this.range.builds ??= new Builds(this.range);
		try {
			const r = await this.range.builds.build(this.spec.build, this.wantPlatform, {
				name: this.name,
				onStatus: (st) => {
					this.build = { ...this.build, ...st };
					if (st.output === undefined && st.step != null) this.build.output = null;
					this.changed();
				},
			});
			this.image = r.image;
			this.buildLog = r.log;
		} catch (e) {
			throw new Error(`building: ${e.message}`);
		} finally {
			this.build = null;
		}
	}

	/**
	 * Lay the image out as the box's root: an overlay with a tmpfs upper
	 * layer over the read-only image (/webrange/image, oci-fs.js), with
	 * /proc, /sys, /dev and the Nix store inside, and the host's name,
	 * resolver and hosts file. Images built for another machine than the
	 * box run through qemu-user (QEMU_BINFMT).
	 */
	async layOutImage() {
		const R = IMAGE_ROOT;
		const script = [
			"set -e",
			`mkdir -p /webrange/rw ${R}`,
			...(this.archInfo.engine === "qemu" ? [
				// amd64: /webrange/image is this box's own writable ext2 disk of the image (qemu-worker.js),
				// so it is the root as it is. (Copying it off QEMU-wasm's 9p share into a tmpfs root, as
				// before, held the whole image in the guest's RAM and took minutes for big images.)
				`mountpoint -q /webrange/image || { echo "the image disk is not mounted" >&2; exit 1; }`,
				`mount --bind /webrange/image ${R}`,
			] : [
				"mount -t tmpfs -o mode=0755 webrange-rw /webrange/rw",
				"mkdir -p /webrange/rw/upper /webrange/rw/work",
				`mount -t overlay webrange-image -o lowerdir=/webrange/image,upperdir=/webrange/rw/upper,workdir=/webrange/rw/work ${R}`,
			]),
			`for d in proc sys dev etc nix/store; do [ -d ${R}/$d ] || mkdir -p ${R}/$d; done`,
			`[ -d ${R}/tmp ] || { mkdir -p ${R}/tmp; chmod 1777 ${R}/tmp; }`,
			`mount -t proc proc ${R}/proc`,
			`mount --rbind /sys ${R}/sys`,
			`mount --rbind /dev ${R}/dev`,
			`mount --bind /nix/store ${R}/nix/store`,
			`hostname > ${R}/etc/hostname`,
			`rm -f ${R}/etc/resolv.conf; cp /etc/resolv.conf ${R}/etc/resolv.conf 2>/dev/null || :`,
			// Docker gives every container a fresh hosts file; keep the image's localhost lines if it has them.
			`grep -q localhost ${R}/etc/hosts 2>/dev/null || printf '127.0.0.1\\tlocalhost\\n::1\\tlocalhost ip6-localhost ip6-loopback\\n' > ${R}/etc/hosts`,
			`for s in /bin/sh /bin/bash /busybox/sh; do [ -x ${R}$s ] || [ -L ${R}$s ] && echo has-sh && break; done; :`,
		].join("\n");
		const r = await this.sh(script);
		if (r.exitCode) throw new Error(`laying out the image: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
		this.imageHasSh = /has-sh/.test(r.stdout);
		const arch = this.image.platform?.architecture;
		if (arch && normalizeArch(arch) !== this.arch) await this.emulate(arch);
	}

	/** Run another machine's binaries through qemu-user from the Nix store. */
	async emulate(arch) {
		const fmt = QEMU_BINFMT[arch];
		if (!fmt) throw new Error(`${this.imageName} is built for ${arch}, which boxes can't run`);
		const [qarch, magic, mask] = fmt;
		this.emulated = arch;
		const store = this.range.store;
		const qemu = await store.resolve("qemu-user");
		this.progress = { done: 0, total: 1, bytes: 0, totalBytes: 0 };
		this.changed();
		try {
			await store.install([qemu], (pr) => {
				if (pr.phase !== "fetch") return;
				this.progress = pr;
				this.changed();
			});
		} finally {
			this.progress = null;
			this.changed();
		}
		for (const b of this.range.boxes.values()) b.vm?.refreshStore();
		// F: the kernel opens qemu now, so it works inside the image's root too (its loader is in /nix/store there).
		const d = "/proc/sys/fs/binfmt_misc";
		const r = await this.sh([
			"sleep 1.1",
			`[ -e ${d}/${qarch} ] && echo -1 > ${d}/${qarch}`,
			`[ -e ${d}/webrange-${qarch} ] || printf '%s\\n' ':webrange-${qarch}:M::${magic}:${mask}:${qemu}/bin/qemu-${qarch}:FP' > ${d}/register`,
			`cat ${d}/webrange-${qarch} >/dev/null`,
		].join("\n"));
		if (r.exitCode) throw new Error(`setting up qemu-${qarch}: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
	}

	/**
	 * The box's `files:` (range.js fileBytes): each written whole, in the
	 * box's root (the image's, for image boxes), with parent directories
	 * made, then its mode and owner set. The bytes go over base64 in
	 * chunks, small enough for any exec. Owner names are looked up in the
	 * root's own passwd and group files (an image's users, not the host's).
	 */
	async writeFiles(files = null) {
		files ??= await (this.filesReady ?? withUrlBytes(this.spec.files ?? [])).catch((e) => {
			throw new Error(`files: ${e.message}`);
		});
		const R = this.root, tmp = "/tmp/.webrange-file.b64";
		for (const f of files) {
			const b64 = bytesToBase64(fileBytes(f));
			const chunks = [];
			for (let i = 0; i < b64.length; i += CHUNK) chunks.push(`printf '%s' ${shq(b64.slice(i, i + CHUNK))} >> ${tmp}`);
			const write = [
				"set -e",
				// The parent directory, with symlinks resolved inside the root (an image's /var/run -> /run is its own /run).
				`R=${shq(R)} rest=${shq(f.path.replace(/^\/+/, ""))}`,
				...resolveSh(),
				// The file itself is replaced, never written through (a symlink there is removed).
				`p=$R$cur/$name; rm -f "$p"`,
				`base64 -d ${tmp} > "$p"`,
				`rm -f ${tmp}`,
				`chmod ${fileMode(f)} "$p"`,
			];
			if (f.owner) write.push(
				`o=${shq(f.owner)}; u=\${o%%:*}; g=; case $o in *:*) g=\${o#*:};; esac`,
				`uid=$(awk -F: -v n="$u" '$1==n{print $3; exit}' $R/etc/passwd 2>/dev/null); pg=$(awk -F: -v n="$u" '$1==n{print $4; exit}' $R/etc/passwd 2>/dev/null)`,
				`[ -n "$uid" ] || case $u in *[!0-9]*) echo "no user $u" >&2; exit 1;; *) uid=$u;; esac`,
				`if [ -n "$g" ]; then gid=$(awk -F: -v n="$g" '$1==n{print $3; exit}' $R/etc/group 2>/dev/null); [ -n "$gid" ] || case $g in *[!0-9]*) echo "no group $g" >&2; exit 1;; *) gid=$g;; esac; else gid=\${pg:-$uid}; fi`,
				`chown "$uid:$gid" "$p"`,
			);
			// Small files go in one exec; big ones send their chunks first.
			let r = await this.sh([`: > ${tmp}`, ...(chunks.length <= 1 ? chunks : [])].join("\n"));
			if (chunks.length > 1) for (const c of chunks) if (!r.exitCode) r = await this.sh(c);
			if (!r.exitCode) r = await this.sh(write.join("\n"));
			if (r.exitCode) console.warn(`[${this.name}] writing ${f.path} exited ${r.exitCode}:`, r.stderr);
		}
	}


	/**
	 * Run the range's playbook for this box (ansible.js): the project, the
	 * range's inventory and the extra vars written to ANSIBLE_DIR, then
	 * ansible-playbook --limit <box>, as root, in the image for image
	 * boxes. Its output goes to ANSIBLE_LOG; a failed run is shown on the
	 * box and the boot goes on.
	 */
	async runAnsible() {
		const set = (st) => {
			this.provision = { ...this.provision, ...st };
			this.changed();
		};
		const pkg = this.packages.get(ANSIBLE_PACKAGE);
		if (pkg?.state !== "ready") return set({ state: "failed", error: `the ${ANSIBLE_PACKAGE} package isn't installed${pkg?.error ? `: ${pkg.error}` : ""}` });
		const spec = this.range.spec;
		const ans = spec.ansible;
		const text = (path, content, mode) => ({ path: `${ANSIBLE_DIR}/${path}`, content, ...(mode ? { mode } : {}) });
		// Ansible runs its modules with /bin/sh: an image without one can't be provisioned.
		if (this.isImage && !this.imageHasSh) return set({ state: "failed", error: `${this.imageName} has no /bin/sh, which Ansible needs` });
		set({ state: "running", error: undefined, recap: undefined });
		this.setState("provisioning");
		await this.sh(`rm -rf ${this.root}${ANSIBLE_DIR}`);
		await this.writeFiles([
			...(ans.files ?? []).map((f) => ({ ...f, path: `${ANSIBLE_DIR}/${f.path}`, owner: undefined })),
			text(".webrange-inventory.json", inventoryOf(spec)),
			...(ans.vars && Object.keys(ans.vars).length ? [text(".webrange-vars.json", JSON.stringify(ans.vars), "600")] : []),
		]);
		const cmd = runCommand(spec, this.name);
		const started = Date.now();
		const r = this.isImage ? await this.enterSh(cmd) : await this.sh(cmd);
		const tail = (await this.sh(`tail -n 40 ${this.root}${ANSIBLE_LOG}`)).stdout ?? "";
		const recap = /^\S+\s+:\s+(ok=.*)$/m.exec(tail.slice(tail.lastIndexOf("PLAY RECAP")))?.[1]?.replace(/\s+/g, " ").trim();
		const secs = Math.round((Date.now() - started) / 1000);
		if (r.exitCode) {
			const why = tail.split("\n").filter((l) => /^(fatal|ERROR|failed:)|\[ERROR\]/.test(l)).at(-1) ?? tail.trim().split("\n").at(-1) ?? "";
			console.warn(`[${this.name}] ansible-playbook exited ${r.exitCode}:`, tail);
			set({ state: "failed", recap, secs, error: `ansible-playbook exited ${r.exitCode}${why ? `: ${why.slice(0, 300)}` : ""}` });
		} else set({ state: "ok", recap, secs });
	}

	/**
	 * The image's own command (ENTRYPOINT + CMD), detached, as its user, in
	 * its working directory and environment, like `docker run -d`. Its
	 * output goes to /var/log/webrange-image.log in the host and
	 * /webrange/image.log inside.
	 */
	async startImage() {
		const c = this.image.config ?? {};
		// `command` replaces CMD and keeps ENTRYPOINT, like docker run IMAGE COMMAND; a string runs through sh -c.
		const own = this.spec.command;
		const cmdPart = own == null ? (c.Cmd ?? []) : Array.isArray(own) ? own.map(String) : ["/bin/sh", "-c", String(own)];
		const argv = [...(c.Entrypoint ?? []), ...cmdPart];
		if (!argv.length) return;
		this.jail = jailOfImage(c, { command: own, env: this.spec.env });
		if (this.jail && this.archInfo.engine !== "qemu") return this.startJailFallback();
		let cmd = [ENTER, ...this.enterArgs(), "--", ...argv].map(shq).join(" ");
		if (this.jail) {
			// A CTF jail (jail.js): nsjail makes namespaces and cgroups of its own. Its own mount namespace with
			// the image as its real root (a chrooted process can't make user namespaces), and a fresh cgroup
			// with its own cgroup namespace, as a container would have.
			const cg = `/sys/fs/cgroup/webrange-image-${Date.now()}`;
			const r = await this.sh([
				"mountpoint -q /sys/fs/cgroup || mount -t cgroup2 cgroup2 /sys/fs/cgroup",
				`for c in cpu memory pids; do echo +$c > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null; done; mkdir -p ${cg}`,
			].join("\n"));
			if (r.exitCode) console.warn(`[${this.name}] the jail's cgroup:`, r.stderr);
			cmd = `sh -c ${shq(`echo $$ > ${cg}/cgroup.procs; exec ${[ENTER, "-n", ...this.enterArgs(), "--", ...argv].map(shq).join(" ")}`)}`;
		}
		const r = await this.sh(`setsid ${cmd} </dev/null >/var/log/webrange-image.log 2>&1 & echo $! > /run/webrange-image.pid; sleep 0.3`);
		if (r.exitCode) console.warn(`[${this.name}] image command exited ${r.exitCode}:`, r.stderr);
	}

	/**
	 * A jail image on an arm64 box, where nsjail can't run (qemu-user can't
	 * emulate its namespaces): socat from Nix on the jail's port runs its
	 * challenge as the jail would, without the sandbox (jail.js jailFallback).
	 */
	async startJailFallback() {
		const store = this.range.store;
		const socat = await store.resolve("socat");
		await store.install([socat]);
		for (const b of this.range.boxes.values()) b.vm?.refreshStore();
		const argv = jailFallback(this.jail, { socat: `${socat}/bin/socat`, enter: ENTER, root: `${IMAGE_ROOT}/srv` });
		if (!argv) {
			console.warn(`[${this.name}] ${this.imageName} runs nsjail, which arm64 boxes can't run; make it an amd64 box (arch: amd64)`);
			return;
		}
		console.info(`[${this.name}] ${this.imageName} is a CTF jail: nsjail can't run on arm64 boxes, so socat runs its challenge on port ${this.jail.port} without it`);
		// qemu-user (binfmt_misc) is found by its /nix/store path inside the jailed system too.
		const srv = `${IMAGE_ROOT}/srv`;
		const r = await this.sh([
			`sleep 1.1; mkdir -p ${srv}/nix/store && { mountpoint -q ${srv}/nix/store || mount --bind /nix/store ${srv}/nix/store; }`,
			`setsid ${argv.map(shq).join(" ")} </dev/null >/var/log/webrange-image.log 2>&1 & echo $! > /run/webrange-image.pid; sleep 0.3`,
		].join("\n"));
		if (r.exitCode) console.warn(`[${this.name}] the jail's socat exited ${r.exitCode}:`, r.stderr);
	}

	/**
	 * eth1, eth2, ...: a TAP each, carried to the page by tapvsock, with the
	 * spec's static address. Then forwarding (routers) and static routes to
	 * every other network reachable through routers (range.js routesFor).
	 */
	async configureNetwork() {
		const lines = [];
		const tapvsock = this.archInfo.extraNics === "tapvsock";
		for (const [n, nic] of this.nics.entries()) {
			if (n === 0) continue;
			const sn = parseSubnet(this.range.spec.networks.find((x) => x.name === nic.net)?.subnet);
			// amd64 boxes have real virtio-net cards for eth1+ (MAC set by QEMU).
			if (tapvsock) lines.push(
				`setsid /opt/webrange/tapvsock eth${n} ${NIC_PORT_BASE + n} </dev/null >>/var/log/webrange-eth${n}.log 2>&1 &`,
				`for i in $(seq 50); do [ -e /sys/class/net/eth${n} ] && break; sleep 0.1; done`,
				`ip link set dev eth${n} address ${this.macOf(n)}`,
			);
			lines.push(
				`ip addr add ${nic.ip}/${sn.prefix} dev eth${n}`,
				`ip link set dev eth${n} up`,
			);
		}
		if (isRouter(this.spec)) lines.push("sysctl -qw net.ipv4.ip_forward=1");
		for (const r of routesFor(this.range.spec, this.name)) lines.push(`ip route replace ${r.subnet} via ${r.via} dev ${r.dev}`);
		if (!lines.length) return;
		const r = await this.sh(lines.join("\n"));
		if (r.exitCode) console.warn(`[${this.name}] network setup exited ${r.exitCode}:`, r.stderr);
	}

	/**
	 * The box's side of GUI apps: the session environment in every login
	 * shell, and wland's relay, which binds $XDG_RUNTIME_DIR/wayland-0 now
	 * and dials the page only when the first app connects. X11 apps go
	 * through xwayland-satellite on :0 when it is installed (with Xwayland).
	 */
	/**
	 * A TCP connection from this box to host:port (remote-vm.js openTcp), for
	 * the page's web browser windows. arm64 boxes connect through tcpvsock,
	 * which starts the first time it's needed (an idle box runs nothing).
	 */
	async openTcp(host, port, { tls = false, servername = host } = {}) {
		if (!["running", "installing", "provisioning"].includes(this.state)) throw new Error(`${this.name} is not running`);
		// SNI is a DNS name: none for an IP literal (or one with spaces, which the helper's line can't carry).
		const sni = tls && servername && !/^[\d.]+$|:|\s/.test(servername) ? servername.replace(/^\[|\]$/g, "") : null;
		const opts = { tls, servername: sni };
		try {
			return await this.vm.openTcp(host, port, opts);
		} catch (e) {
			// A box on your computer connects from its sidecar, which is always up: a refusal is the server's.
			if (e.code !== "ECONNREFUSED" || this.local) throw e;
		}
		this.tcpHelper ??= this.sh(`pgrep -x tcpvsock >/dev/null || setsid /opt/webrange/tcpvsock ${TCP_PORT} </dev/null >>/var/log/webrange-tcpvsock.log 2>&1 &`)
			.finally(() => (this.tcpHelper = null));
		await this.tcpHelper;
		for (let i = 0; ; i++) {
			try {
				return await this.vm.openTcp(host, port, opts);
			} catch (e) {
				if (e.code !== "ECONNREFUSED" || i >= 20) throw e;
				await new Promise((r) => setTimeout(r, 100));
			}
		}
	}

	async startGui() {
		const env = Object.entries(this.guiEnv).map(([k, v]) => `export ${k}=${shq(v)}`).join("\n");
		const X = GUI_ENV.XDG_RUNTIME_DIR;
		const relay = `XDG_RUNTIME_DIR=${X} PATH=/usr/local/bin:$PATH setsid /opt/webrange/wlandr --link vsock:2:${GUI_PORT} --link-on-demand ` +
			`--display ${GUI_ENV.WAYLAND_DISPLAY} --external-buffers --xwayland /etc/webrange/xwayland-satellite --xwayland-display 0 </dev/null >>/var/log/wland.log 2>&1 &`;
		const r = await this.sh([
			// Readable by everyone: the box's terminals log in as its user (uid 1000), not root.
			`mkdir -p /etc/webrange /usr/share/fonts /etc/profile.d && mkdir -p -m 1777 /var/cache/fontconfig /tmp/.X11-unix`,
			`printf '%s\\n' ${shq(env)} > /etc/profile.d/webrange-gui.sh`,
			`printf '%s' ${shq(FONTS_CONF)} > /etc/webrange/fonts.conf`,
			// The relay wants its X11 helper executable at startup; the package may come later.
			`printf '#!/bin/sh\\nexec /usr/local/bin/xwayland-satellite "$@"\\n' > /etc/webrange/xwayland-satellite`,
			`chmod +x /etc/webrange/xwayland-satellite`,
			`mkdir -p /usr/lib/kw/x86_64 && cp /opt/webrange/kwvk-x86_64.so /usr/lib/kw/x86_64/libvulkan_kw.so`,
			`printf '%s\\n' ${shq(KWVK_X86_JSON)} > ${VK_ICD_X86}`,
			// The session (runtime dir, relay, Xwayland) belongs to the user the terminals log in as:
			// the box's uid-1000 user, or root in an image box (whose shells enter as root or the image's user).
			this.root ? `U=root` : `U=$(awk -F: '$3==1000{print $1; exit}' /etc/passwd); [ -n "$U" ] || U=root`,
			`touch /var/log/wland.log && chown "$U" /var/log/wland.log`,
			`mkdir -p -m 700 ${X} && chown "$U" ${X} && chmod 700 ${X}`,
			`if [ "$U" = root ]; then ${relay} else su -s /bin/sh "$U" -c ${shq(relay)}; fi`,
			// An image box's programs see the same session: the sockets and our files inside its root.
			...(this.root ? [
				`R=${this.root}; mkdir -p -m 700 $R${X} && mount --bind ${X} $R${X}`,
				`mkdir -p -m 1777 $R/tmp/.X11-unix && mount --bind /tmp/.X11-unix $R/tmp/.X11-unix`,
				`mkdir -p $R/etc/webrange $R/usr/share/fonts $R/etc/profile.d && mkdir -p -m 1777 $R/var/cache/fontconfig`,
				`cp /etc/webrange/fonts.conf $R/etc/webrange/ && cp /etc/profile.d/webrange-gui.sh $R/etc/profile.d/`,
				// The Vulkan ICD at the same paths (glibc images can load it).
				`mkdir -p $R/usr/lib/kw $R/usr/share/vulkan/icd.d && cp -a /usr/lib/kw/libvulkan_kw.so /usr/lib/kw/x86_64 $R/usr/lib/kw/ && cp ${VK_ICD} $R/usr/share/vulkan/icd.d/ && cp ${VK_ICD_X86} $R/etc/webrange/`,
			] : []),
		].join("\n"));
		if (r.exitCode) console.warn(`[${this.name}] GUI setup exited ${r.exitCode}:`, r.stderr);
	}

	/** SYSTEM_PACKAGES: fetched and linked like the range's own, quietly. */
	async installSystem() {
		const store = this.range.store;
		try {
			const roots = await Promise.all(SYSTEM_PACKAGES.map((p) => store.resolve(p)));
			await store.install(roots, () => {});
			for (const b of this.range.boxes.values()) b.vm?.refreshStore();
			const lib = `${this.root}${GUI_ENV.LD_LIBRARY_PATH}`;
			const wl = roots.map((r) => `[ -e ${r}/lib/libwayland-client.so.0 ] && ln -sf ${r}/lib/libwayland-client.so.0 ${lib}/`);
			await this.sh(`sleep 1.1; mkdir -p ${lib}; ${[...roots.map((r) => linkCmd(r, this.root)), ...wl].join("; ")}; true`);
		} catch (e) {
			console.warn(`[${this.name}] system packages:`, e.message);
		}
	}

	/**
	 * Fetch Nix packages into the shared store (once per browser when OPFS
	 * keeps them) and put their programs on PATH in the box. Failures are
	 * recorded per package; the box runs anyway.
	 */
	async installPackages(specs) {
		if (!specs.length) return;
		if (this.local) {
			const nix = await this.localPackages(specs);
			if (!nix) return;
			const r = await this.vm.nixAdd(nix).then(() => null, (e) => e);
			for (const p of specs) if (this.packages.get(p)?.state === "linking") this.setPackage(p, r ? { state: "failed", error: r.message } : { state: "ready" });
			return;
		}
		const roots = await this.fetchPackages(specs, this.archInfo.nixSystem, async (closure) => {
			// amd64 boxes copy what they use into QEMU's memory (qemu-worker.js).
			await this.vm.syncStore(closure.map((p) => p.slice("/nix/store/".length)));
		});
		if (!roots) return;
		for (const b of this.range.boxes.values()) b.vm?.refreshStore();
		const set = (p, st) => this.setPackage(p, st);
		// Programs go where every shell and exec() already look.
		// In an image box, into the image's /usr/local/bin (its /nix/store is the host's).
		const links = [
			...roots.map(([, r]) => linkCmd(r, this.root)),
			// An x86-64 glibc (the glibc-x86_64 package) on an arm64 box: its loader where x86-64 programs look for it, for qemu-user.
			...roots.filter(([, r]) => /-glibc-\d[\w.-]*$/.test(r) && this.arch === "arm64").map(([, r]) => `[ -e ${r}/lib/ld-linux-x86-64.so.2 ] && mkdir -p ${this.root}/lib64 && ln -sf ${r}/lib/ld-linux-x86-64.so.2 ${this.root}/lib64/`),
		].join("; ");
		const r = await this.sh(`sleep 1.1; mkdir -p ${this.root}/usr/local/bin; ${links}; true`);
		for (const [p] of roots) set(p, r.exitCode ? { state: "failed", error: r.stderr } : { state: "ready" });
		this.range.onStoreChanged?.();
	}

	/** Update a package's install state (unless it was removed meanwhile). */
	setPackage(p, st) {
		if (!this.packages.has(p)) return;
		this.packages.set(p, { ...this.packages.get(p), ...st });
		this.changed();
	}

	/**
	 * Resolve packages for `system` and fetch their closures into the
	 * range's store (progress on the box), then `after(closure)`. Resolves
	 * [[spec, storePath]] of those that got this far, each now "linking",
	 * or null when none did; failures are recorded per package.
	 */
	async fetchPackages(specs, system, after = async () => {}) {
		const store = this.range.store;
		const set = (p, st) => this.setPackage(p, st);
		const roots = [];
		for (const p of specs) {
			set(p, { state: "resolving", error: undefined });
			try {
				const storePath = await store.resolve(p, system);
				set(p, { state: "downloading", storePath });
				roots.push([p, storePath]);
			} catch (e) {
				set(p, { state: "failed", error: e.message });
			}
		}
		if (!roots.length) return null;
		try {
			const closure = await store.install(roots.map(([, r]) => r), (pr) => {
				if (pr.phase !== "fetch") return;
				this.progress = pr;
				this.changed();
			});
			await after(closure);
		} catch (e) {
			for (const [p] of roots) set(p, { state: "failed", error: e.message });
			return null;
		} finally {
			this.progress = null;
			this.changed();
		}
		for (const [p] of roots) set(p, { state: "linking" });
		return roots;
	}

	/**
	 * Packages for a box on your computer: built for its image's machine
	 * (x86_64-linux for an amd64 image, whatever the page runs on), fetched
	 * and checked in the page's store as for any box, then sent to the
	 * helper's Nix volume (once per computer). Resolves what the helper puts
	 * in the container ({ paths: the closure's basenames, links: programs
	 * onto PATH }), or null when no package got that far.
	 */
	async localPackages(specs) {
		const arch = normalizeArch(this.image?.platform?.architecture);
		const system = ARCHES[arch]?.nixSystem;
		if (!system) {
			for (const p of specs) this.setPackage(p, { state: "failed", error: `no Nix packages for ${this.image?.platform?.architecture ?? "this"} images (amd64 and arm64 only)` });
			return null;
		}
		let closure = [];
		// With GUI apps (a helper that carries them), a font too, as every box in the browser gets (SYSTEM_PACKAGES).
		if (this.range.local?.gui) specs = [...new Set([...specs, "dejavu_fonts"])];
		const roots = await this.fetchPackages(specs, system, async (c) => {
			closure = c;
			await this.range.local.nixUpload(this.range.store, c, (pr) => {
				this.progress = { phase: "fetch", ...pr, name: "copying to your computer" };
				this.changed();
			});
		});
		if (!roots) return null;
		return { paths: closure.map((p) => p.slice("/nix/store/".length)), links: await storeLinks(this.range.store, roots.map(([, r]) => r)) };
	}

	/** Add a package to this box now, and to the range spec (and its link). */
	async addPackage(p) {
		p = p.trim();
		if (!p || this.packages.has(p)) return;
		this.spec.packages = [...(this.spec.packages ?? []), p];
		this.packages.set(p, { state: "queued" });
		this.changed();
		await this.range.save();
		await this.ready?.catch(() => {});
		if (this.state === "failed" || this.state === "stopped") return;
		await this.installPackages([p]);
	}

	/** Remove a package from this box's PATH and from the range spec (the shared store keeps it). */
	async removePackage(p) {
		const st = this.packages.get(p);
		this.packages.delete(p);
		this.spec.packages = (this.spec.packages ?? []).filter((x) => x !== p);
		this.changed();
		await this.range.save();
		if (st?.storePath && this.sh) {
			const r = st.storePath;
			await this.sh(`for l in ${this.root}/usr/local/bin/*; do case "$(readlink "$l")" in ${r}/*) rm -f "$l";; esac; done; true`);
		}
	}

	/** Stop the kernel and drop the worker. */
	stop() {
		this.state = "stopped";
		this.gui.dispose();
		this.vm?.terminate();
		this.changed();
	}
}
