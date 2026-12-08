// One box of a running range: its kernel (in a worker, remote-vm.js), its
// switch port, its Nix packages and their install state. UI pieces
// subscribe with box.listeners and read the fields below.

import { RemoteVm } from "./remote-vm.js";
import { ARCHES, normalizeArch } from "./arch.js";
import { NIC_PORT_BASE, boxMac, isRouter, parseSubnet, routesFor } from "./range.js";

const DISTROS = { alpine: new URL("../vendor/distros/alpine.erofs", import.meta.url).href };
/** Guest helpers served at /opt/webrange (box-worker.js). */
const TOOLS = { tapvsock: new URL("../vendor/tapvsock/tapvsock", import.meta.url).href };
export const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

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
		/** "arm64" or "amd64" (arch.js); unknown names are config errors, so default here. */
		this.arch = normalizeArch(spec.arch) ?? "arm64";
		this.vm = null;
		/** Switch port per NIC (eth0, eth1, ...). */
		this.ports = [];
		this.sh = null;
		this.ready = null;
		/** booting | installing | running | failed | stopped */
		this.state = "booting";
		this.error = null;
		/** Package spec -> { state: queued|resolving|downloading|linking|ready|failed, storePath?, error? } */
		this.packages = new Map((spec.packages ?? []).map((p) => [p, { state: "queued" }]));
		/** Download progress of the current install: { done, total, bytes, totalBytes } or null. */
		this.progress = null;
		this.bootedAt = null;
		this.listeners = new Set();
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

	/** Plug each NIC into its network's switch (before the switches are bridged). */
	async connect() {
		this.ports = [];
		for (const [n, nic] of this.nics.entries()) {
			const sw = this.range.switches.get(nic.net);
			this.ports.push(await sw.addPort(`${this.name}/eth${n}`, this.macOf(n), nic.ip));
		}
	}

	start() {
		this.ready = this.boot().catch((e) => {
			this.setState("failed", e.message);
			throw e;
		});
		return this.ready;
	}

	get archInfo() {
		return ARCHES[this.arch];
	}

	async boot() {
		const distro = DISTROS[this.spec.distro ?? "alpine"];
		if (!distro) throw new Error(`unknown distro ${this.spec.distro}`);
		if (this.archInfo.needsIsolation && !self.crossOriginIsolated)
			throw new Error("x86-64 boxes need the page served cross-origin isolated (COOP/COEP headers); reload, or see the README");
		// The kernel runs in its own Web Worker (box-worker.js for arm64,
		// qemu-worker.js for amd64), with the shared Nix store at /nix/store.
		this.vm = new RemoteVm({
			name: this.name,
			arch: this.arch,
			distro,
			mac: this.ports.length ? this.mac : undefined,
			macs: this.ports.map((_, n) => this.macOf(n)),
			ports: this.ports,
			tools: TOOLS,
			segment: isRouter(this.spec),
			memoryMiB: this.spec.memoryMiB ?? 256,
			log: (m) => console.debug(`[${this.name}]`, m),
		});
		for (const [basename, p] of this.range.store.memory) this.vm.addStorePath({ basename, ...p });
		await this.vm.booted;
		this.vm.exited.then((e) => {
			if (this.state !== "stopped") this.setState("stopped", e.reason ?? e.kind);
		});
		const sh = (this.sh = (cmd) => this.vm.exec("sh", ["-c", cmd], { user: "root" }));
		// The guest's own boot ran udhcpc on eth0, which the switch answers;
		// wait for that job, then name the box.
		await sh("/usr/lib/kw/net wait");
		await sh(`hostname ${this.name} && echo ${this.name} > /etc/hostname`);
		await this.configureNetwork();
		// Every box of the range resolves by name.
		const hosts = this.range.spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => `${n.ip}\t${b.name}`)).join("\n");
		await sh(`printf '%s\\n' ${shq(hosts)} >> /etc/hosts`);
		this.bootedAt = Date.now();
		this.setState("installing");
		await this.installPackages([...this.packages.keys()]);
		this.setState("running");
		if (this.spec.init) {
			// Detached into its own session so services it starts outlive the exec.
			const r = await sh(`setsid sh -c ${shq(this.spec.init)} </dev/null >/var/log/webrange-init.log 2>&1 & sleep 0.2`);
			if (r.exitCode) console.warn(`[${this.name}] init exited ${r.exitCode}:`, r.stderr);
		}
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
	 * Fetch Nix packages into the shared store (once per browser when OPFS
	 * keeps them) and put their programs on PATH in the box. Failures are
	 * recorded per package; the box runs anyway.
	 */
	async installPackages(specs) {
		if (!specs.length) return;
		const store = this.range.store;
		const set = (p, st) => {
			if (!this.packages.has(p)) return; // removed meanwhile
			this.packages.set(p, { ...this.packages.get(p), ...st });
			this.changed();
		};
		const roots = [];
		for (const p of specs) {
			set(p, { state: "resolving", error: undefined });
			try {
				const storePath = await store.resolve(p, this.archInfo.nixSystem);
				set(p, { state: "downloading", storePath });
				roots.push([p, storePath]);
			} catch (e) {
				set(p, { state: "failed", error: e.message });
			}
		}
		if (!roots.length) return;
		try {
			const closure = await store.install(roots.map(([, r]) => r), (pr) => {
				if (pr.phase !== "fetch") return;
				this.progress = pr;
				this.changed();
			});
			// amd64 boxes copy what they use into QEMU's memory (qemu-worker.js).
			await this.vm.syncStore(closure.map((p) => p.slice("/nix/store/".length)));
		} catch (e) {
			for (const [p] of roots) set(p, { state: "failed", error: e.message });
			return;
		} finally {
			this.progress = null;
			this.changed();
		}
		for (const b of this.range.boxes.values()) b.vm?.refreshStore();
		for (const [p] of roots) set(p, { state: "linking" });
		// Programs go where every shell and exec() already look.
		const links = roots.map(([, r]) => `for f in ${r}/bin/* ${r}/sbin/*; do [ -e "$f" ] && ln -sf "$f" /usr/local/bin/; done`).join("; ");
		const r = await this.sh(`sleep 1.1; mkdir -p /usr/local/bin; ${links}; true`);
		for (const [p] of roots) set(p, r.exitCode ? { state: "failed", error: r.stderr } : { state: "ready" });
		this.range.onStoreChanged?.();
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
			await this.sh(`for l in /usr/local/bin/*; do case "$(readlink "$l")" in ${r}/*) rm -f "$l";; esac; done; true`);
		}
	}

	/** Stop the kernel and drop the worker. */
	stop() {
		this.state = "stopped";
		this.vm?.terminate();
		this.changed();
	}
}
