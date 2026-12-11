// The range's way out to your real network, through the optional local
// helper (helper/webrange-helper.mjs). A browser page can't open TCP or
// UDP sockets, so it talks to the helper over a WebSocket on 127.0.0.1 and
// the helper opens the real ones.
//
// Two features use it, both off unless the range config asks:
//
// - Host LAN (`hostLan:` on a network or a box). Each network's bridge is
//   its boxes' default gateway (switch.js). Frames a box sends to the
//   bridge for an address that is in no range network, but is in the host
//   LAN ranges allowed for that box, are taken off the switch here and
//   answered as if the far host were on the other side of a NAT router:
//   TCP is ended here (a small TCP of our own, below) and carried as a
//   stream through the helper, UDP datagrams go out on a helper socket,
//   and pings go through the helper's system ping. A box's SYN is held
//   until the helper's connect() succeeds, so open ports answer SYN-ACK,
//   closed ones RST and silent ones nothing, as nmap expects.
//
// - Port forwards (`forwards:` at the top level): the helper listens on
//   127.0.0.1:<port> on your computer, and each connection is piped into
//   the range from a box (Box.openTcp), to that box itself or to another
//   address it can reach.

import { ip4, ip4str } from "./switch.js";
import { parseSubnet } from "./range.js";

/** Where the helper listens unless the config's `helper:` says otherwise. */
export const DEFAULT_HELPER = "ws://127.0.0.1:7655";

/** Whether a spec uses the helper at all. */
export const usesHelper = (spec) =>
	!!(spec.forwards?.length || spec.networks.some((n) => n.hostLan != null && n.hostLan !== false) || spec.boxes.some((b) => b.hostLan != null && b.hostLan !== false));

// --- The helper link -----------------------------------------------------

/**
 * The WebSocket to the helper, multiplexing connections by id. Reconnects
 * while the range runs; `state` is "connecting" | "up" | "down".
 */
export class HelperLink {
	constructor(url, onChange) {
		this.url = url;
		this.onChange = onChange;
		this.state = "connecting";
		this.hello = null;
		this.error = null;
		/** id -> handlers { ok, err, data, end, close, pong } */
		this.conns = new Map();
		/** helper-made ids (forwarded connections) are handled by onAccept */
		this.onAccept = null;
		this.onListen = null;
		this.onUp = null;
		/** Docker (local.js): a box's container stopped; the link went down. */
		this.onBoxExit = null;
		this.onDown = null;
		/** Docker (local.js): a box's wland relay connected (GUI apps), on a helper-made id. */
		this.onGui = null;
		this.upWaiters = [];
		this.nextId = 1;
		this.stopped = false;
		this.retry = 1000;
		this.open();
	}

	open() {
		if (this.stopped) return;
		let ws;
		try {
			ws = new WebSocket(this.url);
		} catch (e) {
			return this.down(e.message);
		}
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		ws.onmessage = (e) => this.message(e.data);
		ws.onclose = () => {
			if (this.ws !== ws) return;
			this.ws = null;
			for (const [id, h] of this.conns) h.close?.("the helper went away"), this.conns.delete(id);
			this.down(this.hello ? "the helper stopped" : "no helper answered");
		};
	}

