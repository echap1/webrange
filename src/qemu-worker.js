// One amd64 box: QEMU compiled to WebAssembly (vendor/qemu, Trynix's build
// of qemu-wasm) running an x86_64 Alpine guest (vendor/x86, nix/x86-guest),
// in a dedicated module Web Worker. It speaks the same messages as
// box-worker.js (the unkernel arm64 box), so remote-vm.js, Box and the UI
// drive both engines the same way.
//
// QEMU's pthreads need SharedArrayBuffer, so the page must be cross-origin
// isolated (COOP/COEP; scripts/serve.mjs sets them, coi-serviceworker.js
// adds them on hosts that can't).
//
// The machine:
//   - eth0, eth1, ...: virtio-net cards on QEMU socket netdevs. emscripten
//     turns a socket into a WebSocket; this worker replaces WebSocket with
//     FrameSocket, which carries QEMU's length-prefixed frames to and from
//     the page's switch ports directly. Frames from unkernel boxes (TSO,
//     partial checksums) are segmented and finished on the way in.
//   - the control channel: a virtio-serial port named "webrange" on QEMU's
//     stdio, which emscripten hands to this worker's PTY object. wragent
//     (nix/x86-guest/wragent.c) serves exec and pty sessions over it.
//   - /nix: the store paths this box uses, copied from the shared store
//     (OPFS or the page's memory, as store-fs.js reads it) into QEMU's
//     in-memory file system and shared read-only over virtio-9p.
//   - /webrange/image (only when the box is given opts.image): a root file
//     system as a list of entries, e.g. a Docker image's merged layers,
//     shared read-only over a second virtio-9p device (tag "image").
//   - the serial console goes to /console.log in QEMU's file system, read
//     back when the guest never comes up.

import { StoreFs } from "./store-fs.js";
import { finishPartial, segmentTcp } from "./segment.js";

const post = (msg, transfer = []) => self.postMessage(msg, transfer);
const log = (msg) => post({ t: "log", msg });
const PACK = "/pack";
const IMAGE = "/image";
const STORE = "/nix/store";
/** QEMU connects NIC n's netdev to 127.0.0.1:(NIC_PORT + n). */
const NIC_PORT = 7000;
const GUEST_FILES = ["bzImage", "initramfs.cpio.gz", "bios-256k.bin", "kvmvapic.bin", "linuxboot_dma.bin", "vgabios-stdvga.bin"];

let mod = null;
let store = null;
const pendingStore = [];
const copied = new Set(); // store basenames in QEMU's file system
const nics = []; // n -> FrameSocket once QEMU connects
let agent = null;
let stdio = null;
let resolveAgent;
const agentUp = new Promise((r) => (resolveAgent = r));

// ---------------------------------------------------------------- network

/** A WebSocket as emscripten's socket layer sees one, joined to a switch port. */
class FrameSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	CONNECTING = 0;
	OPEN = 1;
	CLOSING = 2;
	CLOSED = 3;

	constructor(url) {
		const m = /:(\d+)\/?$/.exec(url);
		this.n = m ? Number(m[1]) - NIC_PORT : -1;
		this.url = url;
		this.binaryType = "arraybuffer";
		this.readyState = FrameSocket.OPEN;
		this.buf = new Uint8Array(0);
		if (this.n >= 0) nics[this.n] = this;
		queueMicrotask(() => this.onopen?.({}));
	}

	/** Bytes QEMU wrote: 4-byte big-endian length, then the frame. */
	send(data) {
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
		let buf = this.buf.length ? concat(this.buf, bytes) : bytes.slice();
		let off = 0;
		while (buf.length - off >= 4) {
			const len = ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
			if (buf.length - off - 4 < len) break;
			const frame = buf.slice(off + 4, off + 4 + len);
			post({ t: "frame", nic: this.n, buf: frame.buffer }, [frame.buffer]);
			off += 4 + len;
		}
		this.buf = buf.slice(off);
	}

	/** A frame from the switch, into the guest's card. */
	deliver(frame) {
		if (this.readyState !== FrameSocket.OPEN) return;
		const out = new Uint8Array(frame.length + 4);
		new DataView(out.buffer).setUint32(0, frame.length);
		out.set(frame, 4);
		this.onmessage?.({ data: out.buffer });
		// QEMU's main loop sleeps in poll() for up to 10 ms between looks at its
		// sockets, and only stdin wakes it early: wake it for the frame.
		stdio?.wake();
	}

	close() {
		this.readyState = FrameSocket.CLOSED;
		if (nics[this.n] === this) nics[this.n] = null;
		queueMicrotask(() => this.onclose?.({}));
	}
}
self.WebSocket = FrameSocket;

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

