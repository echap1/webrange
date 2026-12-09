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
	 * @param {boolean} [opts.io] arm64: a writable in-memory file system at /webrange/io the guest writes and the page reads (ioRead; Dockerfile builds)
	 * @param {(msg: string) => void} [opts.log]
	 * @param {(stream: {readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, close(): void}) => void} [opts.onGui]
	 *        the guest's wland relay connected: a byte stream for the page's compositor (gui.js)
	 */
	static async boot(opts) {
		const vm = new RemoteVm(opts);
		await vm.booted;
		return vm;
	}

	constructor({ name, arch = DEFAULT_ARCH, distro, memoryMiB, mac, macs, ports = [], tools, segment, image, io, log, onGui }) {
		this.name = name;
		this.arch = arch;
		const a = ARCHES[arch];
		this.worker = new Worker(a.worker, { type: "module", name: `box:${name}` });
		this.nextId = 1;
		this.pending = new Map(); // id -> {resolve, reject}
		this.ptys = new Map(); // id -> RemotePty
		this.log = log ?? (() => {});
		this.onGui = onGui ?? null;
		this.guis = new Map(); // id -> ReadableStream controller
		this.tcps = new Map(); // id -> { opened, ctl }
		let resolveExit;
		this.exited = new Promise((r) => (resolveExit = r));
		this.booted = new Promise((resolve, reject) => {
			this.worker.onmessage = ({ data: m }) => {
				switch (m.t) {
					case "booted":
						/** Guest Vulkan is on (the browser has a WebGPU adapter); else programs draw on the CPU. */
						this.vk = !!m.vk;
						return resolve();
					case "boot-error": return reject(new Error(m.message));
					case "frame": return ports[m.nic ?? 0]?.send(new Uint8Array(m.buf));
					case "log": return this.log(m.msg);
					case "exited": return resolveExit(m.exit);
					case "exec-done": return this.settle(m.id, m.error, m.result);
					case "spawned": return this.settle(m.id, m.error, m.pid);
					case "pty-out": return this.ptys.get(m.id)?.push(new Uint8Array(m.data));
					case "pty-end": return this.ptys.get(m.id)?.end(m.end);
					case "tcp-opened": return this.tcpOpened(m.id, m.error, m.info);
					case "tcp-data": return this.tcps.get(m.id)?.ctl.enqueue(new Uint8Array(m.data));
					case "tcp-end": return this.tcpEnded(m.id);
					case "gui-open": return this.openGui(m.id);
					case "gui-data": return this.guis.get(m.id)?.enqueue(new Uint8Array(m.data));
					case "gui-end": {
						const c = this.guis.get(m.id);
						this.guis.delete(m.id);
						try { c?.close(); } catch {}
						return;
					}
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
			: { sdk: SDK_URL, distro, memoryMiB, mac, nics: ports.length, tools, segment, image, io, vk: !io };
		this.worker.postMessage({ t: "boot", opts });
	}

	/** The relay connected: hand the page's compositor a byte stream over the worker's vsock connection. */
	openGui(id) {
		if (!this.onGui) return void this.worker.postMessage({ t: "gui-close", id });
		let ctl;
		const readable = new ReadableStream({ start: (c) => (ctl = c) });
		this.guis.set(id, ctl);
		const close = () => {
			if (!this.guis.delete(id)) return;
			try { ctl.close(); } catch {}
			this.worker.postMessage({ t: "gui-close", id });
		};
		const writable = new WritableStream({
			write: (chunk) => {
				const bytes = chunk.slice();
				this.worker.postMessage({ t: "gui-send", id, data: bytes.buffer }, [bytes.buffer]);
			},
			close,
			abort: close,
		});
		this.onGui({ readable, writable, close });
	}

	/**
	 * A TCP connection from inside the box (its addresses, routes, /etc/hosts
	 * and resolver) to `host`:`port`: arm64 boxes through tcpvsock, amd64
	 * boxes through wragent. Rejects with the box's error (an Error with
	 * `code` "ECONNREFUSED" when the arm64 helper isn't running yet).
	 * `shut()` ends the sending side (the box half-closes), `close()` both.
	 * With `tls`, the box speaks TLS to the server (SNI `servername`) and the
	 * page gets the plaintext; `conn.tls` is "version|cipher|verified|subject".
	 * @returns {Promise<{ readable: ReadableStream<Uint8Array>, write(bytes: Uint8Array): void, shut(): void, close(): void, tls?: string }>}
	 */
	openTcp(host, port, { tls = false, servername = null } = {}) {
		const id = this.nextId++;
		let ctl;
		const readable = new ReadableStream({ start: (c) => (ctl = c), cancel: () => close() });
		const close = () => {
			if (!this.tcps.delete(id)) return;
			try { ctl.close(); } catch {}
			this.worker.postMessage({ t: "tcp-close", id });
		};
		const conn = {
			readable,
			write: (bytes) => {
				const b = bytes.slice();
				this.worker.postMessage({ t: "tcp-send", id, data: b.buffer }, [b.buffer]);
			},
			shut: () => this.worker.postMessage({ t: "tcp-shut", id }),
			close,
		};
		return new Promise((resolve, reject) => {
			this.tcps.set(id, { ctl, opened: (error, info) => {
				if (!error) return resolve(tls ? Object.assign(conn, { tls: info || "" }) : conn);
				this.tcps.delete(id);
				reject(Object.assign(new Error(error), error === "ECONNREFUSED" ? { code: error } : {}));
			} });
			this.worker.postMessage({ t: "tcp-open", id, host, port, tls, servername });
		});
	}

	tcpOpened(id, error, info) {
		const c = this.tcps.get(id);
		const f = c?.opened;
		if (c) c.opened = null;
		f?.(error, info);
	}

	tcpEnded(id) {
		const c = this.tcps.get(id);
		if (!c) return;
		this.tcps.delete(id);
		if (c.opened) return void c.opened("connection closed");
		try { c.ctl.close(); } catch {}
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

	/** The guest Vulkan renderer's state ({status, stats}: unkernel's vm.vk), or null status where the worker has no WebGPU. */
	vkStatus() {
		return this.call({ t: "vk-status" })[1];
	}

	/** A guest Vulkan swapchain image (wland's external buffer ref) as an ImageBitmap, or null (gui.js). */
	vkImage(ref) {
		return this.call({ t: "vk-image", ref })[1];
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

	/**
	 * A file the guest wrote in /webrange/io (opts.io). The guest owns that
	 * directory: the page only reads it (changes from this side would leave
	 * the guest's view of it stale).
	 */
	async ioRead(path) {
		const buf = await this.call({ t: "io-read", path })[1];
		return new Uint8Array(buf);
	}

	/** Files for the guest ([{ path, data: Uint8Array, mode? }]), served read-only at `path` while the box runs. */
	mountFiles(path, files) {
		return this.call({ t: "mount-files", path, files })[1];
	}

	/** Serve a container image's merged layers ({ layers, memory? }, oci-fs.js) read-only at `path`, while the box runs. */
	mountImage(path, image) {
		return this.call({ t: "mount-image", path, image })[1];
	}

	/** Undo mountImage. */
	unmount(path) {
		return this.call({ t: "unmount", path })[1];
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
		for (const id of [...this.tcps.keys()]) this.tcpEnded(id);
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