	down(why) {
		if (this.hello) this.onDown?.();
		this.state = "down";
		this.error = why;
		this.hello = null;
		this.onChange?.();
		if (this.stopped) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.open(), this.retry);
		this.retry = Math.min(this.retry * 2, 15000);
	}

	/** Resolves once the helper has said hello (rejects after `ms`). */
	whenUp(ms) {
		if (this.up) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const w = { resolve: () => { clearTimeout(t); resolve(); } };
			const t = setTimeout(() => {
				this.upWaiters = this.upWaiters.filter((x) => x !== w);
				reject(new Error("no helper"));
			}, ms);
			this.upWaiters.push(w);
		});
	}

	stop() {
		this.stopped = true;
		clearTimeout(this.timer);
		try { this.ws?.close(); } catch {}
		this.ws = null;
	}

	get up() {
		return this.state === "up";
	}

	/** Bytes waiting to go to the helper: the page's view of the WebSocket's backlog. */
	get backlog() {
		return this.ws?.bufferedAmount ?? 0;
	}

	message(data) {
		if (typeof data !== "string") {
			const b = new Uint8Array(data);
			if (b.length < 4) return;
			const id = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
			this.conns.get(id)?.data?.(b.subarray(4));
			return;
		}
		let m;
		try { m = JSON.parse(data); } catch { return; }
		if (m.t === "hello") {
			this.hello = m;
			this.state = "up";
			this.error = null;
			this.retry = 1000;
			for (const w of this.upWaiters.splice(0)) w.resolve();
			this.onUp?.();
			this.onChange?.();
			return;
		}
		if (m.t === "accept") return void this.onAccept?.(m.port, m.id >>> 0);
		if (m.t === "d.exit") return void this.onBoxExit?.(m);
		if (m.t === "d.gui") return void (this.onGui ? this.onGui(m) : this.json({ t: "close", id: m.id >>> 0 }));
		if (m.t === "d.vm") {
			// The helper's VM (helper/vm.mjs) started, failed or stopped.
			if (this.hello) this.hello.vm = m.vm;
			return void this.onChange?.();
		}
		if (m.t === "listening" || m.t === "listen-err") return void this.onListen?.(m);
		const h = this.conns.get(m.id >>> 0);
		if (!h) return;
		if (m.t === "ok") h.ok?.(m.tls);
		else if (m.t === "d.res") (h.stream ? null : this.conns.delete(m.id)), h.res?.(m);
		else if (m.t === "d.progress") h.progress?.(m);
		else if (m.t === "d.exited") this.conns.delete(m.id), h.exited?.(m);
		else if (m.t === "err") this.conns.delete(m.id), h.err?.(m.code, m.message);
		else if (m.t === "end") h.end?.();
		else if (m.t === "close") this.conns.delete(m.id), h.close?.(m.code);
		else if (m.t === "pong") this.conns.delete(m.id), h.pong?.(m.ok);
	}

	json(o) {
		if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o));
	}

	data(id, bytes) {
		if (this.ws?.readyState !== 1) return;
		const out = new Uint8Array(4 + bytes.length);
		out[0] = id >>> 24; out[1] = id >>> 16; out[2] = id >>> 8; out[3] = id;
		out.set(bytes, 4);
		this.ws.send(out);
	}

	/** Open a connection (kind "tcp" | "udp" | "ping") with handlers; returns its id. */
	open3(kind, host, port, handlers) {
		const id = this.nextId++ & 0x7fffffff;
		this.conns.set(id, handlers);
		this.json(kind === "ping" ? { t: "ping", id, host } : { t: kind, id, host, port });
		return id;
	}

	close(id) {
		if (this.conns.delete(id)) this.json({ t: "close", id });
	}
}

// --- Frames --------------------------------------------------------------

const ETH = 14;
export const macBytes = (s) => Uint8Array.from(s.split(":"), (x) => parseInt(x, 16));

function sum16(b, off, len, s = 0) {
	const end = off + (len & ~1);
	for (let i = off; i < end; i += 2) s += (b[i] << 8) | b[i + 1];
	if (len & 1) s += b[off + len - 1] << 8;
	return s;
}
function csum(b, off, len, s = 0) {
	s = sum16(b, off, len, s);
	while (s > 0xffff) s = (s & 0xffff) + Math.floor(s / 0x10000);
	return ~s & 0xffff;
}

let ipId = 1;

/** An Ethernet + IPv4 frame from `src` to `dst` carrying `l4` (protocol `proto`), checksums filled in. */
function ipFrame({ dstMac, srcMac, src, dst, proto }, l4len, fill) {
	const f = new Uint8Array(ETH + 20 + l4len);
	f.set(dstMac, 0);
	f.set(srcMac, 6);
	f[12] = 0x08; f[13] = 0x00;
	const ip = ETH;
	f[ip] = 0x45;
	const tot = 20 + l4len;
	f[ip + 2] = tot >> 8; f[ip + 3] = tot;
	const id = ipId++ & 0xffff;
	f[ip + 4] = id >> 8; f[ip + 5] = id;
	if (proto === 6) f[ip + 6] = 0x40; // DF
	f[ip + 8] = 64;
	f[ip + 9] = proto;
	for (let i = 0; i < 4; i++) { f[ip + 12 + i] = (src >>> (24 - 8 * i)) & 255; f[ip + 16 + i] = (dst >>> (24 - 8 * i)) & 255; }
	const c = csum(f, ip, 20);
	f[ip + 10] = c >> 8; f[ip + 11] = c;
	fill(f, ETH + 20);
	if (proto === 6 || proto === 17) {
		const l4 = ETH + 20, ck = l4 + (proto === 6 ? 16 : 6);
		let k = csum(f, l4, l4len, sum16(f, ip + 12, 8) + proto + l4len);
		if (proto === 17 && !k) k = 0xffff;
		f[ck] = k >> 8; f[ck + 1] = k;
	} else if (proto === 1) {
		const k = csum(f, ETH + 20, l4len);
		f[ETH + 22] = k >> 8; f[ETH + 23] = k;
	}
	return f;
}