// ---------------------------------------------------------- control channel

/**
 * QEMU's stdio, as the xterm-pty js-library linked into the engine expects
 * it (Module.pty): raw bytes both ways, no line discipline. Its far end is
 * the virtio-serial port wragent serves.
 */
class StdioPty {
	constructor() {
		this.input = [];
		this.readListeners = new Set();
		this.onBytes = () => {};
	}
	get readable() {
		return this.input.length > 0;
	}
	get writable() {
		return true;
	}
	read(n) {
		// QEMU reads stdin until it comes up short, expecting EAGAIN at the end
		// (a non-blocking fd). xterm-pty would instead park the thread until
		// more input, and QEMU's main loop with it, freezing the guest. So an
		// empty read is EAGAIN (WASI errno 6), which emscripten hands back.
		if (!this.input.length) throw { name: "ErrnoError", errno: 6 };
		return this.input.splice(0, n);
	}
	write(arr) {
		this.onBytes(Uint8Array.from(arr));
	}
	push(bytes) {
		for (let i = 0; i < bytes.length; i++) this.input.push(bytes[i]);
		this.wake();
	}
	/** End a poll() that is waiting on stdin, so QEMU looks at every fd again. */
	wake() {
		for (const fn of [...this.readListeners]) fn();
	}
	ioctl(req) {
		if (req === "TCGETS") return { iflag: 0, oflag: 0, cflag: 0, lflag: 0, cc: new Array(32).fill(0) };
		if (req === "TIOCGWINSZ") return [24, 80];
		return 0;
	}
	onReadable(fn) {
		this.readListeners.add(fn);
		return { dispose: () => this.readListeners.delete(fn) };
	}
	onSignal() {
		return { dispose() {} };
	}
}

const MAGIC = new TextEncoder().encode("WRAGENT1");
const enc = new TextEncoder();
const dec = new TextDecoder();

/** wragent's protocol (see wragent.c): type, id (u32 BE), length (u32 BE), payload. */
class Agent {
	constructor(pty) {
		this.pty = pty;
		this.buf = new Uint8Array(0);
		this.synced = false;
		this.jobs = new Map(); // id -> { onStart, onOut, onErr, onExit }
		this.nextId = 1;
		pty.onBytes = (b) => this.receive(b);
	}

	send(type, id, payload = new Uint8Array(0)) {
		if (this.pty.debug) log(`[agent] > ${type} ${id} ${payload.length}`);
		const out = new Uint8Array(9 + payload.length);
		const dv = new DataView(out.buffer);
		out[0] = type.charCodeAt(0);
		dv.setUint32(1, id);
		dv.setUint32(5, payload.length);
		out.set(payload, 9);
		this.pty.push(out);
	}

	receive(bytes) {
		this.buf = this.buf.length ? concat(this.buf, bytes) : bytes;
		if (!this.synced) {
			// QEMU's own messages share stdio until the guest's agent says hello.
			const at = indexOf(this.buf, MAGIC);
			if (at < 9) {
				if (this.buf.length > 64) {
					const keep = this.buf.length - 32;
					const text = dec.decode(this.buf.subarray(0, keep)).trim();
					if (text) log(`[qemu] ${text}`);
					this.buf = this.buf.slice(keep);
				}
				return;
			}
			const text = dec.decode(this.buf.subarray(0, at - 9)).trim();
			if (text) log(`[qemu] ${text}`);
			this.buf = this.buf.slice(at + MAGIC.length);
			this.synced = true;
			resolveAgent(this);
		}
		let off = 0;
		const b = this.buf;
		while (b.length - off >= 9) {
			const dv = new DataView(b.buffer, b.byteOffset + off);
			const id = dv.getUint32(1), len = dv.getUint32(5);
			if (b.length - off - 9 < len) break;
			this.dispatch(String.fromCharCode(b[off]), id, b.slice(off + 9, off + 9 + len));
			off += 9 + len;
		}
		this.buf = b.slice(off);
	}

