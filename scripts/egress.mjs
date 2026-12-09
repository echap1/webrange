// The internet for Dockerfile builds (src/build/): RUN steps download
// things (apt, pip, npm, curl), and a page can't open TCP connections, so
// the builder box's connections come here over one WebSocket and this
// opens the real ones. It speaks the local helper's protocol
// (helper/webrange-helper.mjs), TCP only, with one difference: the page
// sends host *names* (the builder's DNS is answered in the page with
// placeholder addresses, src/build/net.js), and this resolves them.
//
// Only builds use it: range boxes never reach it. serve.mjs (and so
// `nix run`) serves it at /_egress, which index.html names.
//
// Who may use it: pages from this server's own origin (the browser's
// Origin header must name the Host it connected to) or a local one.
// Where it connects: public addresses only, unless
// WEBRANGE_EGRESS_ALLOW_PRIVATE=1; WEBRANGE_EGRESS=0 turns it off. Through
// an HTTP proxy when HTTPS_PROXY is set (CONNECT host:port), except for
// NO_PROXY hosts. WEBRANGE_EGRESS_HOSTS=name=address,... names hosts
// itself, like /etc/hosts (tests use it).
//
//   text, page -> here:  {t:"tcp", id, host, port}  {t:"end", id}  {t:"close", id}  {t:"pause", id}  {t:"resume", id}
//   text, here -> page:  {t:"hello", v, egress: true}  {t:"ok", id}  {t:"err", id, code, message}  {t:"end", id}  {t:"close", id}
//   binary, both ways:   u32 id (big-endian), then the bytes

import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect as tcpConnect, isIP } from "node:net";
import { STATUS_CODES } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_BUFFERED = 1 << 20;
export const EGRESS_PATH = "/_egress";