const rd32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const wr32 = (b, o, v) => { b[o] = v >>> 24; b[o + 1] = v >>> 16; b[o + 2] = v >>> 8; b[o + 3] = v; };
/** a - b as a signed 32-bit sequence distance. */
const seqDiff = (a, b) => (a - b) | 0;

const FIN = 1, SYN = 2, RST = 4, PSH = 8, ACK = 16;
const WINDOW = 65535;
const MSS = 1460;
/** Stop reading the helper's side of a connection while this much waits for the box. */
const QUEUE_HIGH = 512 * 1024, QUEUE_LOW = 128 * 1024;
/** Close the box's windows while this much waits to go to the helper. */
const BACKLOG_HIGH = 4 * 1024 * 1024;

// --- Host LAN gateway ----------------------------------------------------

/**
 * One per running range: owns the helper link, takes host-LAN frames off
 * the switches (`take`) and opens port forwards.
 */
export class HostNet {
	/** @param {object} app the running range (spec, switches, boxes) */
	constructor(app, onChange) {
		this.app = app;
		this.spec = app.spec;
		this.onChange = onChange;
		this.rangeNets = this.spec.networks.map((n) => parseSubnet(n.subnet)).filter(Boolean);
		/** "net/box" -> true (the helper's LAN) | [cidr] | null */
		this.rules = new Map();
		for (const b of this.spec.boxes)
			for (const nic of b.nics ?? []) {
				const net = this.spec.networks.find((n) => n.name === nic.net);
				const v = b.hostLan !== undefined ? b.hostLan : net?.hostLan;
				this.rules.set(`${nic.net}/${b.name}`, v === true ? true : Array.isArray(v) && v.length ? v.map(parseCidr).filter(Boolean) : null);
			}
		this.tcp = new Map();
		this.udp = new Map();
		/** Forwards: port -> { spec, state: "waiting"|"listening"|"failed", error } */
		this.forwards = new Map((this.spec.forwards ?? []).map((f) => [Number(f.port), { spec: f, state: "waiting", error: null }]));
		// The helper link is the range's (main.js), shared with boxes on your computer (local.js).
		this.link = app.helper;
		const prev = this.link.onChange;
		this.link.onChange = () => { prev?.(); this.changed(); };
		this.link.onUp = () => {
			for (const [port, f] of this.forwards) {
				f.state = "waiting";
				this.link.json({ t: "listen", port });
			}
		};
		this.link.onListen = (m) => {
			const f = this.forwards.get(m.port);
			if (!f) return;
			f.state = m.t === "listening" ? "listening" : "failed";
			f.error = m.message ?? null;
			this.changed();
		};
		this.link.onAccept = (port, id) => this.accept(port, id);
		// A link kept from the range before (main.js linkHelper) is up already: ask for the forwards now.
		if (this.link.up) this.link.onUp();
		this.windowTimer = setInterval(() => this.tick(), 200);
	}

	/**
	 * The range changed while it runs (main.js apply): host LAN rules and
	 * networks from `spec`, and forwards opened and closed to match it.
	 */
	reconfigure(spec) {
		this.spec = spec;
		this.rangeNets = spec.networks.map((n) => parseSubnet(n.subnet)).filter(Boolean);
		this.rules = new Map();
		for (const b of spec.boxes)
			for (const nic of b.nics ?? []) {
				const net = spec.networks.find((n) => n.name === nic.net);
				const v = b.hostLan !== undefined ? b.hostLan : net?.hostLan;
				this.rules.set(`${nic.net}/${b.name}`, v === true ? true : Array.isArray(v) && v.length ? v.map(parseCidr).filter(Boolean) : null);
			}
		const want = new Map((spec.forwards ?? []).map((f) => [Number(f.port), f]));
		for (const port of [...this.forwards.keys()]) {
			if (want.has(port)) continue;
			this.forwards.delete(port);
			if (this.link.up) this.link.json({ t: "unlisten", port });
		}
		for (const [port, f] of want) {
			const had = this.forwards.get(port);
			if (had) {
				had.spec = f;
				continue;
			}
			this.forwards.set(port, { spec: f, state: "waiting", error: null });
			if (this.link.up) this.link.json({ t: "listen", port });
		}
		this.changed();
	}