	dispatch(type, id, payload) {
		if (this.pty.debug) log(`[agent] < ${type} ${id} ${payload.length}`);
		const job = this.jobs.get(id);
		if (type === "H") {
			// The agent restarted (respawned by init): earlier jobs are gone.
			for (const [jid, j] of this.jobs) j.onExit({ code: 255, signal: 0, lost: true }), this.jobs.delete(jid);
			return;
		}
		if (!job) return;
		switch (type) {
			case "P": { const text = dec.decode(payload); return job.onStart(Number(text), text); }
			case "F": this.jobs.delete(id); return job.onFail(dec.decode(payload));
			case "O": return job.onOut(payload);
			case "e": return job.onErr(payload);
			case "X": {
				this.jobs.delete(id);
				const [code, signal] = dec.decode(payload).split("\0");
				return job.onExit({ code: Number(code), signal: Number(signal) });
			}
		}
	}

	start(type, fields, job) {
		const id = this.nextId++;
		this.jobs.set(id, job);
		this.send(type, id, enc.encode(fields.map((f) => `${f}\0`).join("")));
		return id;
	}
}

function indexOf(hay, needle) {
	outer: for (let i = 0; i + needle.length <= hay.length; i++) {
		for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
		return i;
	}
	return -1;
}

/** exec(): resolves like unkernel's KernelInstance.exec(). */
function exec({ file, args = [], options = {} }) {
	return new Promise((resolve, reject) => {
		const out = [], err = [];
		agent.start("E", [options.user ?? "user", file, ...args], {
			onStart() {},
			onFail: (msg) => reject(new Error(msg)),
			onOut: (b) => out.push(b),
			onErr: (b) => err.push(b),
			onExit: ({ code, signal, lost }) => {
				if (lost) return reject(new Error("the guest agent restarted"));
				const text = (parts) => dec.decode(parts.reduce((a, b) => concat(a, b), new Uint8Array(0)));
				resolve({ stdout: text(out), stderr: text(err), exitCode: code, signal: signal || null });
			},
		});
	});
}

/** A pty session; its id is the page's (remote-vm.js), mapped to the agent's. */
const ptys = new Map(); // page id -> agent id
function spawn({ id, file, args = [], options = {} }) {
	const agentId = agent.start("S", [options.cols ?? 80, options.rows ?? 24, options.user ?? "user", file ?? "", ...(file ? args : [])], {
		onStart: (pid) => post({ t: "spawned", id, pid }),
		onFail: (msg) => post({ t: "spawned", id, error: msg }),
		onOut: (b) => post({ t: "pty-out", id, data: b.buffer }, [b.buffer]),
		onErr() {},
		onExit: ({ code, signal }) => {
			ptys.delete(id);
			post({ t: "pty-end", id, end: { type: "exit", code, signal: signal || null } });
		},
	});
	ptys.set(id, agentId);
}

/** TCP connections out of the box (web browser windows): wragent's 'T'. Page id -> agent id. */
const tcps = new Map();
function tcpOpen({ id, host, port, tls, servername }) {
	const agentId = agent.start("T", [host, port, ...(tls ? ["tls", servername || "-"] : [])], {
		onStart: (_, info) => post({ t: "tcp-opened", id, info: tls ? info : "" }),
		onFail: (msg) => {
			tcps.delete(id);
			post({ t: "tcp-opened", id, error: msg });
		},
		onOut: (b) => post({ t: "tcp-data", id, data: b.buffer }, [b.buffer]),
		onErr() {},
		onExit: () => {
			if (tcps.delete(id)) post({ t: "tcp-end", id });
		},
	});
	tcps.set(id, agentId);
}

// -------------------------------------------------------------- the store

/** Copy a store path (and nothing it refers to) into QEMU's file system. */
async function copyPath(base) {
	if (copied.has(base) || !mod) return;
	const t = await store.tree(base);
	if (!t) throw new Error(`${base} is not in the shared store`);
	const FS = mod.FS;
	const root = `${STORE}/${base}`;
	const entries = [...t.byPath.values()];
	// NAR order puts parents first.
	for (const e of entries) {
		const path = e.p ? `${root}/${e.p}` : root;
		if (e.t === "d") FS.mkdir(path, 0o755);
		// emscripten's readlink answers with the target resolved to an absolute
		// path, but its lstat sizes the link by the target as written, and
		// QEMU's 9p reads only that many bytes: store links absolute, so the
		// two agree (the guest mounts the share at the same /nix).
		else if (e.t === "l") FS.symlink(absolute(path, e.l), path);
		else {
			let bytes;
			if (t.files) bytes = t.files[e.f];
			else bytes = new Uint8Array(await (await (await t.dir.getFileHandle(`f${e.f}`)).getFile()).arrayBuffer());
			FS.writeFile(path, bytes, { canOwn: true });
			FS.chmod(path, e.x ? 0o555 : 0o444);
		}
	}
	copied.add(base);
}

