#!/usr/bin/env node
// webrange-helper: the optional local helper that lets a WebRange page reach
// your real network. Browsers can't open raw TCP/UDP sockets, so the page
// talks to this program over a WebSocket on 127.0.0.1, and it opens the
// real connections for the boxes (like websockify, for many connections at
// once). With it running, networks or boxes with `hostLan:` in the range
// config reach your LAN.
//
//   node helper/webrange-helper.mjs [--port 7655] [--allow CIDR]... [--origin URL]...
//   nix run github:echap1/webrange#helper
//
// No dependencies beyond Node 18+.
//
// Boxes on your computer: the helper can also run a range's container image
// boxes as real Docker containers, for pages that choose "Your computer" in
// Settings (docker.mjs). In the Docker already on this computer, if there is
// one (--no-docker turns that off), or in the helper's own VM, which needs
// nothing installed (vm.mjs; --no-vm turns it off). The page picks which.
//
// Who may use it: only pages whose Origin is local (http://localhost:*,
// http://127.0.0.1:*, http://[::1]:*) or one given with --origin. Browsers
// always send Origin on WebSockets and pages can't forge it, so other web
// sites can't use the helper to reach your network.
//
// Where it connects: only to addresses in the --allow ranges. By default
// that is the IPv4 subnets your computer is directly on (its LANs); add
// --allow 0.0.0.0/0 to let boxes reach anywhere your computer can.
//
// Port forwards (`forwards:` in the config) listen on 127.0.0.1 only, so
// only programs on this computer can use them.
//
// Protocol (one WebSocket, many connections; ids are the page's):
//   text, page -> helper:  {t:"tcp", id, host, port}  {t:"udp", id, host, port}  {t:"ping", id, host}
//                          {t:"end", id}  (no more data)   {t:"close", id}   {t:"pause", id}  {t:"resume", id}
//                          {t:"listen", port}  {t:"unlisten", port}     (port forwards: 127.0.0.1:port into the range)
//   text, helper -> page:  {t:"hello", v, version, lan:[cidr], allow:[cidr]}
//                          {t:"ok", id}  {t:"err", id, code, message}  {t:"end", id}  {t:"close", id}  {t:"pong", id, ok}
//                          {t:"listening", port}  {t:"listen-err", port, code, message}
//                          {t:"accept", port, id}  a connection to a forwarded port; its id has the top bit set
//                                                  (the helper's own ids). It stays paused until the page sends resume.
//   binary, both ways:     u32 id (big-endian), then the bytes (TCP) or one datagram (UDP)
//   Docker (docker.mjs), page -> helper: {t:"d.pull"|"d.build"|"d.up"|"d.run"|"d.exec"|"d.tcp"|"d.logs"|"d.rm"|"d.down", id, ...}
//                          {t:"d.nix-missing", id, paths} -> {missing}; {t:"d.nix-put", id} then a tar on id, then end (store paths into the Nix volume);
//                          {t:"d.nix-add", id, range, box, nix:{paths, links}}; d.run's box may carry nix too
//                          {t:"d.resize", id, cols, rows}; helper -> page: {t:"d.res", id, ok|error, ...}  {t:"d.progress", id, ...}
//                          {t:"d.exited", id, code} (a terminal's command ended)  {t:"d.exit", range, box, code} (a box's container stopped)
//                          {t:"d.gui", range, box, id}: a box's wland relay connected (GUI apps); a stream on id (helper's, top bit set)
//                          to the page's compositor, ended by end/close either way. d.run's box.gui asks for it; hello's gui: true offers it.
//                          d.run's box.privileged (a CTF jail) runs the container privileged; hello's privileged: true offers it
//                          hello carries docker: {version, os, arch} or {error} (this computer's Docker)
//                          and vm: {state, backend, arch, ...} (the helper's VM, vm.mjs). A d.* message's
//                          engine ("docker" or "vm") says which runs it (default docker).
//                          {t:"d.vm-start", id} boots the VM (d.progress {status} while it does);
//                          helper -> page {t:"d.vm", vm} when the VM's state changes.