	changed() {
		if (!this.link.up) for (const f of this.forwards.values()) f.state = "waiting";
		this.onChange?.(this);
	}

	stop() {
		clearInterval(this.windowTimer);
		for (const f of this.tcp.values()) f.dispose();
		for (const u of this.udp.values()) clearTimeout(u.idle);
		this.tcp.clear();
		this.udp.clear();
	}

	/** The host LAN ranges in use (from the helper when `true`), for the UI. */
	get lan() {
		return (this.link.hello?.lan ?? []).map(parseCidr).filter(Boolean);
	}

	/** Host networks that clash with a range network (range addresses win). */
	get clashes() {
		const out = [];
		for (const c of this.lan)
			for (const n of this.spec.networks) {
				const sn = parseSubnet(n.subnet);
				if (sn && overlap(c, sn)) out.push({ lan: c.text, net: n.name, subnet: n.subnet });
			}
		return out;
	}

	/** Whether this range has host LAN mapped anywhere. */
	get mapsLan() {
		return [...this.rules.values()].some(Boolean);
	}

	inRange(ip) {
		return this.rangeNets.some((sn) => ((ip & sn.mask) >>> 0) === sn.net);
	}

	/** Is `dst` host LAN for frames from `port` (a switch port) on switch `sw`? */
	allowedFor(sw, port, dst) {
		const box = port.name.split("/")[0];
		const rule = this.rules.get(`${sw.name}/${box}`);
		if (!rule || this.inRange(dst)) return false;
		const cidrs = rule === true ? this.lan : rule;
		// Before the helper answers, `true` can't be known: claim the private ranges so boxes get a clear "unreachable".
		if (rule === true && !this.link.up) return isPrivate(dst);
		return cidrs.some((c) => ((dst & c.mask) >>> 0) === c.net);
	}

	/**
	 * A frame a box sent into switch `sw` on `port`: true if it was host LAN
	 * traffic and is handled here (the bridge never sees it).
	 */
	take(sw, port, f) {
		if (f.length < ETH + 20 || f[12] !== 0x08 || f[13] !== 0x00 || !sw.bridgeMacBytes) return false;
		for (let i = 0; i < 6; i++) if (f[i] !== sw.bridgeMacBytes[i]) return false;
		const ip = ETH;
		if (f[ip] >> 4 !== 4) return false;
		const dst = rd32(f, ip + 16);
		if (!this.allowedFor(sw, port, dst)) return false;
		const ihl = (f[ip] & 15) * 4;
		let tot = (f[ip + 2] << 8) | f[ip + 3];
		if (!tot || tot > f.length - ETH) tot = f.length - ETH; // TSO frames may carry 0
		const p = {
			sw, port, proto: f[ip + 9],
			src: rd32(f, ip + 12), dst,
			boxMac: f.slice(6, 12),
			l4: ETH + ihl, end: ETH + tot,
		};
		if (((f[ip + 6] & 0x3f) | f[ip + 7]) !== 0) return true; // fragments: not supported, dropped
		if (!this.link.up) {
			this.unreachable(f, p, 1);
			return true;
		}
		if (p.proto === 6) this.onTcp(f, p);
		else if (p.proto === 17) this.onUdp(f, p);
		else if (p.proto === 1) this.onIcmp(f, p);
		return true;
	}

	/** A frame from the far host (`p.dst`) to the box. */
	toBox(p, proto, l4len, fill) {
		const frame = ipFrame({ dstMac: p.boxMac, srcMac: p.sw.bridgeMacBytes, src: p.dst, dst: p.src, proto }, l4len, fill);
		p.port.deliver(frame);
	}

	/** ICMP destination unreachable (code 1 host, 13 prohibited) for the frame `f`. */
	unreachable(f, p, code) {
		const quote = f.subarray(ETH, Math.min(p.end, p.l4 + 8));
		const frame = ipFrame({ dstMac: p.boxMac, srcMac: p.sw.bridgeMacBytes, src: ip4(p.sw.bridgeIp), dst: p.src, proto: 1 }, 8 + quote.length, (o, at) => {
			o[at] = 3; o[at + 1] = code;
			o.set(quote, at + 8);
		});
		p.port.deliver(frame);
	}

