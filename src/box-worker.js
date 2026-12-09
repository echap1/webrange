// One box's kernel, in a dedicated module Web Worker so boxes run in
// parallel and a busy guest never stalls the page.
//
// The kernel runs inline in this worker (unkernel's own worker mode only
// takes network *specs*, which always wrap its NAT stack; we need raw
// frames). Its kwnet device is a port whose frames cross to the page's
// switch as transferred ArrayBuffers. exec() and pty sessions are served
// over the same message channel (remote-vm.js is the page side).
//
// The shared Nix store is mounted read-only at /nix/store (store-fs.js).
// A container image box also gets its image, merged from its layers,
// read-only at /webrange/image (oci-fs.js); box.js lays it out from there.
//
// Extra NICs (eth1, eth2, ...): kwnet is the kernel's only network driver,
// so each further card is a TAP device made in the guest by tapvsock
// (nix/tapvsock, served read-only at /opt/webrange), which connects to
// vsock port NIC_PORT_BASE + n here and carries frames framed by a 4-byte
// big-endian length. Frames for NIC n cross to the page tagged with n.
//
// GUI apps: the guest's wland relay (wlandr, at /opt/webrange) dials vsock
// GUI_PORT when the first Wayland app starts; each connection crosses to
// the page as a byte stream (gui-*), where the box's wland compositor
// draws its windows (src/gui.js).
//
// TCP out of the box (web browser windows, src/browse/): the page asks for
// a connection with tcp-open; the worker connects to the guest's tcpvsock
// (vsock TCP_PORT, started by box.js) and sends "HOST PORT\n"; tcpvsock
// connects from the box's own network stack and answers "OK" or "ERR ...",
// then relays bytes.
//
// Messages in:  {t:"boot", opts} {t:"frame", nic, buf} {t:"exec", id, file, args, options}
//               {t:"store-add", path} {t:"store-refresh"}
//               {t:"spawn", id, file, args, options} {t:"pty-in", id, data}
//               {t:"pty-resize", id, cols, rows} {t:"pty-close", id}
//               {t:"gui-send", id, data} {t:"gui-close", id} {t:"vk-status", id} {t:"vk-image", id, ref}
//               {t:"tcp-open", id, host, port, tls?, servername?} {t:"tcp-send", id, data} {t:"tcp-shut", id} {t:"tcp-close", id}
//               {t:"io-read", id, path}  (opts.io: the guest's /webrange/io, Dockerfile builds)
//               {t:"mount-files", id, path, files: [{ path, data, mode }]}   (files for the guest, read-only, at runtime)
//               {t:"mount-image", id, path, image} {t:"unmount", id, path}          (an image's layers, read-only, at runtime)
// Messages out: {t:"booted", vk} {t:"boot-error", message} {t:"frame", nic, buf}
//               {t:"exec-done", id, result | error} {t:"spawned", id, pid | error}
//               {t:"pty-out", id, data} {t:"pty-end", id, end} {t:"exited", exit} {t:"log", msg}
//               {t:"gui-open", id} {t:"gui-data", id, data} {t:"gui-end", id}
//               {t:"tcp-opened", id, error?, info?} {t:"tcp-data", id, data} {t:"tcp-end", id}

import { StoreFs } from "./store-fs.js";
import { OciFs } from "./oci-fs.js";
import { GUI_PORT, NIC_PORT_BASE, TCP_PORT } from "./range.js";
import { segmentTcp } from "./segment.js";

let vm = null;
let store = null;
/** opts.io's file system (Dockerfile builds), and the image mounts made at runtime: path -> Mount. */
let io = null;
const runtimeMounts = new Map();
let fsError = null;
let vmSdk = null;
const pendingStore = [];
const ptys = new Map();
const post = (msg, transfer = []) => self.postMessage(msg, transfer);

/** The kwnet NetDevice: frames from the guest go to the page; frames from the page go in. */
const port = {
	mac: undefined,
	kernel: null,
	attach(kernel) {
		this.kernel = kernel;
	},
	send(frame) {
		const buf = frame.slice().buffer;
		post({ t: "frame", nic: 0, buf }, [buf]);
	},
};