import { createServer, STATUS_CODES } from "node:http";
import { createHash } from "node:crypto";
import { connect as tcpConnect, createServer as createTcpServer } from "node:net";
import { createSocket } from "node:dgram";
import { networkInterfaces, platform } from "node:os";
import { execFile } from "node:child_process";
import { Docker, DockerSession, AGENT_IMAGE } from "./docker.mjs";
import { HelperVm } from "./vm.mjs";

const VERSION = "2";
const MAX_BUFFERED = 1 << 20; // pause sockets while this much waits for the page

// --- Options -------------------------------------------------------------

function usage(code = 0) {
	console.log(`webrange-helper: lets WebRange boxes reach your network (see the README's "Host LAN").

  --port N         listen on 127.0.0.1:N (default 7655, or $WEBRANGE_HELPER_PORT)
  --allow CIDR     also allow connections to CIDR (repeatable); "any" = 0.0.0.0/0.
                   Default: the IPv4 subnets this computer is on.
  --only           allow only the --allow ranges, not this computer's subnets
  --origin URL     also accept pages from URL's origin, e.g. https://range.example.org
                   (repeatable). Local pages (http://localhost:*) are always accepted.
  --no-docker      don't use this computer's Docker for pages that ask (the "Your computer" backend)
  --no-vm          don't offer the helper's own VM to pages either
  --vm-start       boot the helper's VM now, not when a page first needs it
  --vm-cpus N      the VM's CPUs (default: half of this computer's, at most 4)
  --vm-memory MiB  the VM's memory (default: a quarter of this computer's, 1-4 GiB)
  --vm-disk GiB    the most the VM's disk grows to (default 64)
  --vm-backend B   vfkit (macOS), qemu (Linux, Windows) or wsl (Windows); default: the OS's
  --quiet          don't log connections

Docker: found through $DOCKER_HOST or the usual sockets. Agent containers use
$WEBRANGE_AGENT_IMAGE (default python:3.12-alpine).

The helper's VM: a small Linux VM with Docker in it, for computers without
Docker (macOS: Virtualization framework; Linux: QEMU, KVM when /dev/kvm is
usable; Windows: WSL2, else QEMU). Downloaded once (about 100 MB) from
$WEBRANGE_ENGINE_URL (default: this project's GitHub release); no admin rights.`);
	process.exit(code);
}

const opts = { port: Number(process.env.WEBRANGE_HELPER_PORT ?? 7655), allow: [], origins: [], only: false, quiet: false, docker: true, vm: true, vmStart: false, vmCpus: 0, vmMemory: 0, vmDisk: 0, vmBackend: null };
for (let i = 2; i < process.argv.length; i++) {
	const a = process.argv[i], next = () => process.argv[++i] ?? usage(2);
	if (a === "--port") opts.port = Number(next());
	else if (a === "--allow") opts.allow.push(next());
	else if (a === "--origin") opts.origins.push(new URL(next()).origin);
	else if (a === "--only") opts.only = true;
	else if (a === "--quiet") opts.quiet = true;
	else if (a === "--no-docker") opts.docker = false;
	else if (a === "--no-vm") opts.vm = false;
	else if (a === "--vm-start") opts.vmStart = true;
	else if (a === "--vm-cpus") opts.vmCpus = Number(next());
	else if (a === "--vm-memory") opts.vmMemory = Number(next());
	else if (a === "--vm-disk") opts.vmDisk = Number(next());
	else if (a === "--vm-backend") opts.vmBackend = next();
	else if (a === "-h" || a === "--help") usage();
	else { console.error(`unknown option ${a}`); usage(2); }
}

// --- Addresses -----------------------------------------------------------

const ip4 = (s) => s.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
const ip4str = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
const IP_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function parseCidr(s) {
	if (s === "any") s = "0.0.0.0/0";
	const [a, b = "32"] = s.split("/");
	const prefix = Number(b);
	if (!IP_RE.test(a) || !(prefix >= 0 && prefix <= 32)) throw new Error(`not an IPv4 CIDR: ${s}`);
	const mask = prefix ? (0xffffffff << (32 - prefix)) >>> 0 : 0;
	return { net: (ip4(a) & mask) >>> 0, mask, prefix, text: `${ip4str((ip4(a) & mask) >>> 0)}/${prefix}` };
}

