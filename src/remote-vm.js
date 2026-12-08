// The page side of a box running in a worker: box-worker.js (arm64,
// unkernel) or qemu-worker.js (amd64, QEMU), which speak the same messages.
// Boots it, wires its NICs to switch ports, and offers the slice of
// unkernel's KernelInstance API the range uses (exec, spawn on a pty,
// exited).

import { ARCHES, DEFAULT_ARCH } from "./arch.js";

const SDK_URL = new URL("../vendor/unkernel/web.mjs", import.meta.url).href;

export class RemoteVm {
	/**
	 * @param {object} opts
	 * @param {string} opts.name
	 * @param {string} [opts.arch] "arm64" (default) or "amd64" (arch.js)
	 * @param {string} [opts.distro] absolute URL of the distro image (arm64)
	 * @param {number} [opts.memoryMiB]
	 * @param {string} [opts.mac] eth0's MAC
	 * @param {string[]} [opts.macs] every NIC's MAC (amd64)
	 * @param {import("./switch.js").SwitchPort[]} [opts.ports] switch port per NIC (eth0, eth1, ...)
	 * @param {Record<string,string>} [opts.tools] files for /opt/webrange: name -> URL
	 * @param {{ entries: object[] }} [opts.image] amd64: a root file system shared at /webrange/image (qemu-worker.js writeImage)
	 * @param {boolean} [opts.segment] split TSO frames into MTU-sized segments on eth0 (routers; segment.js)
	 * @param {object} [opts.image] a container image to serve at /webrange/image: { layers, memory?, created? } (oci-fs.js)
	 * @param {(msg: string) => void} [opts.log]
	 */
	static async boot(opts) {
		const vm = new RemoteVm(opts);
		await vm.booted;
		return vm;
	}

	constructor({ name, arch = DEFAULT_ARCH, distro, memoryMiB, mac, macs, ports = [], tools, segment, image, log }) {
		this.name = name;
		this.arch = arch;
		const a = ARCHES[arch];
		this.worker = new Worker(a.worker, { type: "module", name: `box:${name}` });
		this.nextId = 1;
		this.pending = new Map(); // id -> {resolve, reject}
		this.ptys = new Map(); // id -> RemotePty
		this.log = log ?? (() => {});
		let resolveExit;
		this.exited = new Promise((r) => (resolveExit = r));
		this.booted = new Promise((resolve, reject) => {
			this.worker.onmessage = ({ data: m }) => {
				switch (m.t) {
					case "booted": return resolve();
					case "boot-error": return reject(new Error(m.message));
					case "frame": return ports[m.nic ?? 0]?.send(new Uint8Array(m.buf));
					case "log": return this.log(m.msg);
					case "exited": return resolveExit(m.exit);
					case "exec-done": return this.settle(m.id, m.error, m.result);
					case "spawned": return this.settle(m.id, m.error, m.pid);
					case "pty-out": return this.ptys.get(m.id)?.push(new Uint8Array(m.data));
					case "pty-end": return this.ptys.get(m.id)?.end(m.end);
				}
			};
			this.worker.onerror = (e) => reject(new Error(e.message || `worker for ${name} failed`));
		});
		// Frames the switch delivers to this box cross into the worker (transferred).
		ports.forEach((port, nic) => port?.attach({ receiveFrame: (frame) => {
			const buf = frame.buffer.byteLength === frame.byteLength ? frame.buffer : frame.slice().buffer;
			this.worker.postMessage({ t: "frame", nic, buf }, [buf]);
		} }));
		const opts = a.engine === "qemu"
			? { name, engine: a.engineUrl, guest: a.guestUrl, memoryMiB, macs: macs ?? [mac], nics: ports.length, image, bootTimeoutMs: 240000, debug: !!globalThis.WEBRANGE_DEBUG }
			: { sdk: SDK_URL, distro, memoryMiB, mac, nics: ports.length, tools, segment, image };
		this.worker.postMessage({ t: "boot", opts });
	}

	call(msg) {
		const id = this.nextId++;
		return [id, new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.worker.postMessage({ ...msg, id });
		})];
	}

	settle(id, error, value) {
		const p = this.pending.get(id);
		this.pending.delete(id);
		if (error) p?.reject(new Error(error));
		else p?.resolve(value);
	}

	/** Like KernelInstance.exec(): resolves {stdout, stderr, exitCode, signal}. */
	exec(file, args = [], options = {}) {
		return this.call({ t: "exec", file, args, options })[1];
	}

	/** Like KernelInstance.spawn() on a pty: a login shell when `file` is undefined. */
	async spawn(file, args, options = {}) {
		const id = this.nextId++;
		const pty = new RemotePty(this, id, options);
		this.ptys.set(id, pty);
		const done = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
		this.worker.postMessage({ t: "spawn", id, file, args, options });
		try {
			pty.pid = await done;
		} catch (e) {
			this.ptys.delete(id);
			throw e;
		}
		return pty;
	}

	/** A store path the page kept in memory (no OPFS): give this box its own copy. */
	addStorePath(path) {
		this.worker.postMessage({ t: "store-add", path });
	}

	/**
	 * Make store paths (basenames) visible in this box's /nix/store. arm64
	 * boxes read the whole shared store already; amd64 boxes copy each path
	 * into QEMU's memory, so they are told which ones they use.
	 */
	syncStore(basenames) {
		if (ARCHES[this.arch].engine !== "qemu") return Promise.resolve();
		return this.call({ t: "store-sync", paths: basenames })[1];
	}

	/** The page installed paths into OPFS: drop cached "not there" answers. */
	refreshStore() {
		this.worker.postMessage({ t: "store-refresh" });
	}

	terminate() {
		this.worker.terminate();
		for (const pty of [...this.ptys.values()]) pty.end({ type: "terminated" });
		for (const p of this.pending.values()) p.reject(new Error(`${this.name} was stopped`));
		this.pending.clear();
	}
}

class RemotePty {
	constructor(vm, id, { cols = 80, rows = 24 } = {}) {
		this.vm = vm;
		this.id = id;
		this.cols = cols;
		this.rows = rows;
		this.pid = 0;
		let ctl;
		this.output = new ReadableStream({ start: (c) => (ctl = c) });
		this.ctl = ctl;
		this.ended = new Promise((r) => (this.resolveEnd = r));
	}
	push(bytes) {
		this.ctl.enqueue(bytes);
	}
	end(info) {
		this.vm.ptys.delete(this.id);
		try { this.ctl.close(); } catch {}
		this.resolveEnd(info);
	}
	async write(data) {
		const bytes = typeof data === "string" ? new TextEncoder().encode(data) : Uint8Array.from(data);
		this.vm.worker.postMessage({ t: "pty-in", id: this.id, data: bytes.buffer }, [bytes.buffer]);
	}
	resize(cols, rows) {
		this.cols = cols;
		this.rows = rows;
		this.vm.worker.postMessage({ t: "pty-resize", id: this.id, cols, rows });
	}
	async close() {
		this.vm.worker.postMessage({ t: "pty-close", id: this.id });
	}
}