/**
 * A root file system for the guest at /webrange/image, from entries
 * { path, mode?, data?: Uint8Array, symlink?: string, dir?: true } (paths
 * relative to the image's root, parents before children). Relative links
 * are made absolute within the image, so they resolve when the guest
 * chroots into it (see copyPath on why links must be absolute here).
 */
function writeImage(FS, entries) {
	FS.mkdir(IMAGE);
	for (const e of entries) {
		const rel = "/" + e.path.replace(/^\/+|\/+$/g, "");
		if (rel === "/") continue;
		const path = IMAGE + rel;
		const parent = path.slice(0, path.lastIndexOf("/"));
		if (!FS.analyzePath(parent).exists) FS.mkdirTree(parent);
		if (e.dir) {
			if (!FS.analyzePath(path).exists) FS.mkdir(path, e.mode ?? 0o755);
		} else if (e.symlink != null) {
			FS.symlink(e.symlink.startsWith("/") ? e.symlink : absolute(rel, e.symlink), path);
		} else {
			FS.writeFile(path, e.data ?? new Uint8Array(0), { canOwn: true });
			FS.chmod(path, e.mode ?? 0o644);
		}
	}
}

/** Symlink `target` of the link at `path`, as an absolute normalized path. */
function absolute(path, target) {
	const parts = target.startsWith("/") ? [] : path.split("/").slice(1, -1);
	for (const c of target.split("/")) {
		if (!c || c === ".") continue;
		if (c === "..") parts.pop();
		else parts.push(c);
	}
	return "/" + parts.join("/");
}

// ------------------------------------------------------------------- boot

async function boot(opts) {
	if (!self.crossOriginIsolated) throw new Error("amd64 boxes need a cross-origin isolated page (COOP/COEP headers)");
	store = await StoreFs.open((code) => Object.assign(new Error(code), { code }));
	for (const p of pendingStore.splice(0)) store.addMemoryPath(p);
	const files = await Promise.all(GUEST_FILES.map(async (name) => {
		const r = await fetch(`${opts.guest}/${name}`);
		if (!r.ok) throw new Error(`${opts.guest}/${name}: HTTP ${r.status}`);
		return [name, new Uint8Array(await r.arrayBuffer())];
	}));

	const pty = (stdio = new StdioPty());
	pty.debug = !!opts.debug;
	agent = new Agent(pty);
	const nicArgs = [];
	for (let n = 0; n < (opts.nics ?? 0); n++) {
		nicArgs.push(
			"-netdev", `socket,id=n${n},connect=127.0.0.1:${NIC_PORT + n}`,
			// romfile= : no iPXE option ROM (nothing netboots); addr: eth<n> in order.
			"-device", `virtio-net-pci,netdev=n${n},mac=${opts.macs[n]},romfile=,addr=${(0x10 + n).toString(16)}`,
		);
	}
	// No cards: say so, or QEMU adds its default (an e1000 on user-mode networking).
	if (!nicArgs.length) nicArgs.push("-nic", "none");
	const memory = opts.memoryMiB ?? 256;
	const args = [
		"-cpu", "Haswell-v4,+rdrand",
		"-m", `${memory}M`,
		"-accel", "tcg,tb-size=500",
		"-L", `${PACK}/`,
		"-display", "none", "-vga", "none", "-monitor", "none", "-parallel", "none",
		"-serial", "file:/console.log",
		"-kernel", `${PACK}/bzImage`,
		"-initrd", `${PACK}/initramfs.cpio.gz`,
		"-append", `console=ttyS0 rdinit=/sbin/init ${opts.debug ? "loglevel=7 webrange.debug" : "quiet loglevel=3"} mitigations=off tsc=reliable webrange.hostname=${opts.name}`,
		"-device", "virtio-rng-pci",
		"-chardev", "stdio,id=agent,signal=off",
		"-device", "virtio-serial-pci,id=vs",
		"-device", "virtserialport,bus=vs.0,chardev=agent,name=webrange",
		"-fsdev", "local,id=nix,path=/nix,security_model=none,readonly=on",
		"-device", "virtio-9p-pci,fsdev=nix,mount_tag=nix,ioeventfd=off",
		...(opts.image ? [
			"-fsdev", `local,id=image,path=${IMAGE},security_model=none,readonly=on`,
			"-device", "virtio-9p-pci,fsdev=image,mount_tag=image,ioeventfd=off",
		] : []),
		...nicArgs,
		"-no-reboot",
	];

	let onFs;
	const fsReady = new Promise((r) => (onFs = r));
	const engineUrl = `${opts.engine}/out.js`;
	const Module = {
		arguments: args,
		pty,
		mainScriptUrlOrBlob: engineUrl,
		locateFile: (f) => `${opts.engine}/${f}`,
		preRun: [(m) => {
			m.FS.mkdir(PACK);
			for (const [name, bytes] of files) m.FS.writeFile(`${PACK}/${name}`, bytes, { canOwn: true });
			m.FS.mkdir("/nix");
			m.FS.mkdir(STORE);
			if (opts.image) writeImage(m.FS, opts.image.entries);
			onFs(m);
		}],
		onExit: (code) => post({ t: "exited", exit: { code, reason: `QEMU exited (${code})`, kind: "exit" } }),
		onAbort: (what) => post({ t: "exited", exit: { code: -1, reason: `QEMU aborted: ${what}`, kind: "abort" } }),
	};
	const { default: init } = await import(engineUrl);
	init(Module).catch((e) => log(`[qemu] engine failed: ${e?.message ?? e}`));
	mod = await fsReady;
	if (opts.debug) { let seen = 0; setInterval(() => { try { const t = mod.FS.readFile("/console.log", { encoding: "utf8" }); if (t.length > seen) log(`[console] ${t.slice(seen)}`); seen = t.length; } catch {} }, 5000); }
	const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`the guest did not come up in ${opts.bootTimeoutMs / 1000} s${consoleTail()}`)), opts.bootTimeoutMs));
	await Promise.race([agentUp, timeout]);
}