	// --- ICMP echo ---

	onIcmp(f, p) {
		if (f[p.l4] !== 8) return; // echo requests only
		const body = f.slice(p.l4 + 4, p.end); // id, seq, payload
		this.link.open3("ping", ip4str(p.dst), 0, {
			pong: (ok) => {
				if (!ok) return;
				this.toBox(p, 1, 4 + body.length, (o, at) => { o[at] = 0; o.set(body, at + 4); });
			},
		});
	}

	// --- UDP ---

	onUdp(f, p) {
		const sport = (f[p.l4] << 8) | f[p.l4 + 1], dport = (f[p.l4 + 2] << 8) | f[p.l4 + 3];
		const payload = f.slice(p.l4 + 8, p.end);
		const key = `${p.sw.name}/${p.src}:${sport}>${p.dst}:${dport}`;
		let u = this.udp.get(key);
		if (!u) {
			u = { p: { ...p, sport, dport }, ready: false, queue: [], idle: 0 };
			this.udp.set(key, u);
			u.id = this.link.open3("udp", ip4str(p.dst), dport, {
				ok: () => { u.ready = true; for (const d of u.queue) this.link.data(u.id, d); u.queue = []; },
				err: (code) => {
					this.udp.delete(key);
					if (code === "EACCES") this.unreachable(f, p, 13);
				},
				close: () => this.udp.delete(key),
				data: (d) => this.toBox(u.p, 17, 8 + d.length, (o, at) => {
					o[at] = dport >> 8; o[at + 1] = dport; o[at + 2] = sport >> 8; o[at + 3] = sport;
					const n = 8 + d.length;
					o[at + 4] = n >> 8; o[at + 5] = n;
					o.set(d, at + 8);
				}),
			});
		}
		if (u.ready) this.link.data(u.id, payload);
		else u.queue.push(payload);
		clearTimeout(u.idle);
		u.idle = setTimeout(() => { this.udp.delete(key); this.link.close(u.id); }, 120000);
	}

	// --- TCP ---

	onTcp(f, p) {
		const t = p.l4;
		const sport = (f[t] << 8) | f[t + 1], dport = (f[t + 2] << 8) | f[t + 3];
		const key = `${p.sw.name}/${p.src}:${sport}>${p.dst}:${dport}`;
		const flags = f[t + 13];
		let flow = this.tcp.get(key);
		if (flow?.state === "done" && flags & SYN && !(flags & ACK)) {
			flow.dispose();
			this.tcp.delete(key);
			flow = null;
		}
		if (!flow) {
			if (flags & RST) return;
			if (!(flags & SYN) || flags & ACK) {
				// No such connection: reset, as a host would.
				const seg = { ...p, sport, dport };
				const ack = rd32(f, t + 8);
				const len = p.end - t - (f[t + 12] >> 4) * 4 + (flags & SYN ? 1 : 0) + (flags & FIN ? 1 : 0);
				return void sendSeg(this, seg, flags & ACK ? ack : 0, (rd32(f, t + 4) + len) >>> 0, RST | (flags & ACK ? 0 : ACK), 0, null);
			}
			flow = new TcpFlow(this, key, { ...p, sport, dport }, f);
			this.tcp.set(key, flow);
			return;
		}
		flow.segment(f, p);
	}

	/** Every 200 ms: retransmits, and window updates once the helper's backlog drains. */
	tick() {
		const now = Date.now();
		const open = this.link.backlog < BACKLOG_HIGH;
		for (const fl of this.tcp.values()) {
			if (open && fl.windowClosed) {
				fl.windowClosed = false;
				fl.sendAck();
			}
			if (fl.rtoAt && now >= fl.rtoAt) fl.retransmit();
		}
	}

	// --- Port forwards ---