const ip4 = (s) => s.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
const PRIVATE4 = [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
	["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]].map(([n, b]) => [ip4(n), b ? (0xffffffff << (32 - b)) >>> 0 : 0]);

/** Loopback, private, link-local, CGNAT, multicast and reserved addresses. */
export function isPrivate(addr) {
	const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
	if (m) addr = m[1];
	if (isIP(addr) === 4) {
		const a = ip4(addr);
		return PRIVATE4.some(([net, mask]) => ((a & mask) >>> 0) === net);
	}
	const s = addr.toLowerCase();
	return s === "::" || s === "::1" || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s);
}

const env = (k) => process.env[k] ?? process.env[k.toLowerCase()];

/** HTTPS_PROXY as { host, port, auth }, or null. */
function proxyOf() {
	const p = env("HTTPS_PROXY") ?? env("HTTP_PROXY");
	if (!p) return null;
	try {
		const u = new URL(p);
		const auth = u.username ? Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64") : null;
		return { host: u.hostname, port: Number(u.port || 80), auth };
	} catch {
		return null;
	}
}

function noProxy(host) {
	const list = (env("NO_PROXY") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
	const h = host.toLowerCase();
	for (const e of list) {
		if (e === "*") return true;
		if (e.includes("/") && isIP(h) === 4) {
			const [n, b] = e.split("/");
			const mask = Number(b) ? (0xffffffff << (32 - Number(b))) >>> 0 : 0;
			if (isIP(n) === 4 && ((ip4(h) & mask) >>> 0) === ((ip4(n) & mask) >>> 0)) return true;
			continue;
		}
		const d = e.replace(/^\*?\./, "");
		if (h === d || h.endsWith(`.${d}`)) return true;
	}
	return false;
}

const allowPrivate = () => process.env.WEBRANGE_EGRESS_ALLOW_PRIVATE === "1";
const fail = (code, message) => Object.assign(new Error(message), { code });

const fixedHosts = () => new Map((process.env.WEBRANGE_EGRESS_HOSTS ?? "").split(",").map((e) => e.trim().split("=")).filter(([k, v]) => k && v).map(([k, v]) => [k.toLowerCase(), v]));

/** A TCP socket to host:port, directly or through the HTTP proxy. */
async function open(host, port) {
	if (!/^[a-z0-9.:-]+$/i.test(host) || !(port > 0 && port < 65536)) throw fail("EINVAL", `bad address ${host}:${port}`);
	host = fixedHosts().get(host.toLowerCase()) ?? host;
	if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw fail("EACCES", `${host} is a local name`);
	const proxy = proxyOf();
	const viaProxy = proxy && !noProxy(host);
	let addr = host;
	if (isIP(host) || !viaProxy) {
		if (!isIP(host)) addr = (await lookup(host).catch((e) => { throw fail(e.code === "ENOTFOUND" ? "EHOSTUNREACH" : e.code, `can't resolve ${host}`); })).address;
		if (isPrivate(addr) && !allowPrivate()) throw fail("EACCES", `${host} is a private address (WEBRANGE_EGRESS_ALLOW_PRIVATE=1 allows it)`);
	}
	if (!viaProxy) return connectTo(addr, port);
	const s = await connectTo(proxy.host, proxy.port);
	return new Promise((resolve, reject) => {
		let buf = Buffer.alloc(0);
		const target = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
		s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${proxy.auth ? `Proxy-Authorization: Basic ${proxy.auth}\r\n` : ""}\r\n`);
		const onData = (d) => {
			buf = Buffer.concat([buf, d]);
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0) return;
			s.off("data", onData);
			s.pause();
			const status = Number(/^HTTP\/1\.\d (\d+)/.exec(buf.subarray(0, end).toString())?.[1] ?? 0);
			if (status !== 200) {
				s.destroy();
				return reject(fail(status === 403 ? "EACCES" : "ECONNREFUSED", `the proxy answered ${status} for ${target}`));
			}
			const rest = buf.subarray(end + 4);
			if (rest.length) s.unshift(rest);
			resolve(s);
		};
		s.on("data", onData);
		s.once("error", reject);
	});
}

function connectTo(host, port) {
	return new Promise((resolve, reject) => {
		const s = tcpConnect({ host, port, timeout: 15000 });
		s.once("connect", () => { s.setTimeout(0); s.setNoDelay(true); s.off("error", reject); resolve(s); });
		s.once("timeout", () => s.destroy(fail("ETIMEDOUT", `${host}:${port} timed out`)));
		s.once("error", reject);
	});
}

/** Whether a page from `origin` may use the egress of a server reached as `host`. */
function originOk(origin, host) {
	try {
		const u = new URL(origin);
		if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return true;
		return u.host === host;
	} catch {
		return false;
	}
}

/** Answer an HTTP upgrade to EGRESS_PATH (serve.mjs). */
export function egressUpgrade(req, sock) {
	const refuse = (code, why) => sock.end(`HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${why}\n`);
	if (process.env.WEBRANGE_EGRESS === "0") return refuse(403, "build egress is off on this server");
	if (!originOk(req.headers.origin ?? "", req.headers.host ?? "")) return refuse(403, "only pages from this server may use its build egress");
	if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"]) return refuse(400, "expected a WebSocket upgrade");
	const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
	sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	sock.setNoDelay(true);
	new Session(sock);
}

/** One page's WebSocket and its connections. */
class Session {
	constructor(sock) {
		this.sock = sock;
		this.buf = Buffer.alloc(0);
		this.frag = null;
		/** id -> { s, pausedByPage, pausedByUs } (s null while connecting) */
		this.conns = new Map();
		this.closed = false;
		sock.on("data", (d) => this.onData(d));
		sock.on("drain", () => this.drained());
		sock.on("close", () => this.teardown());
		sock.on("error", () => this.teardown());
		this.sendJson({ t: "hello", v: 1, egress: true });
	}

	onData(d) {
		this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
		for (;;) {
			const b = this.buf;
			if (b.length < 2) return;
			const fin = b[0] & 0x80, op = b[0] & 15, masked = b[1] & 0x80;
			let len = b[1] & 127, off = 2;
			if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
			else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
			if (!masked) return this.close(1002);
			if (b.length < off + 4 + len) return;
			const mask = b.subarray(off, off + 4);
			const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
			for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
			this.buf = b.subarray(off + 4 + len);
			if (op >= 8) {
				if (op === 8) this.close(1000);
				else if (op === 9) this.frame(10, payload);
			} else if (op === 0) {
				if (!this.frag) return this.close(1002);
				this.frag.parts.push(payload);
				if (fin) { const { op: o, parts } = this.frag; this.frag = null; this.message(o, Buffer.concat(parts)); }
			} else if (!fin) this.frag = { op, parts: [payload] };
			else this.message(op, payload);
		}
	}

	frame(op, payload) {
		if (this.closed) return;
		const n = payload.length;
		let head;
		if (n < 126) head = Buffer.from([0x80 | op, n]);
		else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
		else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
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
		for (const c of this.conns.values()) c.s?.destroy();
		this.conns.clear();
	}

	throttle() {
		for (const c of this.conns.values()) if (c.s && !c.pausedByUs) { c.pausedByUs = true; c.s.pause(); }
	}
	drained() {
		for (const c of this.conns.values()) if (c.s && c.pausedByUs) { c.pausedByUs = false; if (!c.pausedByPage) c.s.resume(); }
	}

	message(op, payload) {
		if (op === 2) {
			if (payload.length < 4) return;
			const c = this.conns.get(payload.readUInt32BE(0));
			if (c?.s) c.s.write(payload.subarray(4));
			else c?.queue.push(Buffer.from(payload.subarray(4)));
			return;
		}
		let m;
		try { m = JSON.parse(payload.toString()); } catch { return; }
		const id = m.id >>> 0;
		const c = this.conns.get(id);
		switch (m.t) {
			case "tcp": return void this.openTcp(id, String(m.host), Number(m.port));
			case "end": if (c?.s) c.s.end(); else if (c) c.ended = true; return;
			case "close": if (c) { this.conns.delete(id); c.s?.destroy(); } return;
			case "pause": if (c) { c.pausedByPage = true; c.s?.pause(); } return;
			case "resume": if (c) { c.pausedByPage = false; if (!c.pausedByUs) c.s?.resume(); } return;
		}
	}

	async openTcp(id, host, port) {
		const c = { s: null, pausedByPage: false, pausedByUs: false, queue: [], ended: false };
		this.conns.set(id, c);
		let s;
		try {
			s = await open(host, port);
		} catch (e) {
			if (this.conns.get(id) === c) {
				this.conns.delete(id);
				this.sendJson({ t: "err", id, code: e.code ?? "EIO", message: e.message });
			}
			return;
		}
		if (this.conns.get(id) !== c) return void s.destroy();
		c.s = s;
		for (const d of c.queue) s.write(d);
		c.queue = [];
		if (c.ended) s.end();
		this.sendJson({ t: "ok", id });
		s.on("data", (d) => this.sendData(id, d));
		s.on("end", () => { if (this.conns.get(id) === c) this.sendJson({ t: "end", id }); });
		s.on("error", (e) => {
			if (this.conns.get(id) !== c) return;
			this.conns.delete(id);
			this.sendJson({ t: "close", id, code: e.code });
		});
		s.on("close", () => {
			if (this.conns.get(id) !== c) return;
			this.conns.delete(id);
			this.sendJson({ t: "close", id });
		});
		if (!c.pausedByPage) s.resume();
	}
}