/** This computer's IPv4 subnets (not loopback). */
function localSubnets() {
	const out = new Map();
	for (const list of Object.values(networkInterfaces()))
		for (const a of list ?? []) {
			if (a.family !== "IPv4" && a.family !== 4) continue;
			if (a.internal || !a.cidr) continue;
			const c = parseCidr(a.cidr);
			out.set(c.text, c);
		}
	return [...out.values()];
}

const lan = localSubnets();
let allow;
try {
	allow = [...(opts.only ? [] : lan), ...opts.allow.map(parseCidr)];
} catch (e) {
	console.error(e.message);
	process.exit(2);
}
const allowed = (host) => IP_RE.test(host) && allow.some((c) => ((ip4(host) & c.mask) >>> 0) === c.net);

// --- WebSocket server (RFC 6455, just what a browser client needs) -------

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const localOrigin = (o) => /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(o);

const server = createServer((req, res) => {
	// A plain GET tells a curious human what this is.
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(`webrange-helper ${VERSION}: WebRange connects here over WebSocket. Allowed: ${allow.map((c) => c.text).join(", ") || "nothing"}\n`);
});

server.on("upgrade", (req, sock) => {
	const origin = req.headers.origin ?? "";
	const fail = (code, why) => {
		sock.end(`HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${why}\n`);
		log(`refused a page from ${origin || "(no origin)"}: ${why}`);
	};
	if (!origin || !(localOrigin(origin) || opts.origins.includes(origin))) return fail(403, `origin ${origin || "(none)"} is not allowed; start the helper with --origin ${origin || "URL"}`);
	if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"]) return fail(400, "expected a WebSocket upgrade");
	const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
	sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	sock.setNoDelay(true);
	new Session(sock, origin);
});

server.on("error", (e) => {
	console.error(e.code === "EADDRINUSE" ? `port ${opts.port} is in use: is the helper already running? (--port to pick another)` : e.message);
	process.exit(1);
});

server.listen(opts.port, "127.0.0.1", () => {
	console.log(`webrange-helper listening on ws://127.0.0.1:${opts.port}/`);
	console.log(`  boxes may reach: ${allow.map((c) => c.text).join(", ") || "nothing (add --allow CIDR)"}`);
	console.log(`  pages accepted from: local origins${opts.origins.length ? `, ${opts.origins.join(", ")}` : ""}`);
	if (vm) {
		const st = vm.status();
		console.log(`  boxes on this computer, helper's VM: ${st.backend}, ${st.arch}, ${st.cpus} CPUs, ${st.memoryMiB} MiB; starts when a page needs it${opts.vmStart ? " (starting now)" : ""}`);
		if (opts.vmStart) vm.start().catch(() => {});
	} else console.log("  boxes on this computer, helper's VM: off (--no-vm)");
	if (!docker) return console.log("  boxes on this computer, your Docker: off (--no-docker)");
	docker.check().then(async (st) => {
		if (st.error) return console.log(`  boxes on this computer, your Docker: ${st.error}`);
		const n = await docker.cleanup();
		console.log(`  boxes on this computer, your Docker: Docker ${st.version} (${st.os}/${st.arch}) at ${st.endpoint}${n ? `; removed ${n} leftover container(s)/network(s)` : ""}`);
	});
});

const docker = opts.docker ? new Docker() : null;
/** Every page's session, to tell them when the VM's state changes. */
const sessions = new Set();
const vm = opts.vm ? new HelperVm({
	cpus: opts.vmCpus, memoryMiB: opts.vmMemory, diskGiB: opts.vmDisk, backend: opts.vmBackend,
	log: (m) => console.log(m),
	onStatus: () => {
		const st = vm.status();
		if (st.state !== "ready") vmCleaned = false;
		for (const s of sessions) s.sendJson({ t: "d.vm", vm: st });
	},
}) : null;
let vmCleaned = false;