	/** A connection to forwarded port `port` on the host: pipe it into the range. */
	async accept(port, id) {
		const fw = this.forwards.get(port);
		const fail = () => this.link.close(id);
		if (!fw) return fail();
		const { box: boxName, to } = fw.spec;
		const box = this.app.boxes.get(boxName);
		const [host, p] = forwardTarget(to, box);
		const queue = [];
		let conn = null, closed = false;
		this.link.conns.set(id, {
			data: (d) => (conn ? conn.write(d) : queue.push(d.slice())),
			end: () => conn?.shut(),
			close: () => { closed = true; conn?.close(); },
		});
		try {
			if (!box) throw new Error(`no box ${boxName}`);
			conn = await box.openTcp(host, p);
		} catch (e) {
			console.warn(`[forward ${port}] ${boxName} -> ${host}:${p}: ${e.message}`);
			return fail();
		}
		if (closed) return conn.close();
		for (const d of queue) conn.write(d);
		this.link.json({ t: "resume", id });
		(async () => {
			const r = conn.readable.getReader();
			try {
				for (;;) {
					const { value, done } = await r.read();
					if (done) break;
					this.link.data(id, value);
				}
				this.link.json({ t: "end", id });
			} catch {
				this.link.close(id);
			}
		})();
	}
}

/** A forward's `to` as [host, port] seen from `box`: a port alone is the box itself. */
export function forwardTarget(to, box) {
	const s = String(to);
	const m = /^(?:(.+):)?(\d+)$/.exec(s);
	if (!m) return [null, 0];
	return [m[1] ?? box?.nic?.ip ?? "127.0.0.1", Number(m[2])];
}

/** The ingress side of one TCP connection a box opened to a host on the LAN. */
class TcpFlow {
	constructor(net, key, p, f) {
		this.net = net;
		this.key = key;
		this.p = p;
		const t = p.l4;
		this.irs = rd32(f, t + 4);
		this.rcvNxt = (this.irs + 1) >>> 0;
		this.iss = (Math.random() * 0x100000000) >>> 0;
		this.sndUna = this.iss;
		this.sndNxt = this.iss;
		this.sndWnd = (f[t + 14] << 8) | f[t + 15];
		this.mss = Math.min(MSS, synMss(f, t) ?? 536);
		/** Bytes from the helper from sndUna on: sent-but-unacked, then unsent. */
		this.out = [];
		this.outLen = 0;
		this.helperEnded = false;
		this.finSent = false;
		this.boxFin = false;
		this.state = "connecting";
		this.rtoAt = 0;
		this.rto = 400;
		this.tries = 0;
		this.paused = false;
		this.windowClosed = false;
		// A builder's gateway (build/net.js) names the far host instead of its placeholder address.
		this.id = net.link.open3("tcp", net.hostOf?.(p.dst) ?? ip4str(p.dst), p.dport, {
			ok: () => {
				if (this.state !== "connecting") return void net.link.close(this.id);
				this.state = "synrcvd";
				this.sendSynAck();
			},
			err: (code) => {
				if (this.state !== "connecting") return;
				this.finish();
				if (code === "ECONNREFUSED") sendSeg(net, p, 0, this.rcvNxt, RST | ACK, 0, null);
				else if (code === "EACCES") net.unreachable(f, p, 13);
				else if (code === "EHOSTUNREACH" || code === "ENETUNREACH") net.unreachable(f, p, 1);
				// Anything else (a timeout): silence, as a filtered port gives.
			},
			data: (d) => this.fromHelper(d),
			end: () => { this.helperEnded = true; this.pump(); },
			close: (code) => {
				if (this.state === "done") return;
				// A close after the far end's FIN: deliver what is queued, then our FIN, as usual.
				if (this.helperEnded && !code) {
					this.helperClosed = true;
					return void this.pump();
				}
				// Reset or lost: so is the box's connection.
				sendSeg(net, p, this.sndNxt, this.rcvNxt, RST | ACK, 0, null);
				this.finish();
			},
		});
	}

	dispose() {
		this.net.link.close(this.id);
		this.state = "done";
		this.rtoAt = 0;
	}

	finish() {
		this.net.link.close(this.id);
		this.state = "done";
		this.rtoAt = 0;
		this.net.tcp.delete(this.key);
	}

	get window() {
		if (this.net.link.backlog >= BACKLOG_HIGH) {
			this.windowClosed = true;
			return 0;
		}
		return WINDOW;
	}

	send(seq, flags, data) {
		sendSeg(this.net, this.p, seq, this.rcvNxt, flags, this.window, data, flags & SYN ? this.mss : 0);
	}

	sendSynAck() {
		this.sndNxt = (this.iss + 1) >>> 0;
		this.send(this.iss, SYN | ACK, null);
		this.arm();
	}

	sendAck() {
		this.send(this.sndNxt, ACK, null);
	}

	arm() {
		this.rtoAt = Date.now() + this.rto;
	}

