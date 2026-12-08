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
//
// Messages in:  {t:"boot", opts} {t:"frame", buf} {t:"exec", id, file, args, options}
//               {t:"store-add", path} {t:"store-refresh"}
//               {t:"spawn", id, file, args, options} {t:"pty-in", id, data}
//               {t:"pty-resize", id, cols, rows} {t:"pty-close", id}
// Messages out: {t:"booted"} {t:"boot-error", message} {t:"frame", buf}
//               {t:"exec-done", id, result | error} {t:"spawned", id, pid | error}
//               {t:"pty-out", id, data} {t:"pty-end", id, end} {t:"exited", exit} {t:"log", msg}

import { StoreFs } from "./store-fs.js";

let vm = null;
let store = null;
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
		post({ t: "frame", buf }, [buf]);
	},
};

async function boot(opts) {
	const { createKernel, FsError } = await import(opts.sdk);
	if (opts.mac) port.mac = Uint8Array.from(opts.mac.split(":"), (h) => parseInt(h, 16));
	store = await StoreFs.open((code) => new FsError(code));
	for (const p of pendingStore.splice(0)) store.addMemoryPath(p);
	vm = await createKernel({
		distro: opts.distro,
		net: opts.mac ? port : undefined,
		memoryMiB: opts.memoryMiB,
		// A lookup may wait on nothing slow (the page installs before linking), but never time out.
		mounts: { "/nix/store": { fs: store, readOnly: true, requestTimeout: 0 } },
		log: (msg) => post({ t: "log", msg }),
	});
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
		case "frame":
			port.kernel?.receiveFrame(new Uint8Array(m.buf));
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
	}
};