// Stop the VM with the helper (Docker in it shuts down cleanly first).
let exiting = false;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(sig, async () => {
		if (exiting) process.exit(1);
		exiting = true;
		if (vm?.proc) {
			console.log("stopping the helper's VM...");
			await vm.stop();
		}
		process.exit(0);
	});
}
process.on("exit", () => vm?.kill());

function log(msg) {
	if (!opts.quiet) console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);
}

/** One page's WebSocket and the connections it opened. */
class Session {
	constructor(sock, origin) {
		this.sock = sock;
		this.origin = origin;
		this.buf = Buffer.alloc(0);
		this.frag = null; // { op, parts }
		/** id -> { kind: "tcp"|"udp", s, pausedByPage, pausedByUs } */
		this.conns = new Map();
		this.closed = false;
		/** Forwarded ports: port -> net.Server */
		this.listeners = new Map();
		this.nextId = 0;
		sock.on("data", (d) => this.onData(d));
		sock.on("drain", () => this.drained());
		sock.on("close", () => this.teardown());
		sock.on("error", () => this.teardown());
		log(`page connected from ${origin}`);
		/** engine ("docker" | "vm") -> DockerSession */
		this.dockers = new Map();
		if (docker) this.dockers.set("docker", new DockerSession(docker, this));
		sessions.add(this);
		// Docker may have started (or stopped) since the helper did: ask for each page.
		(docker ? docker.check() : Promise.resolve({ error: "off (the helper runs with --no-docker)" })).then((st) => {
			this.sendJson({
				t: "hello", v: 2, version: VERSION, lan: lan.map((c) => c.text), allow: allow.map((c) => c.text), docker: st,
				vm: vm ? vm.status() : { state: "off", error: "off (the helper runs with --no-vm)" }, agentImage: AGENT_IMAGE, gui: true, privileged: true,
			});
		});
	}

	log(msg) {
		log(msg);
	}

	// Frames in.
	onData(d) {
		this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
		for (;;) {
			const b = this.buf;
			if (b.length < 2) return;
			const fin = b[0] & 0x80, op = b[0] & 15, masked = b[1] & 0x80;
			let len = b[1] & 127, off = 2;
			if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
			else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
			if (!masked) return this.close(1002); // clients must mask
			if (b.length < off + 4 + len) return;
			const mask = b.subarray(off, off + 4);
			const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
			for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
			this.buf = b.subarray(off + 4 + len);
			if (op >= 8) this.control(op, payload);
			else if (op === 0) {
				if (!this.frag) return this.close(1002);
				this.frag.parts.push(payload);
				if (fin) { const { op: o, parts } = this.frag; this.frag = null; this.message(o, Buffer.concat(parts)); }
			} else if (!fin) this.frag = { op, parts: [payload] };
			else this.message(op, payload);
		}
	}

	control(op, payload) {
		if (op === 8) this.close(1000);
		else if (op === 9) this.frame(10, payload);
	}