	/** A segment from the box. */
	segment(f, p) {
		const t = p.l4;
		const flags = f[t + 13];
		const seq = rd32(f, t + 4), ack = rd32(f, t + 8);
		const data = t + (f[t + 12] >> 4) * 4;
		if (flags & RST) {
			this.finish();
			return;
		}
		if (this.state === "connecting") return; // the SYN again: still waiting for the helper
		if (flags & SYN) {
			if (this.state === "synrcvd") this.sendSynAck();
			return;
		}
		this.p.port = p.port; // a router box may change which port it comes in on
		if (flags & ACK) this.onAck(ack, (f[t + 14] << 8) | f[t + 15]);
		if (this.state === "done") {
			if (flags & FIN || p.end > data) this.sendAck();
			return;
		}
		let len = p.end - data;
		let off = data;
		const d = seqDiff(seq, this.rcvNxt);
		if (len || flags & FIN) {
			if (d > 0) return this.sendAck(); // a gap: ask again for what we expect
			if (d < 0) {
				// Old bytes again, maybe with new ones after them.
				off += -d;
				len -= -d;
				if (len < 0) return this.sendAck();
			}
			if (len) {
				this.net.link.data(this.id, f.subarray(off, off + len));
				this.rcvNxt = (this.rcvNxt + len) >>> 0;
			}
			if (flags & FIN && !this.boxFin) {
				this.boxFin = true;
				this.rcvNxt = (this.rcvNxt + 1) >>> 0;
				this.net.link.json({ t: "end", id: this.id });
			}
			if (!this.queuedAck) {
				this.queuedAck = true;
				queueMicrotask(() => {
					this.queuedAck = false;
					if (this.state !== "done" || this.boxFin) this.sendAck();
				});
			}
		}
		this.maybeDone();
	}

	onAck(ack, wnd) {
		const acked = seqDiff(ack, this.sndUna);
		if (acked < 0 || seqDiff(ack, this.sndNxt) > 0) return;
		this.sndWnd = wnd;
		if (this.state === "synrcvd") {
			if (ack !== ((this.iss + 1) >>> 0)) return;
			this.state = "established";
			this.sndUna = ack;
			this.rtoAt = 0;
			this.rto = 400;
			this.tries = 0;
			this.pump();
			return;
		}
		if (acked > 0) {
			let n = acked;
			if (this.finSent && ack === this.sndNxt) n--, (this.finAcked = true);
			this.drop(Math.min(n, this.outLen));
			this.sndUna = ack;
			this.tries = 0;
			this.rto = 400;
			this.rtoAt = this.sndUna === this.sndNxt ? 0 : Date.now() + this.rto;
			if (this.paused && this.outLen < QUEUE_LOW) {
				this.paused = false;
				this.net.link.json({ t: "resume", id: this.id });
			}
		}
		this.pump();
	}

	fromHelper(d) {
		if (this.state === "done") return;
		this.out.push(d.slice());
		this.outLen += d.length;
		if (!this.paused && this.outLen > QUEUE_HIGH) {
			this.paused = true;
			this.net.link.json({ t: "pause", id: this.id });
		}
		this.pump();
	}

	/** Send what the box's window allows. */
	pump() {
		if (this.state !== "established") return;
		let inflight = seqDiff(this.sndNxt, this.sndUna) - (this.finSent ? 1 : 0);
		if (this.finSent) return;
		while (inflight < this.outLen) {
			const room = this.sndWnd - inflight;
			// A closed window gets a one-byte probe from the retransmit timer.
			if (room <= 0) {
				if (!this.rtoAt) this.arm();
				break;
			}
			const n = Math.min(this.mss, this.outLen - inflight, room);
			this.send(this.sndNxt, ACK | PSH, this.slice(inflight, n));
			this.sndNxt = (this.sndNxt + n) >>> 0;
			inflight += n;
			if (!this.rtoAt) this.arm();
		}
		if (this.helperEnded && inflight === this.outLen && !this.finSent) {
			this.send(this.sndNxt, FIN | ACK, null);
			this.sndNxt = (this.sndNxt + 1) >>> 0;
			this.finSent = true;
			if (!this.rtoAt) this.arm();
		}
		this.maybeDone();
	}

	maybeDone() {
		if (this.finSent && this.finAcked && this.boxFin && this.state !== "done") {
			this.net.link.close(this.id);
			this.state = "done";
			this.rtoAt = 0;
			// Kept a little while to answer a FIN sent again.
			setTimeout(() => { if (this.net.tcp.get(this.key) === this) this.net.tcp.delete(this.key); }, 5000);
		}
	}