/** An extra NIC: frames over a vsock stream to tapvsock in the guest. */
class VsockNic {
	constructor(n) {
		this.n = n;
		this.writer = null;
		this.queued = 0;
	}
	listen(vm) {
		vm.vsock.listen(NIC_PORT_BASE + this.n, (conn) => this.accept(conn));
	}
	async accept(conn) {
		// A reconnect (tapvsock restarted) replaces the old stream.
		this.writer?.close().catch(() => {});
		const writer = (this.writer = conn.writable.getWriter());
		const reader = conn.readable.getReader();
		let buf = new Uint8Array(0);
		for (;;) {
			const { value, done } = await reader.read().catch(() => ({ done: true }));
			if (done) break;
			buf = buf.length ? concat(buf, value) : value;
			let off = 0;
			while (buf.length - off >= 4) {
				const len = ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
				if (buf.length - off - 4 < len) break;
				const frame = buf.slice(off + 4, off + 4 + len);
				post({ t: "frame", nic: this.n, buf: frame.buffer }, [frame.buffer]);
				off += 4 + len;
			}
			buf = buf.subarray(off);
		}
		if (this.writer === writer) this.writer = null;
	}
	/** A frame from the page: dropped while tapvsock is not connected, or far behind (like a full NIC ring). */
	receiveFrame(frame) {
		if (!this.writer || this.queued > 4 << 20 || frame.length > 65550) return;
		const out = new Uint8Array(frame.length + 4);
		new DataView(out.buffer).setUint32(0, frame.length);
		out.set(frame, 4);
		this.queued += out.length;
		this.writer.write(out).catch(() => {}).finally(() => (this.queued -= out.length));
	}
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

/** The wland relay's connections (one at a time in practice; it redials after a drop). */
const guiConns = new Map();
let guiNext = 1;

async function acceptGui(conn) {
	const id = guiNext++;
	const writer = conn.writable.getWriter();
	guiConns.set(id, { conn, writer });
	post({ t: "gui-open", id });
	const reader = conn.readable.getReader();
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			const buf = value.slice().buffer;
			post({ t: "gui-data", id, data: buf }, [buf]);
		}
	} catch {}
	if (guiConns.delete(id)) post({ t: "gui-end", id });
	try { conn.close(); } catch {}
}

/** TCP connections out of the box, through tcpvsock (page id -> { conn, writer }). */
const tcps = new Map();

async function tcpOpen({ id, host, port, tls, servername }) {
	let conn;
	try {
		conn = await vm.vsock.connect(TCP_PORT, { timeout: 5000 });
	} catch (e) {
		return post({ t: "tcp-opened", id, error: e?.code === "ECONNREFUSED" ? "ECONNREFUSED" : (e?.message ?? String(e)) });
	}
	const writer = conn.writable.getWriter();
	const reader = conn.readable.getReader();
	tcps.set(id, { conn, writer });
	const fail = (error) => {
		tcps.delete(id);
		try { conn.close(); } catch {}
		post({ t: "tcp-opened", id, error });
	};
	try {
		await writer.write(`${host} ${port}${tls ? ` tls ${servername || "-"}` : ""}\n`);
		// tcpvsock's answer line; anything after it is the connection's first bytes.
		let head = new Uint8Array(0), nl = -1;
		while (nl < 0) {
			const { value, done } = await reader.read();
			if (done) return fail("the box's TCP helper closed the connection");
			head = head.length ? concat(head, value) : value;
			nl = head.indexOf(10);
			if (nl < 0 && head.length > 600) return fail("bad answer from the box's TCP helper");
		}
		const line = new TextDecoder().decode(head.subarray(0, nl));
		if (line !== "OK" && !line.startsWith("OK ")) return fail(line.replace(/^ERR ?/, "") || "connection failed");
		post({ t: "tcp-opened", id, info: line.slice(3) });
		const rest = head.slice(nl + 1);
		if (rest.length) post({ t: "tcp-data", id, data: rest.buffer }, [rest.buffer]);
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			const buf = value.slice().buffer;
			post({ t: "tcp-data", id, data: buf }, [buf]);
		}
	} catch {}
	if (tcps.delete(id)) post({ t: "tcp-end", id });
	try { conn.close(); } catch {}
}