	// Frames out.
	frame(op, payload) {
		if (this.closed) return;
		const n = payload.length;
		const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
		if (n >= 126 && n < 65536) { head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
		else if (n >= 65536) { head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
		this.sock.write(head);
		this.sock.write(payload);
	}
	sendJson(o) {
		this.frame(1, Buffer.from(JSON.stringify(o)));
	}
	sendData(id, data) {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(id >>> 0);
		this.frame(2, Buffer.concat([head, data]));
		if (this.sock.writableLength > MAX_BUFFERED) this.throttle();
	}

	close(code) {
		if (this.closed) return;
		const p = Buffer.alloc(2);
		p.writeUInt16BE(code);
		this.frame(8, p);
		this.closed = true;
		this.sock.end();
		this.teardown();
	}

	teardown() {
		if (this.torn) return;
		this.torn = this.closed = true;
		for (const c of this.conns.values()) c.kind === "tcp" ? c.s.destroy() : c.kind === "udp" ? c.s.close() : c.close?.();
		for (const l of this.listeners.values()) l.close();
		for (const d of this.dockers.values()) d.teardown();
		sessions.delete(this);
		this.listeners.clear();
		if (this.conns.size || !opts.quiet) log(`page from ${this.origin} went away (${this.conns.size} connection(s) closed)`);
		this.conns.clear();
	}

	/** The page reads slower than sockets arrive: pause them until the WebSocket drains. */
	throttle() {
		for (const c of this.conns.values()) if (c.kind === "tcp" && !c.pausedByUs) { c.pausedByUs = true; c.s.pause(); }
	}
	drained() {
		for (const c of this.conns.values()) if (c.kind === "tcp" && c.pausedByUs) { c.pausedByUs = false; if (!c.pausedByPage) c.s.resume(); }
	}

	message(op, payload) {
		if (op === 2) {
			if (payload.length < 4) return;
			const c = this.conns.get(payload.readUInt32BE(0));
			if (!c) return;
			const data = payload.subarray(4);
			if (c.kind === "x") c.write(data);
			else if (c.kind === "tcp") c.s.write(data);
			else c.s.send(data);
			return;
		}
		let m;
		try { m = JSON.parse(payload.toString()); } catch { return; }
		const id = m.id >>> 0;
		if (typeof m.t === "string" && m.t.startsWith("d.")) return void this.dockerMessage(id, m);
		switch (m.t) {
			case "tcp": return this.openTcp(id, String(m.host), Number(m.port));
			case "udp": return this.openUdp(id, String(m.host), Number(m.port));
			case "ping": return this.ping(id, String(m.host));
			case "listen": return this.listen(Number(m.port));
			case "unlisten": { const l = this.listeners.get(Number(m.port)); l?.close(); this.listeners.delete(Number(m.port)); return; }
			case "end": { const c = this.conns.get(id); if (c?.kind === "tcp") c.s.end(); else c?.end?.(); return; }
			case "close": { const c = this.conns.get(id); if (!c) return; this.conns.delete(id); c.kind === "tcp" ? c.s.destroy() : c.kind === "udp" ? c.s.close() : c.close?.(); return; }
			case "pause": { const c = this.conns.get(id); if (c?.kind === "tcp") { c.pausedByPage = true; c.s.pause(); } return; }
			case "resume": { const c = this.conns.get(id); if (c?.kind === "tcp") { c.pausedByPage = false; if (!c.pausedByUs) c.s.resume(); } return; }
		}
	}

	refuse(id, host) {
		this.sendJson({ t: "err", id, code: "EACCES", message: `${host} is outside the helper's allowed ranges (${allow.map((c) => c.text).join(", ") || "none"})` });
		log(`blocked ${host}: not in --allow`);
	}

	openTcp(id, host, port) {
		if (!allowed(host) || !(port > 0 && port < 65536)) return this.refuse(id, host);
		const s = tcpConnect({ host, port, timeout: 10000 });
		const c = { kind: "tcp", s, pausedByPage: false, pausedByUs: false, open: false };
		this.conns.set(id, c);
		s.setNoDelay(true);
		s.on("connect", () => {
			c.open = true;
			s.setTimeout(0);
			log(`tcp ${host}:${port}`);
			this.sendJson({ t: "ok", id });
		});
		s.on("timeout", () => { if (!c.open) s.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })); });
		this.pipe(id, c);
	}

	/** A TCP socket's events, to the page. */
	pipe(id, c) {
		const s = c.s;
		s.on("data", (d) => this.sendData(id, d));
		s.on("end", () => { if (this.conns.get(id) === c) this.sendJson({ t: "end", id }); });
		s.on("error", (e) => {
			if (this.conns.get(id) !== c) return;
			this.conns.delete(id);
			this.sendJson(c.open ? { t: "close", id, code: e.code } : { t: "err", id, code: e.code ?? "EIO", message: e.message });
		});
		s.on("close", () => {
			if (this.conns.get(id) !== c) return;
			this.conns.delete(id);
			this.sendJson({ t: "close", id });
		});
	}

	/** A port forward: 127.0.0.1:port on this computer, into the range (the page says where). */
	listen(port) {
		if (!(port > 0 && port < 65536)) return;
		// Already open (the page's range restarted on the same connection): say so again.
		if (this.listeners.has(port)) return void (this.listeners.get(port).listening && this.sendJson({ t: "listening", port }));
		const srv = createTcpServer({ pauseOnConnect: true }, (s) => {
			const id = (0x80000000 | (this.nextId++ & 0x7fffffff)) >>> 0;
			const c = { kind: "tcp", s, pausedByPage: true, pausedByUs: false, open: true };
			this.conns.set(id, c);
			s.setNoDelay(true);
			log(`forward 127.0.0.1:${port} <- ${s.remoteAddress}:${s.remotePort}`);
			this.pipe(id, c);
			this.sendJson({ t: "accept", port, id });
		});
		this.listeners.set(port, srv);
		srv.on("error", (e) => {
			this.listeners.delete(port);
			this.sendJson({ t: "listen-err", port, code: e.code, message: e.code === "EADDRINUSE" ? `127.0.0.1:${port} is already in use on this computer` : e.message });
		});
		srv.listen(port, "127.0.0.1", () => {
			log(`forwarding 127.0.0.1:${port} into the range`);
			this.sendJson({ t: "listening", port });
		});
	}

	openUdp(id, host, port) {
		if (!allowed(host) || !(port > 0 && port < 65536)) return this.refuse(id, host);
		const s = createSocket("udp4");
		const c = { kind: "udp", s };
		this.conns.set(id, c);
		s.on("message", (d) => this.sendData(id, d));
		s.on("error", (e) => {
			if (this.conns.get(id) !== c) return;
			this.conns.delete(id);
			this.sendJson({ t: "err", id, code: e.code ?? "EIO", message: e.message });
			try { s.close(); } catch {}
		});
		s.connect(port, host, () => {
			log(`udp ${host}:${port}`);
			this.sendJson({ t: "ok", id });
		});
	}

	/** A d.* message: to this computer's Docker or the helper's VM (booted first if it has to be). */
	async dockerMessage(id, m) {
		const fail = (error) => this.sendJson({ t: "d.res", id, error });
		if (m.engine !== "vm") {
			const d = this.dockers.get("docker");
			if (!d) return fail("the helper runs with --no-docker");
			if (m.t === "d.vm-start") return fail("not the VM");
			return void d.message(m);
		}
		if (!vm) return fail("the helper runs with --no-vm");
		// The VM is up: hand the message on now, as for your Docker (stream data may follow it at once).
		const up = this.dockers.get("vm");
		if (m.t !== "d.vm-start" && vm.state === "ready" && up && up.docker === vm.docker) return void up.message(m);
		let api;
		try {
			api = await vm.start((status) => this.sendJson({ t: "d.progress", id, status }));
		} catch (e) {
			return fail(`the helper's VM didn't start: ${e.message}`);
		}
		if (!vmCleaned) {
			vmCleaned = true;
			const n = await api.cleanup().catch(() => 0);
			if (n) log(`removed ${n} leftover container(s)/network(s) in the helper's VM`);
		}
		let d = this.dockers.get("vm");
		if (d?.docker !== api) {
			d?.teardown();
			this.dockers.set("vm", (d = new DockerSession(api, this)));
		}
		if (m.t === "d.vm-start") return this.sendJson({ t: "d.res", id, ok: true, vm: vm.status() });
		d.message(m);
	}

	/** ICMP echo needs privileges a helper shouldn't have: ask the system's ping (one probe). */
	ping(id, host) {
		if (!allowed(host)) return this.sendJson({ t: "pong", id, ok: false, code: "EACCES" });
		const win = platform() === "win32";
		const args = win ? ["-n", "1", "-w", "1000", host] : platform() === "darwin" ? ["-c", "1", "-t", "1", host] : ["-c", "1", "-W", "1", host];
		execFile("ping", args, { timeout: 3000, windowsHide: true }, (err, stdout) => {
			// Windows ping exits 0 on "Destination host unreachable"; trust a TTL= line there.
			const ok = !err && (!win || /TTL=/i.test(stdout));
			this.sendJson({ t: "pong", id, ok });
		});
	}
}