	retransmit() {
		const inflight0 = seqDiff(this.sndNxt, this.sndUna) - (this.finSent ? 1 : 0);
		if (this.state === "established" && inflight0 === 0 && this.outLen && this.sndWnd === 0) {
			// Zero-window probe: one byte the box may or may not take (as long as it takes).
			this.send(this.sndUna, ACK, this.slice(0, 1));
			this.sndNxt = (this.sndUna + 1) >>> 0;
			this.rto = Math.min(this.rto * 2, 8000);
			return this.arm();
		}
		if (++this.tries > 10) {
			sendSeg(this.net, this.p, this.sndNxt, this.rcvNxt, RST | ACK, 0, null);
			return this.finish();
		}
		this.rto = Math.min(this.rto * 2, 8000);
		if (this.state === "synrcvd") return this.sendSynAck();
		if (this.state !== "established") return void (this.rtoAt = 0);
		// Go back to the oldest unacked byte.
		this.sndNxt = this.sndUna;
		this.finSent = false;
		this.rtoAt = 0;
		this.pump();
		if (!this.rtoAt && seqDiff(this.sndNxt, this.sndUna) > 0) this.arm();
	}

	/** `n` bytes of `out` from offset `at`. */
	slice(at, n) {
		const res = new Uint8Array(n);
		let got = 0;
		for (const c of this.out) {
			if (at >= c.length) { at -= c.length; continue; }
			const k = Math.min(c.length - at, n - got);
			res.set(c.subarray(at, at + k), got);
			got += k;
			at = 0;
			if (got === n) break;
		}
		return res;
	}

	drop(n) {
		this.outLen -= n;
		while (n > 0) {
			const c = this.out[0];
			if (c.length <= n) { n -= c.length; this.out.shift(); }
			else { this.out[0] = c.subarray(n); n = 0; }
		}
	}
}

/** The MSS option of a SYN, if it has one. */
function synMss(f, t) {
	const end = t + (f[t + 12] >> 4) * 4;
	for (let i = t + 20; i < end;) {
		const k = f[i];
		if (k === 0) break;
		if (k === 1) { i++; continue; }
		if (k === 2 && f[i + 1] === 4) return (f[i + 2] << 8) | f[i + 3];
		i += f[i + 1] || 1;
	}
	return null;
}

/** A TCP segment from the far host to the box. */
function sendSeg(net, p, seq, ack, flags, wnd, data, mss = 0) {
	const opt = mss ? 4 : 0;
	const n = data?.length ?? 0;
	net.toBox(p, 6, 20 + opt + n, (o, at) => {
		o[at] = p.dport >> 8; o[at + 1] = p.dport; o[at + 2] = p.sport >> 8; o[at + 3] = p.sport;
		wr32(o, at + 4, seq);
		wr32(o, at + 8, ack);
		o[at + 12] = ((20 + opt) / 4) << 4;
		o[at + 13] = flags;
		o[at + 14] = wnd >> 8; o[at + 15] = wnd;
		if (mss) { o[at + 20] = 2; o[at + 21] = 4; o[at + 22] = mss >> 8; o[at + 23] = mss; }
		if (n) o.set(data, at + 20 + opt);
	});
}

// --- Addresses ------------------------------------------------------------

/** "192.168.1.0/24" (or a bare address, /32) -> { net, mask, prefix, text } or null. */
export function parseCidr(s) {
	const m = /^(\d+\.\d+\.\d+\.\d+)(?:\/(\d{1,2}))?$/.exec(String(s ?? "").trim());
	if (!m || m[1].split(".").some((x) => Number(x) > 255)) return null;
	const prefix = m[2] == null ? 32 : Number(m[2]);
	if (prefix > 32) return null;
	const mask = prefix ? (0xffffffff << (32 - prefix)) >>> 0 : 0;
	const net = (ip4(m[1]) & mask) >>> 0;
	return { net, mask, prefix, text: `${ip4str(net)}/${prefix}` };
}

const overlap = (a, b) => {
	const m = (a.mask & b.mask) >>> 0;
	return ((a.net & m) >>> 0) === ((b.net & m) >>> 0);
};

const PRIVATE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"].map(parseCidr);
const isPrivate = (ip) => PRIVATE.some((c) => ((ip & c.mask) >>> 0) === c.net);