/** NIC n's device: kwnet's port for 0, a VsockNic after. */
const nics = [port];

/** Whether this browser gives WebGPU an adapter (any: a GPU, or a software one such as SwiftShader). */
let vkAdapter = false;

async function boot(opts) {
	vmSdk = opts.sdk;
	const { createKernel, FsError, MemoryFs } = await import(opts.sdk);
	vkAdapter = !!opts.vk && !!(await globalThis.navigator?.gpu?.requestAdapter().catch(() => null));
	port.segment = !!opts.segment;
	if (opts.mac) port.mac = Uint8Array.from(opts.mac.split(":"), (h) => parseInt(h, 16));
	store = await StoreFs.open((code) => new FsError(code));
	for (const p of pendingStore.splice(0)) store.addMemoryPath(p);
	// WebRange's own guest helpers, read-only at /opt/webrange.
	const tools = new MemoryFs();
	for (const [name, url] of Object.entries(opts.tools ?? {})) {
		const r = await fetch(url);
		if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
		tools.writeFile(`/${name}`, new Uint8Array(await r.arrayBuffer()), { mode: 0o755 });
	}
	for (let n = 1; n < (opts.nics ?? 1); n++) nics[n] = new VsockNic(n);
	const mounts = {
		"/nix/store": { fs: store, readOnly: true, requestTimeout: 0 },
		"/opt/webrange": { fs: tools, readOnly: true },
	};
	if (opts.image) mounts["/webrange/image"] = { fs: await OciFs.open(opts.image, (code) => new FsError(code)), readOnly: true, requestTimeout: 0 };
	fsError = (code) => new FsError(code);
	if (opts.io) {
		io = new MemoryFs();
		mounts["/webrange/io"] = { fs: io, requestTimeout: 0 };
	}
	vm = await createKernel({
		distro: opts.distro,
		net: opts.mac ? port : undefined,
		memoryMiB: opts.memoryMiB,
		// A lookup may wait on nothing slow (the page installs before linking), but never time out.
		mounts,
		// Guest Vulkan (the base's kw ICD) renders on this worker's WebGPU
		// device; nothing loads before a program's first VkInstance. Only
		// where the browser gives a WebGPU adapter: elsewhere programs find
		// no Vulkan device and draw on the CPU, as before.
		vk: vkAdapter ? { log: true } : false,
		log: (msg) => post({ t: "log", msg }),
	});
	for (const nic of nics.slice(1)) nic.listen(vm);
	vm.vsock.listen(GUI_PORT, (conn) => void acceptGui(conn));
	vm.exited.then((exit) => post({ t: "exited", exit: { code: exit.code, reason: exit.reason, kind: exit.kind } }));
}

async function spawn({ id, file, args, options }) {
	const pty = await vm.spawn(file, args, options);
	ptys.set(id, pty);
	post({ t: "spawned", id, pid: pty.pid });
	pty.ended.then((end) => {
		ptys.delete(id);
		post({ t: "pty-end", id, end: { ...end } });
	});
	const reader = pty.output.getReader();
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		const buf = value.slice().buffer;
		post({ t: "pty-out", id, data: buf }, [buf]);
	}
}