/** The end of the serial console, for errors. */
function consoleTail() {
	try {
		const text = mod.FS.readFile("/console.log", { encoding: "utf8" });
		return text ? `; console:\n${text.slice(-2000)}` : "";
	} catch {
		return "";
	}
}

self.onmessage = async ({ data: m }) => {
	switch (m.t) {
		case "boot":
			try {
				await boot(m.opts);
				post({ t: "booted" });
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
		case "store-sync":
			// Make these store paths visible in the guest's /nix/store.
			try {
				for (const base of m.paths) await copyPath(base);
				post({ t: "exec-done", id: m.id, result: { copied: m.paths.length } });
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: e?.message ?? String(e) });
			}
			break;
		case "frame": {
			const sock = nics[m.nic ?? 0];
			if (!sock) break;
			const frame = new Uint8Array(m.buf);
			// unkernel boxes send TSO frames and partial checksums; a virtio-net
			// card on a socket netdev takes neither.
			const segs = segmentTcp(frame);
			if (segs) for (const s of segs) sock.deliver(s);
			else sock.deliver(finishPartial(frame));
			break;
		}
		case "exec":
			try {
				post({ t: "exec-done", id: m.id, result: await exec(m) });
			} catch (e) {
				post({ t: "exec-done", id: m.id, error: e?.message ?? String(e) });
			}
			break;
		case "spawn":
			try {
				spawn(m);
			} catch (e) {
				post({ t: "spawned", id: m.id, error: e?.message ?? String(e) });
			}
			break;
		case "pty-in": {
			const a = ptys.get(m.id);
			if (a) agent.send("I", a, new Uint8Array(m.data));
			break;
		}
		case "pty-resize": {
			const a = ptys.get(m.id);
			if (a) agent.send("R", a, enc.encode(`${m.cols}\0${m.rows}\0`));
			break;
		}
		case "pty-close": {
			const a = ptys.get(m.id);
			if (a) agent.send("C", a);
			break;
		}
		case "tcp-open":
			if (!agent) post({ t: "tcp-opened", id: m.id, error: "the box is not running" });
			else tcpOpen(m);
			break;
		case "tcp-send": {
			const a = tcps.get(m.id);
			if (a) agent.send("I", a, new Uint8Array(m.data));
			break;
		}
		case "tcp-shut": {
			const a = tcps.get(m.id);
			if (a) agent.send("W", a);
			break;
		}
		case "tcp-close": {
			const a = tcps.get(m.id);
			if (a) agent.send("C", a), tcps.delete(m.id);
			break;
		}
	}
};