self.onmessage = async ({ data: m }) => {
	switch (m.t) {
		case "boot":
			try {
				await boot(m.opts);
				post({ t: "booted", vk: vkAdapter });
			} catch (e) {
				post({ t: "boot-error", message: e?.message ?? String(e) });
			}
			break;
		case "store-add":
			if (store) store.addMemoryPath(m.path);
			else pendingStore.push(m.path);
			break;
		case "store-refresh":
			store?.refresh();
			break;
		case "frame":
			if (m.nic) nics[m.nic]?.receiveFrame(new Uint8Array(m.buf));
			else if (port.kernel) {
				// A router's eth0 gets MTU-sized TCP segments, as a real NIC would (segment.js).
				const frame = new Uint8Array(m.buf);
				const segs = port.segment ? segmentTcp(frame) : null;
				if (segs) for (const s of segs) port.kernel.receiveFrame(s);
				else port.kernel.receiveFrame(frame);
			}
			break;
		case "exec":
			try {
				const r = await vm.exec(m.file, m.args, m.options);
				post({ t: "exec-done", id: m.id, result: { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, signal: r.signal } });
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: e?.message ?? String(e) });
			}
			break;
		case "spawn":
			spawn(m).catch((e) => post({ t: "spawned", id: m.id, error: e?.message ?? String(e) }));
			break;
		case "pty-in":
			ptys.get(m.id)?.write(new Uint8Array(m.data));
			break;
		case "pty-resize":
			ptys.get(m.id)?.resize(m.cols, m.rows);
			break;
		case "pty-close":
			ptys.get(m.id)?.close();
			break;
		case "vk-status":
			post({ t: "exec-done", id: m.id, result: { status: vm?.vk?.status ?? null, stats: vm?.vk?.stats ?? null } });
			break;
		case "vk-image": {
			// A Vulkan swapchain image wland's compositor shows (external buffers): copied GPU to GPU, transferred.
			let bm = null;
			try { bm = vm?.vk?.externalImage(m.ref) ?? null; } catch {}
			post({ t: "exec-done", id: m.id, result: bm }, bm ? [bm] : []);
			break;
		}
		case "mount-files":
			// Files for the guest (a build's context): a file system of their own, filled, then mounted read-only.
			try {
				const { MemoryFs } = await import(vmSdk);
				const fs = new MemoryFs();
				for (const f of m.files) fs.writeFile(f.path, new Uint8Array(f.data), { mode: f.mode ?? 0o644 });
				runtimeMounts.set(m.path, await vm.mount(m.path, fs, { readOnly: true, requestTimeout: 0 }));
				post({ t: "exec-done", id: m.id, result: true });
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: `mounting ${m.path}: ${e?.message ?? e}` });
			}
			break;
		case "io-read":
			try {
				const buf = io.readFile(m.path).buffer;
				post({ t: "exec-done", id: m.id, result: buf }, [buf]);
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: `${m.path}: ${e?.message ?? e}` });
			}
			break;
		case "mount-image":
			try {
				const fs = await OciFs.open(m.image, fsError);
				runtimeMounts.set(m.path, await vm.mount(m.path, fs, { readOnly: true, requestTimeout: 0 }));
				post({ t: "exec-done", id: m.id, result: true });
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: `mounting ${m.path}: ${e?.message ?? e}` });
			}
			break;
		case "unmount":
			try {
				await runtimeMounts.get(m.path)?.unmount();
				runtimeMounts.delete(m.path);
				post({ t: "exec-done", id: m.id, result: true });
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: `unmounting ${m.path}: ${e?.message ?? e}` });
			}
			break;
		case "tcp-open":
			if (!vm) post({ t: "tcp-opened", id: m.id, error: "the box is not running" });
			else tcpOpen(m);
			break;
		case "tcp-send":
			tcps.get(m.id)?.writer.write(new Uint8Array(m.data)).catch(() => {});
			break;
		case "tcp-shut":
			tcps.get(m.id)?.writer.close().catch(() => {});
			break;
		case "tcp-close": {
			const c = tcps.get(m.id);
			if (c && tcps.delete(m.id)) try { c.conn.close(); } catch {}
			break;
		}
		case "gui-send":
			guiConns.get(m.id)?.writer.write(new Uint8Array(m.data)).catch(() => {});
			break;
		case "gui-close": {
			const c = guiConns.get(m.id);
			if (c && guiConns.delete(m.id)) try { c.conn.close(); } catch {}
			break;
		}
	}
};
