// Boxes on your computer: the helper's side of WebRange's "Your computer"
// backend. A page that picks it asks the helper (over its WebSocket) to run
// the range's container image boxes as real Docker containers, through the
// Docker Engine API on the local socket, so an amd64 image runs at native
// speed instead of in the browser's emulator.
//
// What the page keeps: the range's networks are still its in-page switches
// (switch.js), and in-browser boxes stay where they are. Each range network
// with a local box gets a Docker network (internal: no way out, and no
// address on your computer, so it can't clash with your LAN), and one agent
// container, the "pump", sits on all of them and carries Ethernet frames
// between those networks and the page's switches (agent.py pump). Local
// containers and in-browser boxes are then on one LAN: same addresses, same
// MACs, ARP and DHCP, sniffable from either side.
//
// Each local box also gets a sidecar agent in its network namespace
// (agent.py side): it names the interfaces eth0, eth1, ... in the range's
// order, turns off checksum and segmentation offloads (so frames leave
// whole, as a real NIC's), sets the box's routes, and opens TCP connections
// from inside the box for the page's web browser windows and port forwards.
// It also carries the box's GUI apps to the page: wland's relay in the box
// dials a unix socket the sidecar listens on (a volume both mount), and each
// connection becomes a stream to the page's compositor, as vsock does for
// boxes in the browser.
//
// Terminals and commands are `docker exec`, builds are `docker build` (the
// CLI when it is installed, so BuildKit; else the Engine API's builder).
// Everything the helper makes is labelled and removed when the page goes
// away, and leftovers of an earlier helper run are removed at start.

import { request } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";

// (The one-file helper, scripts/helper-bin.mjs, carries it in WEBRANGE_AGENT_PY.)
const AGENT = globalThis.WEBRANGE_AGENT_PY ?? readFileSync(new URL("agent.py", import.meta.url), "utf8");
/** The image the agents run in: any image with Python 3 and busybox's ip. */
export const AGENT_IMAGE = process.env.WEBRANGE_AGENT_IMAGE ?? "python:3.12-alpine";
const LABEL = "dev.webrange.helper";
/**
 * The Docker volume that holds the Nix store paths of boxes' `packages:`
 * (the page downloads and checks them, the helper keeps them here), mounted
 * read-only at /nix/store in boxes whose image has no /nix/store of its own.
 * It outlives the helper, so a package is sent from the page once per computer.
 */
export const NIX_VOLUME = "webrange-nix-store";
/** Where a store path the volume holds whole is marked (written after the path, in the same archive). */
const NIX_OK = ".webrange-ok";

// Agent messages (agent.py): u8 type, u32 id, u32 length, payload.
const FRAME = 1, OPEN = 2, DATA = 3, SHUT = 4, CLOSE = 5, OPENED = 6, LOG = 7, ACCEPT = 8;
/**
 * GUI apps in a box (box.gui): the page puts wland's relay at /opt/webrange,
 * in a volume the sidecar shares, and the sidecar listens on GUI_SOCKET
 * there. The relay dials it when the first app starts; each connection goes
 * to the page ({t:"d.gui", range, box, id}) and its compositor (src/gui.js).
 */
const GUI_DIR = "/opt/webrange", GUI_SOCKET = `${GUI_DIR}/gui.sock`;

/** Where the Docker Engine listens: $DOCKER_HOST, else the usual sockets (Docker Desktop, Colima, OrbStack, rootless). */
export function dockerEndpoint() {
	const h = process.env.DOCKER_HOST;
	if (h?.startsWith("unix://")) return { socketPath: h.slice(7), text: h };
	if (h?.startsWith("npipe://")) return { socketPath: h.slice(8).replace(/\//g, "\\"), text: h };
	if (h?.startsWith("tcp://")) {
		const u = new URL(h.replace(/^tcp:/, "http:"));
		return { host: u.hostname, port: Number(u.port) || 2375, text: h };
	}
	if (platform() === "win32") return { socketPath: "\\\\.\\pipe\\docker_engine", text: "npipe:////./pipe/docker_engine" };
	const home = homedir();
	const tries = ["/var/run/docker.sock", `${home}/.docker/run/docker.sock`, `${home}/.colima/default/docker.sock`, `${home}/.orbstack/run/docker.sock`,
		`${home}/.rd/docker.sock`, process.env.XDG_RUNTIME_DIR && `${process.env.XDG_RUNTIME_DIR}/docker.sock`];
	const p = tries.find((t) => t && existsSync(t)) ?? "/var/run/docker.sock";
	return { socketPath: p, text: `unix://${p}` };
}

/** A small Docker Engine API client (HTTP over the local socket). */
export class Docker {
	/** ep: { socketPath } or { host, port }, text (for messages), headers (sent on every request: the helper's VM wants its token), vm (the helper's VM). */
	constructor(ep = dockerEndpoint()) {
		this.ep = ep;
	}

	/** http.request options for a request to this Docker. */
	opts(method, path, headers = {}, extra = {}) {
		const { text, headers: always, vm, ...conn } = this.ep;
		// The VM's own requests (/webrange/...) need a connection of their own: a kept-alive one is spliced to Docker.
		return { ...conn, ...(path.startsWith("/webrange/") ? { agent: false } : {}), ...extra, method, path, headers: { ...always, ...headers } };
	}

	/** One request; resolves { status, headers, body: Buffer }. */
	req(method, path, { body, headers = {}, timeout = 0 } = {}) {
		return new Promise((resolve, reject) => {
			const data = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
			const r = request(this.opts(method, path, { ...(data ? { "content-type": "application/json", "content-length": data.length } : {}), ...headers }, { timeout }), (res) => {
				const parts = [];
				res.on("data", (d) => parts.push(d));
				res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
				res.on("error", reject);
			});
			r.on("error", reject);
			r.on("timeout", () => r.destroy(Object.assign(new Error("Docker didn't answer"), { code: "ETIMEDOUT" })));
			r.end(data ?? undefined);
		});
	}

	/** A request whose answer is JSON; Docker's error message as an Error. */
	async json(method, path, body, opts = {}) {
		const r = await this.req(method, path, { body, ...opts });
		const text = r.body.toString();
		let v = null;
		try { v = text ? JSON.parse(text) : null; } catch {}
		if (r.status >= 400) throw Object.assign(new Error(v?.message ?? (text.trim() || `HTTP ${r.status}`)), { status: r.status });
		return v;
	}

	/** A request that streams JSON lines (pull, build): onLine(obj) for each. */
	lines(method, path, body, onLine, headers = {}) {
		return new Promise((resolve, reject) => {
			const data = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
			const r = request(this.opts(method, path, { ...(data ? { "content-length": data.length } : {}), ...headers }), (res) => {
				let buf = "";
				const err = [];
				res.setEncoding("utf8");
				res.on("data", (d) => {
					if (res.statusCode >= 400) return void err.push(d);
					buf += d;
					let i;
					while ((i = buf.indexOf("\n")) >= 0) {
						const line = buf.slice(0, i).trim();
						buf = buf.slice(i + 1);
						if (line) try { onLine(JSON.parse(line)); } catch {}
					}
				});
				res.on("end", () => {
					if (res.statusCode >= 400) {
						const t = err.join("");
						let m;
						try { m = JSON.parse(t).message; } catch {}
						return reject(new Error(m ?? (t.trim() || `HTTP ${res.statusCode}`)));
					}
					if (buf.trim()) try { onLine(JSON.parse(buf)); } catch {}
					resolve();
				});
			});
			r.on("error", reject);
			r.end(data ?? undefined);
		});
	}

	/** A request whose answer is plain text lines (the VM's builder): onLine(line) for each; resolves the status. */
	textLines(method, path, body, onLine, headers = {}) {
		return new Promise((resolve, reject) => {
			const r = request(this.opts(method, path, { "content-length": body.length, ...headers }, { agent: false }), (res) => {
				let buf = "";
				res.setEncoding("utf8");
				res.on("data", (d) => {
					buf += d;
					let i;
					while ((i = buf.indexOf("\n")) >= 0) {
						onLine(buf.slice(0, i).replace(/\r$/, ""));
						buf = buf.slice(i + 1);
					}
				});
				res.on("end", () => {
					if (buf) onLine(buf);
					resolve(res.statusCode);
				});
				res.on("error", reject);
			});
			r.on("error", reject);
			r.end(body);
		});
	}

	/** A hijacked connection (attach, exec start): resolves the raw socket. */
	hijack(path, body) {
		return new Promise((resolve, reject) => {
			const data = Buffer.from(JSON.stringify(body ?? {}));
			const r = request(this.opts("POST", path, { "content-type": "application/json", "content-length": data.length, connection: "Upgrade", upgrade: "tcp" }));
			r.on("upgrade", (res, sock, head) => {
				if (head?.length) sock.unshift(head);
				resolve(sock);
			});
			r.on("response", (res) => {
				const parts = [];
				res.on("data", (d) => parts.push(d));
				res.on("end", () => {
					const t = Buffer.concat(parts).toString();
					let m;
					try { m = JSON.parse(t).message; } catch {}
					reject(new Error(m ?? (t.trim() || `HTTP ${res.statusCode}`)));
				});
			});
			r.on("error", reject);
			r.end(data);
		});
	}

	/** Whether Docker answers: { version, api, os, arch } or { error }. */
	async check() {
		try {
			const v = await this.json("GET", "/version", null, { timeout: 3000 });
			return { version: v.Version, api: v.ApiVersion, os: v.Os, arch: v.Arch, endpoint: this.ep.text };
		} catch (e) {
			return { error: e.code === "ENOENT" || e.code === "ECONNREFUSED" ? `Docker isn't running (nothing at ${this.ep.text})` : e.code === "EACCES" ? `no permission to use ${this.ep.text} (add yourself to the docker group)` : e.message, endpoint: this.ep.text };
		}
	}

	/** http.request options (through opts() where this Docker has it: the helper's VM wants its token on every request). */
	streamOpts(method, path, headers = {}) {
		return this.opts ? this.opts(method, path, headers) : { ...this.ep, method, path, headers };
	}

	/** A request whose body is a stream (`body.pipe`); resolves { status, body: Buffer } like req(). */
	send(method, path, body, headers = {}) {
		return new Promise((resolve, reject) => {
			const r = request(this.streamOpts(method, path, headers), (res) => {
				const parts = [];
				res.on("data", (d) => parts.push(d));
				res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
				res.on("error", reject);
			});
			r.on("error", reject);
			body.on("error", (e) => r.destroy(e));
			body.pipe(r);
		});
	}

	/** A request whose answer is a stream: resolves the response (status, headers, readable). */
	open(method, path) {
		return new Promise((resolve, reject) => {
			const r = request(this.streamOpts(method, path), resolve);
			r.on("error", reject);
			r.end();
		});
	}

	/** Remove what an earlier helper run left behind (it can't be in use: that helper is gone). */
	async cleanup() {
		const f = encodeURIComponent(JSON.stringify({ label: [LABEL] }));
		const cs = await this.json("GET", `/containers/json?all=1&filters=${f}`).catch(() => []);
		await Promise.all(cs.map((c) => this.req("DELETE", `/containers/${c.Id}?force=1&v=1`).catch(() => {})));
		const ns = await this.json("GET", `/networks?filters=${f}`).catch(() => []);
		await Promise.all(ns.map((n) => this.req("DELETE", `/networks/${n.Id}`).catch(() => {})));
		return cs.length + ns.length;
	}
}

/** Docker's multiplexed stdout/stderr stream (a non-TTY attach or exec) split back up: fn(stream 1|2, bytes). */
function demux(sock, fn) {
	let buf = Buffer.alloc(0);
	sock.on("data", (d) => {
		buf = buf.length ? Buffer.concat([buf, d]) : d;
		while (buf.length >= 8) {
			const n = buf.readUInt32BE(4);
			if (buf.length < 8 + n) break;
			fn(buf[0], buf.subarray(8, 8 + n));
			buf = buf.subarray(8 + n);
		}
	});
}

/** A tar of files: [{ path, data: Buffer, mode, uid, gid }] (ustar, long names as GNU 'L' entries). */
export function tarOf(files) {
	// Also { path, link } (a symlink, long targets as GNU 'K' entries) and { path, dir: true }.
	const blocks = [];
	const header = (name, size, mode, uid, gid, type, link = "") => {
		const h = Buffer.alloc(512);
		h.write(name.slice(0, 100), 0);
		h.write(link.slice(0, 100), 157);
		const oct = (v, len) => v.toString(8).padStart(len - 1, "0") + "\0";
		h.write(oct(mode, 8), 100);
		h.write(oct(uid, 8), 108);
		h.write(oct(gid, 8), 116);
		h.write(oct(size, 12), 124);
		h.write(oct(Math.floor(Date.now() / 1000), 12), 136);
		h.write("        ", 148);
		h.write(type, 156);
		h.write("ustar\0", 257);
		h.write("00", 263);
		let sum = 0;
		for (const b of h) sum += b;
		h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
		return h;
	};
	const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
	for (const f of files) {
		const name = f.path.replace(/^\/+/, "");
		if (Buffer.byteLength(name) > 99) {
			const long = Buffer.from(name + "\0");
			blocks.push(header("././@LongLink", long.length, 0o644, 0, 0, "L"), long, pad(long.length));
		}
		if (f.dir) {
			blocks.push(header(name, 0, f.mode ?? 0o755, f.uid ?? 0, f.gid ?? 0, "5"));
			continue;
		}
		if (f.link != null) {
			if (Buffer.byteLength(f.link) > 99) {
				const long = Buffer.from(f.link + "\0");
				blocks.push(header("././@LongLink", long.length, 0o644, 0, 0, "K"), long, pad(long.length));
			}
			blocks.push(header(name, 0, f.mode ?? 0o777, f.uid ?? 0, f.gid ?? 0, "2", f.link));
			continue;
		}
		blocks.push(header(name, f.data.length, f.mode, f.uid, f.gid, "0"), f.data, pad(f.data.length));
	}
	blocks.push(Buffer.alloc(1024));
	return Buffer.concat(blocks);
}

/** One file's bytes out of a tar (GET archive answers with one). */
function untarOne(buf) {
	if (!buf || buf.length < 512) return null;
	const size = parseInt(buf.toString("latin1", 124, 136).replace(/\0.*$/, "").trim() || "0", 8);
	return buf.subarray(512, 512 + size);
}

/** Pull progress, per layer, as the page's sidebar shows it ({ done, total, bytes, totalBytes }). */
class PullProgress {
	constructor() {
		this.layers = new Map();
	}
	add(m) {
		if (!m.id || !m.status || /^(Pulling from|Digest|Status)/.test(m.status) || m.id.includes(":")) return;
		const l = this.layers.get(m.id) ?? { cur: 0, total: 0, done: false };
		this.layers.set(m.id, l);
		if (/complete|Already exists/i.test(m.status)) l.done = true;
		if (m.status === "Downloading" && m.progressDetail?.total) {
			l.total = m.progressDetail.total;
			l.cur = m.progressDetail.current ?? 0;
		}
		if (m.status === "Download complete" && l.total) l.cur = l.total;
	}
	get value() {
		let bytes = 0, totalBytes = 0, done = 0;
		for (const l of this.layers.values()) {
			bytes += l.cur;
			totalBytes += l.total;
			if (l.done) done++;
		}
		return { done, total: this.layers.size, bytes, totalBytes };
	}
}

/** An image's facts for the page (like the in-page ImageStore's pull result). */
function imageInfo(ref, v) {
	return {
		ref,
		id: v.Id,
		digest: v.RepoDigests?.[0]?.split("@")[1] ?? v.Id,
		platform: { os: v.Os, architecture: v.Architecture, ...(v.Variant ? { variant: v.Variant } : {}) },
		config: v.Config ?? {},
		size: v.Size ?? 0,
		layers: v.RootFS?.Layers ?? [],
	};
}

const safe = (s) => String(s).replace(/[^a-zA-Z0-9_.-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "x");

/** An IPv4 CIDR as [first, last] address numbers, or null (IPv6, garbage). */
function cidrRange(text) {
	const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(String(text ?? "").trim());
	if (!m) return null;
	const ip = ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0, bits = +m[5];
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	const net = (ip & mask) >>> 0;
	return [net, (net | ~mask) >>> 0];
}

/** Whether two IPv4 CIDRs share any address. */
export function cidrsOverlap(a, b) {
	const x = cidrRange(a), y = cidrRange(b);
	return !!x && !!y && x[0] <= y[1] && y[0] <= x[1];
}

/**
 * What all of one Docker's sessions share (one per Docker, so the helper's
 * VM has its own): the sessions still open, by tag, and the removals still
 * under way. A new network waits for those, or a restart's new networks
 * would meet the old ones still there ("Pool overlaps with other one").
 */
function shared(docker) {
	return (docker.webrange ??= { live: new Map(), settling: new Set() });
}

/** One agent container's stdio (attached before it starts). */
class Agent {
	constructor(sock, onMsg, onLog) {
		this.sock = sock;
		this.buf = Buffer.alloc(0);
		this.closed = false;
		this.ready = new Promise((resolve, reject) => {
			this.readyFns = { resolve, reject };
		});
		this.ready.catch(() => {});
		demux(sock, (stream, d) => {
			if (stream !== 1) return onLog(d.toString().trimEnd());
			this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
			while (this.buf.length >= 9) {
				const n = this.buf.readUInt32BE(5);
				if (this.buf.length < 9 + n) break;
				const t = this.buf[0], id = this.buf.readUInt32BE(1), p = this.buf.subarray(9, 9 + n);
				this.buf = this.buf.subarray(9 + n);
				if (t === LOG && p.toString() === "ready") this.readyFns.resolve();
				else if (t === LOG) onLog(p.toString());
				else onMsg(t, id, p);
			}
		});
		const gone = () => {
			this.closed = true;
			this.readyFns.reject(new Error("the agent container stopped"));
			this.onClose?.();
		};
		sock.on("close", gone);
		sock.on("error", gone);
	}
	send(t, id, payload = Buffer.alloc(0)) {
		if (this.closed) return;
		const h = Buffer.alloc(9);
		h[0] = t;
		h.writeUInt32BE(id >>> 0, 1);
		h.writeUInt32BE(payload.length, 5);
		this.sock.write(h);
		if (payload.length) this.sock.write(payload);
	}
}

/**
 * One page's Docker work: its range's networks, pump and boxes. `session`
 * is the helper's WebSocket session (sendJson, sendData, conns, log).
 */
export class DockerSession {
	constructor(docker, session) {
		this.docker = docker;
		this.session = session;
		this.tag = randomBytes(3).toString("hex");
		/** range key -> { nets: [{ name, id, fid }], pump, boxes: Map(name -> { id, side }) } */
		this.ranges = new Map();
		this.labels = { [LABEL]: "1", "dev.webrange.session": this.tag };
		shared(docker).live.set(this.tag, this);
	}

	/** Remember a removal under way (any session's new networks and boxes wait for it). */
	track(p) {
		const { settling } = shared(this.docker);
		const t = p.catch(() => {}).finally(() => settling.delete(t));
		settling.add(t);
		return p;
	}

	/** Wait for every removal under way on this Docker. */
	async settled() {
		const { settling } = shared(this.docker);
		while (settling.size) await Promise.all([...settling]);
	}

	reply(id, v) {
		this.session.sendJson({ t: "d.res", id, ...v });
	}

	/** A message from the page whose t starts with "d.". */
	async message(m) {
		const id = m.id >>> 0;
		try {
			switch (m.t) {
				case "d.pull": return this.reply(id, { ok: true, image: await this.pull(id, String(m.ref), m.platform) });
				case "d.build": return this.reply(id, { ok: true, image: await this.build(id, m) });
				case "d.up": return this.reply(id, { ok: true, failed: await this.up(m) });
				case "d.run": return this.reply(id, { ok: true, ...(await this.run(m)) });
				case "d.exec": return await this.exec(id, m);
				case "d.resize": return void this.docker.req("POST", `/exec/${this.execs?.get(id)}/resize?h=${m.rows >>> 0}&w=${m.cols >>> 0}`).catch(() => {});
				case "d.tcp": return this.tcp(id, m);
				case "d.logs": return this.reply(id, { ok: true, text: await this.logs(m) });
				case "d.rm": await this.rmBox(m.range, m.box); return this.reply(id, { ok: true });
				case "d.down": await this.down(m.range); return this.reply(id, { ok: true });
				case "d.nix-missing": return this.reply(id, { ok: true, missing: await this.nixMissing(m.paths ?? []) });
				case "d.nix-put": return await this.nixPut(id);
				case "d.nix-add": await this.nixAdd(this.box(m.range, m.box), m.nix ?? {}); return this.reply(id, { ok: true });
			}
		} catch (e) {
			this.reply(id, { error: e.message });
		}
	}

	range(key) {
		const r = this.ranges.get(String(key));
		if (!r) throw new Error("that range isn't up on this computer");
		return r;
	}

	box(key, name) {
		const b = this.range(key).boxes.get(String(name));
		if (!b) throw new Error(`${name} isn't running on this computer`);
		return b;
	}

	/** docker pull, with progress to the page; an image already here is used when the registry can't be reached. */
	async pull(id, ref, plat) {
		const pr = new PullProgress();
		let last = 0, err = null;
		// No tag: Docker's API would pull every tag of the repository (docker pull's CLI adds :latest itself).
		if (!/@sha256:/.test(ref) && !/:[^/]+$/.test(ref)) ref = `${ref}:latest`;
		const q = new URLSearchParams({ fromImage: ref });
		if (plat) q.set("platform", plat.includes("/") ? plat : `linux/${plat}`);
		this.session.log(`docker pull ${ref}`);
		try {
			await this.docker.lines("POST", `/images/create?${q}`, null, (m) => {
				if (m.error) err = m.error;
				pr.add(m);
				if (Date.now() - last > 250) {
					last = Date.now();
					this.session.sendJson({ t: "d.progress", id, ...pr.value });
				}
			});
		} catch (e) {
			err = e.message;
		}
		const v = await this.docker.json("GET", `/images/${encodeURIComponent(ref)}/json`).catch(() => null);
		if (!v) throw new Error(err ?? `no image ${ref}`);
		if (err) this.session.log(`pulling ${ref} failed (${err}); using the copy already on this computer`);
		return imageInfo(ref, v);
	}

	/** docker build of a context tar (base64) the page sent; progress lines to the page. */
	async build(id, m) {
		const tar = Buffer.from(String(m.tar ?? ""), "base64");
		const tag = `webrange-build:${safe(m.key ?? this.tag)}`.toLowerCase();
		const out = (line) => this.session.sendJson({ t: "d.progress", id, line });
		this.session.log(`docker build ${tag}`);
		const args = ["build", "-t", tag, "-f", m.dockerfile ?? "Dockerfile", "--progress=plain"];
		if (m.target) args.push("--target", String(m.target));
		for (const [k, v] of Object.entries(m.args ?? {})) args.push("--build-arg", `${k}=${v}`);
		if (m.platform) args.push("--platform", m.platform.includes("/") ? m.platform : `linux/${m.platform}`);
		args.push("-");
		if (this.docker.ep.vm) {
			// The helper's VM builds with its own docker CLI and BuildKit (engine/proxy).
			const q = new URLSearchParams({ t: tag, dockerfile: m.dockerfile ?? "Dockerfile" });
			if (m.target) q.set("target", String(m.target));
			if (m.platform) q.set("platform", m.platform.includes("/") ? m.platform : `linux/${m.platform}`);
			for (const [k, v] of Object.entries(m.args ?? {})) q.append("buildarg", `${k}=${v}`);
			const tail = [];
			let code = null;
			const status = await this.docker.textLines("POST", `/webrange/build?${q}`, tar, (line) => {
				const x = /^webrange-build-exit (\d+)$/.exec(line);
				if (x) return void (code = Number(x[1]));
				if (!line.trim()) return;
				tail.push(line);
				if (tail.length > 30) tail.shift();
				out(line);
			}, { "content-type": "application/x-tar" });
			if (status !== 200) throw new Error(tail.at(-1) ?? `the VM's builder answered ${status}`);
			if (code !== 0) throw new Error(tail.filter((l) => /error|failed/i.test(l)).at(-1) ?? tail.at(-1) ?? `docker build exited ${code}`);
			const v = await this.docker.json("GET", `/images/${encodeURIComponent(tag)}/json`);
			return imageInfo(tag, v);
		}
		const viaCli = await new Promise((resolve, reject) => {
			let p;
			try {
				p = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, DOCKER_HOST: process.env.DOCKER_HOST ?? this.docker.ep.text } });
			} catch {
				return resolve(false);
			}
			const tail = [];
			const onData = (d) => {
				for (const line of d.toString().split(/\r?\n/)) {
					if (!line.trim()) continue;
					tail.push(line);
					if (tail.length > 30) tail.shift();
					out(line);
				}
			};
			p.stdout.on("data", onData);
			p.stderr.on("data", onData);
			p.on("error", (e) => (e.code === "ENOENT" ? resolve(false) : reject(e)));
			p.on("close", (code) => (code === 0 ? resolve(true) : reject(new Error(tail.filter((l) => /error|failed/i.test(l)).at(-1) ?? tail.at(-1) ?? `docker build exited ${code}`))));
			p.stdin.on("error", () => {});
			p.stdin.end(tar);
		});
		if (!viaCli) {
			// No docker CLI: the Engine API's own builder (no BuildKit: Dockerfile heredocs won't work).
			const q = new URLSearchParams({ t: tag, dockerfile: m.dockerfile ?? "Dockerfile", rm: "1", forcerm: "1" });
			if (m.target) q.set("target", m.target);
			if (m.args) q.set("buildargs", JSON.stringify(m.args));
			if (m.platform) q.set("platform", m.platform.includes("/") ? m.platform : `linux/${m.platform}`);
			let err = null;
			await this.docker.lines("POST", `/build?${q}`, tar, (l) => {
				if (l.error) err = l.error;
				if (l.stream) for (const line of l.stream.split("\n")) if (line.trim()) out(line);
			}, { "content-type": "application/x-tar" });
			if (err) throw new Error(err);
		}
		const v = await this.docker.json("GET", `/images/${encodeURIComponent(tag)}/json`);
		return imageInfo(tag, v);
	}

	/** The agent image, pulled once. */
	async agentImage() {
		const have = await this.docker.json("GET", `/images/${encodeURIComponent(AGENT_IMAGE)}/json`).catch(() => null);
		if (!have) await this.pull(0, AGENT_IMAGE);
		return AGENT_IMAGE;
	}

	/** Start an agent container (attached first, so nothing it says is lost) and wait until it is ready. */
	async startAgent(name, create, onMsg) {
		const c = await this.docker.json("POST", `/containers/create?name=${encodeURIComponent(name)}`, {
			Image: await this.agentImage(),
			OpenStdin: true, StdinOnce: false, AttachStdin: true, AttachStdout: true, AttachStderr: true,
			Labels: this.labels,
			...create,
			HostConfig: { CapAdd: ["NET_ADMIN", "NET_RAW"], ...create.HostConfig },
		});
		const sock = await this.docker.hijack(`/containers/${c.Id}/attach?stream=1&stdin=1&stdout=1&stderr=1`);
		const agent = new Agent(sock, onMsg, (line) => this.session.log(`[${name}] ${line}`));
		agent.cid = c.Id;
		await this.docker.json("POST", `/containers/${c.Id}/start`);
		await Promise.race([agent.ready, new Promise((_, rej) => setTimeout(() => rej(new Error(`${name} didn't start`)), 30000))]);
		return agent;
	}

	/**
	 * A range's networks (those with local boxes) as internal Docker
	 * networks, and the pump that joins them to the page's switches. Each
	 * net: { name, subnet, gateway, ip, mac, fid } (fid: the page's id for
	 * its frames).
	 */
	async up(m) {
		const key = String(m.range);
		let r = this.ranges.get(key);
		const fresh = !r;
		if (!r) this.ranges.set(key, (r = { nets: [], pump: null, boxes: new Map() }));
		// A restart's removals (this page's, or a page that just went away) finish before anything new is made.
		await this.settled();
		try {
			const failed = await this.syncNets(r, m.nets ?? []);
			// Every network failed: the whole call did. Else the boxes on a failed one fail (the page reads `failed`).
			if (Object.keys(failed).length && !r.nets.length) throw new Error(Object.values(failed)[0]);
			return failed;
		} catch (e) {
			if (fresh) await this.down(key);
			throw e;
		}
	}

	/**
	 * Make the range's Docker networks match `want` (the page's list; the
	 * page calls again when a box on a new network comes along, or a
	 * network changes): networks that went or changed are removed (with
	 * the boxes still on them), new ones made, and the pump started again
	 * on the whole set. Unchanged networks, and the boxes on them, stay.
	 */
	async syncNets(r, want) {
		const same = (a, b) => a.subnet === b.subnet && a.gateway === b.gateway && a.ip === b.ip && a.mac === b.mac;
		const keep = r.nets.filter((n) => want.some((w) => w.name === n.name && same(w, n)));
		const stale = r.nets.filter((n) => !keep.includes(n));
		const add = want.filter((w) => !keep.some((n) => n.name === w.name));
		// The page's frame ids may be new (the same network, another restart's page): take its.
		for (const n of keep) {
			const w = want.find((x) => x.name === n.name);
			if (w.fid !== n.fid) this.session.conns.delete(n.fid >>> 0);
			n.fid = w.fid;
		}
		if (!stale.length && !add.length && (r.pump || !want.length)) {
			r.nets.forEach((n, idx) => this.session.conns.set(n.fid >>> 0, { kind: "x", write: (d) => r.pump.send(FRAME, idx, d), close() {} }));
			return {};
		}
		if (r.pump) {
			r.pump.sock.destroy();
			const cid = r.pump.cid;
			r.pump = null;
			await this.docker.req("DELETE", `/containers/${cid}?force=1`).catch(() => {});
		}
		for (const n of stale) {
			this.session.conns.delete(n.fid >>> 0);
			// Boxes still on a network that goes (the page restarts them anyway).
			for (const [name, b] of r.boxes) if (b.nets?.includes(n.name)) await this.rmBox(null, name, r);
			await this.dropNet(n);
		}
		r.nets = keep;
		// A network that can't be made fails the boxes on it, not the rest: the pump still comes back for them.
		const failed = {};
		for (const n of add) {
			try {
				const made = await this.makeNet(n);
				r.nets.push({ ...n, docker: made.name, id: made.id });
			} catch (e) {
				failed[n.name] = e.message;
			}
		}
		// The page's order (the pump's interfaces are in it).
		r.nets.sort((a, b) => want.findIndex((w) => w.name === a.name) - want.findIndex((w) => w.name === b.name));
		if (r.nets.length) await this.startPump(r);
		return failed;
	}

	/** The pump: one container on every network of the range, frames between them and the page's switches. */
	async startPump(r) {
		const [first, ...rest] = r.nets;
		const ep = (n) => ({ IPAMConfig: { IPv4Address: n.ip }, MacAddress: n.mac });
		const nets = r.nets;
		r.pump = await this.startAgent(`webrange-${this.tag}-pump-${randomBytes(2).toString("hex")}`, {
			Cmd: ["python3", "-u", "-c", AGENT, "pump", ...nets.map((n) => n.mac)],
			HostConfig: { NetworkMode: first.docker },
			NetworkingConfig: { EndpointsConfig: Object.fromEntries([[first.docker, ep(first)], ...rest.map((n) => [n.docker, ep(n)])]) },
		}, (t, idx, p) => {
			if (t === FRAME && nets[idx]) this.session.sendData(nets[idx].fid, p);
		});
		const pump = r.pump;
		nets.forEach((n, idx) => this.session.conns.set(n.fid >>> 0, { kind: "x", write: (d) => pump.send(FRAME, idx, d), close() {} }));
		this.session.log(`range networks up in Docker: ${nets.map((n) => `${n.name} ${n.subnet}`).join(", ")}`);
	}

	/**
	 * One range network as a Docker bridge network, after clearing the way:
	 * a network webrange left behind with an overlapping subnet (a page or
	 * helper that went away without cleaning up) is removed with its
	 * containers. One another open page uses, or one webrange didn't make,
	 * is left alone, and the error says which it is.
	 */
	async makeNet(n) {
		const name = `webrange-${this.tag}-${safe(n.name)}`;
		await this.clearOverlaps(n);
		// No address on this computer's side of the bridge: the range's subnet can't shadow your LAN, and
		// with nothing to route through, the network has no way out (like a range network in the browser).
		// Not an `internal` network, and no "direct routing" protection (Docker 28+): with bridge netfilter
		// on, both drop bridged frames for other subnets, which routed traffic (a router box, host LAN
		// through the page's switch) is. Older Dockers don't know gateway_mode_ipv4: retry without it.
		const options = { "com.docker.network.bridge.inhibit_ipv4": "true", "com.docker.network.bridge.enable_ip_masquerade": "false" };
		const create = (opts) => this.docker.json("POST", "/networks/create", {
			Name: name, Driver: "bridge", CheckDuplicate: true, Labels: this.labels,
			IPAM: { Config: [{ Subnet: n.subnet, Gateway: n.gateway }] },
			Options: opts,
		});
		const v = await create({ ...options, "com.docker.network.bridge.gateway_mode_ipv4": "nat-unprotected" })
			.catch((e) => (/gateway_mode|invalid option|unknown/i.test(e.message) && !/overlap/i.test(e.message) ? create(options) : Promise.reject(e)))
			.catch((e) => {
				throw new Error(`making network ${n.name} (${n.subnet}) in Docker: ${e.message}`);
			});
		return { name, id: v.Id };
	}

	/** Docker networks whose subnets overlap `n.subnet`: [{ Id, Name, Labels, subnet }]. */
	async overlapping(n) {
		const all = await this.docker.json("GET", "/networks").catch(() => []);
		const out = [];
		for (const x of all) {
			const c = (x.IPAM?.Config ?? []).find((c) => cidrsOverlap(c.Subnet, n.subnet));
			if (c) out.push({ ...x, subnet: c.Subnet });
		}
		return out;
	}

	/** See makeNet. */
	async clearOverlaps(n) {
		const live = shared(this.docker).live;
		for (let tries = 0; ; tries++) {
			const found = await this.overlapping(n);
			if (!found.length) return;
			const foreign = found.find((x) => !x.Labels?.[LABEL]);
			if (foreign) throw new Error(`making network ${n.name} (${n.subnet}) in Docker: Docker network "${foreign.Name}" (${foreign.subnet}) wasn't made by webrange and has addresses in it. Change the range's subnet, or remove that network (docker network rm ${foreign.Name}).`);
			const mine = new Set([...this.ranges.values()].flatMap((r) => r.nets.map((x) => x.id)));
			const clash = found.find((x) => mine.has(x.Id));
			if (clash) throw new Error(`making network ${n.name} (${n.subnet}) in Docker: its addresses overlap the range's network ${clash.Name} (${clash.subnet})`);
			const busy = found.filter((x) => {
				const tag = x.Labels["dev.webrange.session"];
				return tag !== this.tag && live.has(tag);
			});
			const left = found.filter((x) => !busy.includes(x));
			for (const x of left) await this.removeLeftover(x);
			if (busy.length) {
				// A page that just went away (a reload) may still be cleaning up: give it a moment.
				if (tries < 20) {
					await this.settled();
					await new Promise((res) => setTimeout(res, 250));
					continue;
				}
				throw new Error(`making network ${n.name} (${n.subnet}) in Docker: another webrange page open on this computer (another tab?) runs a range with addresses in ${busy[0].subnet}. Close it, or change this range's subnet.`);
			}
			if (!left.length) return;
		}
	}

	/** A webrange network nothing uses any more: its webrange containers, then itself. */
	async removeLeftover(x) {
		const tag = x.Labels?.["dev.webrange.session"];
		const own = tag === this.tag;
		const f = encodeURIComponent(JSON.stringify(own ? { label: [LABEL], network: [x.Id] } : { label: [`dev.webrange.session=${tag}`] }));
		const cs = await this.docker.json("GET", `/containers/json?all=1&filters=${f}`).catch(() => []);
		await Promise.all(cs.map((c) => this.docker.req("DELETE", `/containers/${c.Id}?force=1&v=1`).catch(() => {})));
		if (!own && tag) {
			// The rest of what that session left (its other networks).
			const nf = encodeURIComponent(JSON.stringify({ label: [`dev.webrange.session=${tag}`] }));
			const ns = await this.docker.json("GET", `/networks?filters=${nf}`).catch(() => []);
			await Promise.all(ns.filter((o) => o.Id !== x.Id).map((o) => this.docker.req("DELETE", `/networks/${o.Id}`).catch(() => {})));
		}
		const r = await this.docker.req("DELETE", `/networks/${x.Id}`).catch((e) => ({ status: 500, body: Buffer.from(e.message) }));
		if (r.status >= 400 && r.status !== 404) {
			const msg = r.body.toString().trim();
			throw new Error(`a network an earlier webrange run left behind (${x.Name}, ${x.subnet}) can't be removed: ${(() => { try { return JSON.parse(msg).message; } catch { return msg; } })()}`);
		}
		this.session.log(`removed ${x.Name} (${x.subnet}), left behind by ${own ? "an earlier range of this page" : "a page that went away"}`);
	}

	/**
	 * Run one box: create its container on its networks (addresses, MACs,
	 * hostname, hosts), put its files in, start it, then its sidecar.
	 * box: { name, image, cmd?, env[], user?, hosts[], files[{ path, base64, mode, owner }], nics[{ net, ip, mac }], names{mac: ethN}, routes[[ip args]], gui?, privileged? }
	 * (gui: the page's files put wland's relay in GUI_DIR, and the sidecar takes its link;
	 * privileged: like docker run --privileged, for a CTF jail image, whose nsjail makes namespaces and cgroups)
	 */
	async run(m) {
		const r = this.range(m.range);
		const b = m.box;
		const name = `webrange-${this.tag}-${safe(b.name)}`;
		const netOf = (n) => r.nets.find((x) => x.name === n)?.docker;
		const nics = (b.nics ?? []).filter((n) => netOf(n.net));
		const prev = r.boxes.get(b.name);
		if (prev) await this.rmBox(m.range, b.name);
		// The same box restarted: its old container (same name) must be gone first.
		await this.settled();
		const ep = (n) => [netOf(n.net), { IPAMConfig: { IPv4Address: n.ip }, MacAddress: n.mac, Aliases: [b.name] }];
		// Nix packages: the store volume at /nix/store, unless the image has a store of its own (a Nix-based
		// image), which then gets the paths copied in. Paths are in the volume already (the page sent them).
		const nixMode = b.nix?.paths?.length ? ((await this.imageHasPath(b.image, "/nix/store")) ? "copy" : "mount") : null;
		const c = await this.docker.json("POST", `/containers/create?name=${encodeURIComponent(name)}`, {
			Image: b.image,
			Hostname: String(b.name).slice(0, 63),
			Env: b.env ?? [],
			...(b.cmd ? { Cmd: b.cmd } : {}),
			// Like `docker run -di`: stdin stays open, so an image whose command is a shell keeps running.
			OpenStdin: true, StdinOnce: false, Tty: false,
			Labels: { ...this.labels, "dev.webrange.box": String(b.name) },
			HostConfig: {
				NetworkMode: nics.length ? netOf(nics[0].net) : "none",
				ExtraHosts: b.hosts ?? [],
				...(b.memoryMiB ? { Memory: b.memoryMiB * 1048576 } : {}),
				...(b.privileged ? { Privileged: true } : {}),
				Mounts: [
					...(nixMode === "mount" ? [{ Type: "volume", Source: NIX_VOLUME, Target: "/nix/store", ReadOnly: true, VolumeOptions: { NoCopy: true } }] : []),
					// GUI apps: an anonymous volume (removed with the box) for the relay and the sidecar's socket.
					...(b.gui ? [{ Type: "volume", Target: GUI_DIR }] : []),
				],
				// A box on several networks forwards between them, like in the browser (range.js isRouter).
				...(b.router ? { Sysctls: { "net.ipv4.ip_forward": "1" } } : {}),
			},
			NetworkingConfig: { EndpointsConfig: Object.fromEntries(nics.map(ep)) },
		});
		const box = { id: c.Id, name, side: null, nixMode, gui: new Map(), nets: nics.map((n) => n.net) };
		r.boxes.set(b.name, box);
		// Before the image's command starts, like in the browser: packages, then files (a file wins over a package's link).
		if (b.nix) await this.nixAdd(box, b.nix);
		if (b.files?.length) await this.putFiles(c.Id, b.files);
		await this.docker.json("POST", `/containers/${c.Id}/start`);
		this.session.log(`started ${b.name} (${b.image}) as ${name}`);
		// The image's command ended: tell the page (the box stops, as it would with docker run).
		this.docker.json("POST", `/containers/${c.Id}/wait`).then((w) => {
			if (r.boxes.get(b.name) === box && !box.removed) this.session.sendJson({ t: "d.exit", range: m.range, box: b.name, code: w?.StatusCode ?? null });
		}).catch(() => {});
		try {
			box.side = await this.startAgent(`${name}-side`, {
				Cmd: ["python3", "-u", "-c", AGENT, "side", JSON.stringify({ names: b.names ?? {}, routes: b.routes ?? [], ...(b.gui ? { gui: GUI_SOCKET } : {}) })],
				// With GUI apps, the box's volumes too: the relay's socket is in one.
				HostConfig: { NetworkMode: `container:${c.Id}`, ...(b.gui ? { VolumesFrom: [c.Id] } : {}) },
			}, (t, id, p) => this.fromSide(t, id, p, box, m.range, b.name));
		} catch (e) {
			const st = await this.docker.json("GET", `/containers/${c.Id}/json`).catch(() => null);
			if (st && !st.State?.Running) throw new Error(`its command exited (code ${st.State?.ExitCode}) at once: ${(await this.logs({ range: m.range, box: b.name, tail: 5 }).catch(() => "")).trim().split("\n").at(-1) ?? ""}`);
			throw new Error(`its network helper: ${e.message}`);
		}
		const st = await this.docker.json("GET", `/containers/${c.Id}/json`).catch(() => null);
		return { container: c.Id, name, pid: st?.State?.Pid ?? 0 };
	}

	/** Files into a created container (Docker's archive API), owners looked up in the image's passwd and group. */
	async putFiles(cid, files) {
		const table = async (path) => {
			const r = await this.docker.req("GET", `/containers/${cid}/archive?path=${encodeURIComponent(path)}`).catch(() => null);
			const text = r?.status === 200 ? untarOne(r.body)?.toString() ?? "" : "";
			return new Map(text.split("\n").filter(Boolean).map((l) => l.split(":")).map((f) => [f[0], f]));
		};
		let users, groups;
		const entries = [];
		for (const f of files) {
			let uid = 0, gid = 0;
			if (f.owner) {
				const [u, g] = String(f.owner).split(":");
				if (/^\d+$/.test(u)) uid = Number(u);
				else {
					users ??= await table("/etc/passwd");
					const e = users.get(u);
					if (!e) throw new Error(`${f.path}: no user ${u} in the image`);
					uid = Number(e[2]);
					gid = Number(e[3]);
				}
				if (g != null && g !== "") {
					if (/^\d+$/.test(g)) gid = Number(g);
					else {
						groups ??= await table("/etc/group");
						const e = groups.get(g);
						if (!e) throw new Error(`${f.path}: no group ${g} in the image`);
						gid = Number(e[2]);
					}
				} else if (/^\d+$/.test(u)) gid = uid;
			}
			entries.push({ path: f.path, data: Buffer.from(f.base64 ?? "", "base64"), mode: parseInt(String(f.mode ?? "644"), 8), uid, gid });
		}
		const r = await this.docker.req("PUT", `/containers/${cid}/archive?path=/`, { body: tarOf(entries), headers: { "content-type": "application/x-tar" } });
		if (r.status >= 400) throw new Error(`writing files: ${r.body.toString().trim()}`);
	}

	/** Whether `image` has `path` (a container made and removed to look; nothing runs). */
	async imageHasPath(image, path) {
		const c = await this.docker.json("POST", "/containers/create", { Image: image, Cmd: ["/webrange-probe"], Entrypoint: [], Labels: this.labels, HostConfig: { NetworkMode: "none" } });
		try {
			return (await this.docker.req("HEAD", `/containers/${c.Id}/archive?path=${encodeURIComponent(path)}`)).status === 200;
		} finally {
			await this.docker.req("DELETE", `/containers/${c.Id}?force=1&v=1`).catch(() => {});
		}
	}

	/** A container (made once, never started) with the Nix volume at /nix/store, for reading and writing it through Docker's archive API. */
	nixHolder() {
		return (this.nixHolderP ??= (async () => {
			const c = await this.docker.json("POST", `/containers/create?name=webrange-${this.tag}-nix`, {
				Image: await this.agentImage(), Cmd: ["true"], Labels: this.labels,
				HostConfig: { NetworkMode: "none", Mounts: [{ Type: "volume", Source: NIX_VOLUME, Target: "/nix/store" }] },
			});
			return c.Id;
		})().catch((e) => {
			this.nixHolderP = null;
			throw new Error(`the Nix store volume: ${e.message}`);
		}));
	}

	/** Which of these store paths (basenames) the volume doesn't have whole. */
	async nixMissing(paths) {
		const cid = await this.nixHolder();
		const out = [];
		const queue = paths.map(String).filter((p) => /^[a-z0-9]{32}-[^/]+$/.test(p));
		await Promise.all(Array.from({ length: 8 }, async () => {
			for (let p; (p = queue.shift());) {
				const r = await this.docker.req("HEAD", `/containers/${cid}/archive?path=${encodeURIComponent(`/nix/store/${NIX_OK}/${p}`)}`);
				if (r.status !== 200) out.push(p);
			}
		}));
		return out;
	}

	/**
	 * Store paths from the page into the volume: a tar the page streams on
	 * `id` (data, then end) of "<basename>/..." entries, each path followed
	 * by its .webrange-ok marker, extracted at /nix/store as it arrives.
	 */
	async nixPut(id) {
		const body = new PassThrough();
		this.session.conns.set(id, { kind: "x", write: (d) => body.write(Buffer.from(d)), end: () => body.end(), close: () => body.destroy(new Error("the page stopped sending")) });
		try {
			const cid = await this.nixHolder();
			const r = await this.docker.send("PUT", `/containers/${cid}/archive?path=/nix/store`, body, { "content-type": "application/x-tar" });
			if (r.status >= 400) throw new Error(`writing Nix packages: ${r.body.toString().trim()}`);
			this.reply(id, { ok: true });
		} catch (e) {
			body.resume();
			this.reply(id, { error: e.message });
		} finally {
			this.session.conns.delete(id);
		}
	}

	/**
	 * A box's Nix packages: { paths: [basenames of their closures], links:
	 * [{ path, target }] (their programs onto PATH) }. Paths are copied from
	 * the volume into a box that doesn't mount it; links go in either way.
	 * Works on a created container as well as a running one.
	 */
	async nixAdd(box, nix) {
		if (box.nixMode !== "mount" && nix.paths?.length) {
			const holder = await this.nixHolder();
			const has = (p) => this.docker.req("HEAD", `/containers/${box.id}/archive?path=${encodeURIComponent(p)}`).then((r) => r.status === 200);
			if (!(await has("/nix/store"))) {
				const t = tarOf([{ path: "nix", dir: true, mode: 0o755 }, { path: "nix/store", dir: true, mode: 0o1775 }]);
				const r = await this.docker.req("PUT", `/containers/${box.id}/archive?path=/`, { body: t, headers: { "content-type": "application/x-tar" } });
				if (r.status >= 400) throw new Error(`making /nix/store: ${r.body.toString().trim()}`);
			}
			for (const p of nix.paths.map(String)) {
				if (!/^[a-z0-9]{32}-[^/]+$/.test(p) || (await has(`/nix/store/${p}`))) continue;
				const src = await this.docker.open("GET", `/containers/${holder}/archive?path=${encodeURIComponent(`/nix/store/${p}`)}`);
				if (src.statusCode !== 200) {
					src.resume();
					throw new Error(`${p} isn't in the Nix store volume`);
				}
				const r = await this.docker.send("PUT", `/containers/${box.id}/archive?path=/nix/store`, src, { "content-type": "application/x-tar" });
				if (r.status >= 400) throw new Error(`copying ${p}: ${r.body.toString().trim()}`);
			}
		}
		const links = (nix.links ?? []).filter((l) => l?.path && l?.target).map((l) => ({ path: String(l.path), link: String(l.target), mode: 0o777 }));
		if (links.length) {
			const r = await this.docker.req("PUT", `/containers/${box.id}/archive?path=/`, { body: tarOf(links), headers: { "content-type": "application/x-tar" } });
			if (r.status >= 400) throw new Error(`linking packages onto PATH: ${r.body.toString().trim()}`);
		}
	}

	/**
	 * A sidecar's messages, to the page: its TCP relay's (the ids are the
	 * page's), and the GUI link's connections, which the sidecar accepted
	 * (ids with the top bit set, the sidecar's: given ids of the helper's).
	 */
	fromSide(t, id, p, box, range, name) {
		const s = this.session;
		if (id & 0x80000000) return this.fromGui(t, id, p, box, range, name);
		if (t === OPENED) {
			const text = p.toString();
			if (!text) return s.sendJson({ t: "ok", id });
			if (text[0] === "|") return s.sendJson({ t: "ok", id, tls: text.slice(1) });
			const sp = text.indexOf(" ");
			s.conns.delete(id);
			return s.sendJson({ t: "err", id, code: sp > 0 ? text.slice(0, sp) : "EIO", message: sp > 0 ? text.slice(sp + 1) : text });
		}
		if (t === DATA) return s.sendData(id, p);
		if (t === SHUT) return s.sendJson({ t: "end", id });
		if (t === CLOSE) {
			if (s.conns.delete(id)) s.sendJson({ t: "close", id });
		}
	}

	/** The box's wland relay connected (ACCEPT), sent bytes, ended or closed: a stream to the page, under an id of the helper's. */
	fromGui(t, aid, p, box, range, name) {
		const s = this.session;
		if (t === ACCEPT) {
			const id = (0x80000000 | (s.nextId++ & 0x7fffffff)) >>> 0;
			box.gui.set(aid, id);
			s.conns.set(id, {
				kind: "x",
				write: (d) => box.side?.send(DATA, aid, d),
				end: () => box.side?.send(SHUT, aid),
				close: () => {
					box.gui.delete(aid);
					box.side?.send(CLOSE, aid);
				},
			});
			return s.sendJson({ t: "d.gui", range, box: name, id });
		}
		const id = box.gui.get(aid);
		if (id == null) return;
		if (t === DATA) return s.sendData(id, p);
		if (t === SHUT) return s.sendJson({ t: "end", id });
		if (t === CLOSE) {
			box.gui.delete(aid);
			if (s.conns.delete(id)) s.sendJson({ t: "close", id });
		}
	}

	/** A TCP connection from inside a box (its sidecar connects), like the helper's own tcp but in the range. */
	tcp(id, m) {
		let b;
		try {
			b = this.box(m.range, m.box);
		} catch (e) {
			return this.session.sendJson({ t: "err", id, code: "EHOSTUNREACH", message: e.message });
		}
		const side = b.side;
		if (!side || side.closed) return this.session.sendJson({ t: "err", id, code: "EHOSTUNREACH", message: `${m.box} is not running` });
		this.session.conns.set(id, {
			kind: "x",
			write: (d) => side.send(DATA, id, d),
			end: () => side.send(SHUT, id),
			close: () => side.send(CLOSE, id),
		});
		// With tls, the sidecar speaks TLS to the server (SNI `servername`) and the page gets the plaintext.
		side.send(OPEN, id, Buffer.from(`${String(m.host).replace(/\s/g, "")} ${m.port >>> 0}${m.tls ? ` tls ${m.servername ? String(m.servername).replace(/\s/g, "") : "-"}` : ""}`));
	}

	/**
	 * docker exec in a box. With tty: a stream (bytes both ways on `id`,
	 * d.resize, then d.exited with the code). Without: one answer with
	 * stdout, stderr and the exit code.
	 */
	async exec(id, m) {
		const b = this.box(m.range, m.box);
		const tty = !!m.tty;
		const stdin = m.stdin != null ? Buffer.from(String(m.stdin), "base64") : null;
		const e = await this.docker.json("POST", `/containers/${b.id}/exec`, {
			Cmd: m.argv, Tty: tty, AttachStdin: tty || !!stdin, AttachStdout: true, AttachStderr: true,
			...(m.user != null ? { User: String(m.user) } : {}),
			...(m.env ? { Env: m.env } : {}),
			...(m.workdir ? { WorkingDir: m.workdir } : {}),
			...(m.detach ? { AttachStdout: false, AttachStderr: false, AttachStdin: false } : {}),
		});
		if (m.detach) {
			await this.docker.json("POST", `/exec/${e.Id}/start`, { Detach: true, Tty: false });
			return this.reply(id, { ok: true });
		}
		const sock = await this.docker.hijack(`/exec/${e.Id}/start`, { Detach: false, Tty: tty, ...(tty && m.rows ? { ConsoleSize: [m.rows >>> 0, m.cols >>> 0] } : {}) });
		const code = async () => (await this.docker.json("GET", `/exec/${e.Id}/json`).catch(() => null))?.ExitCode ?? null;
		if (!tty) {
			const out = [], err = [];
			demux(sock, (s, d) => (s === 2 ? err : out).push(Buffer.from(d)));
			if (stdin) sock.end(stdin);
			await new Promise((r) => sock.on("close", r));
			return this.reply(id, { ok: true, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), exitCode: await code() });
		}
		(this.execs ??= new Map()).set(id, e.Id);
		const s = this.session;
		s.conns.set(id, { kind: "x", write: (d) => sock.write(d), end: () => sock.end(), close: () => sock.destroy() });
		sock.on("data", (d) => s.sendData(id, d));
		sock.on("close", async () => {
			this.execs.delete(id);
			s.conns.delete(id);
			s.sendJson({ t: "d.exited", id, code: await code() });
		});
		sock.on("error", () => {});
		const pid = (await this.docker.json("GET", `/exec/${e.Id}/json`).catch(() => null))?.Pid ?? 0;
		this.reply(id, { ok: true, pid });
	}

	/** The box container's output (the image's command), last `tail` lines. */
	async logs(m) {
		const b = this.box(m.range, m.box);
		const r = await this.docker.req("GET", `/containers/${b.id}/logs?stdout=1&stderr=1&tail=${Number(m.tail) || 200}`);
		const out = [];
		let buf = r.body;
		// Multiplexed (no TTY): 8-byte headers.
		while (buf.length >= 8 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0) {
			const n = buf.readUInt32BE(4);
			out.push(buf.subarray(8, 8 + n));
			buf = buf.subarray(8 + n);
		}
		return Buffer.concat(out.length ? out : [buf]).toString();
	}

	rmBox(key, name, r = this.ranges.get(String(key))) {
		const b = r?.boxes.get(String(name));
		if (!b) return Promise.resolve();
		// The range's own removal waits for its boxes' (a network with containers still on it can't go).
		const p = this.track(this.removeBox(r, String(name), b));
		(r.removing ??= new Set()).add(p);
		p.finally(() => r.removing.delete(p)).catch(() => {});
		return p;
	}

	async removeBox(r, name, b) {
		b.removed = true;
		r.boxes.delete(name);
		b.side?.sock.destroy();
		for (const id of b.gui?.values() ?? []) if (this.session.conns.delete(id)) this.session.sendJson({ t: "close", id });
		// The sidecar first: it uses the box's GUI volume, which goes with the box (v=1) only once nothing else does.
		if (b.side?.cid) await this.docker.req("DELETE", `/containers/${b.side.cid}?force=1&v=1`).catch(() => {});
		await this.docker.req("DELETE", `/containers/${b.id}?force=1&v=1`).catch(() => {});
	}

	/** Remove a range: its boxes, its pump, its networks (new networks wait for this: settled). */
	down(key) {
		const r = this.ranges.get(String(key));
		if (!r) return Promise.resolve();
		this.ranges.delete(String(key));
		return this.track(this.removeRange(key, r));
	}

	async removeRange(key, r) {
		await Promise.all([...r.boxes.keys()].map((n) => this.rmBox(key, n, r).catch(() => {})));
		// Boxes the page removed just before (a restart stops each box, then the range).
		await Promise.all([...(r.removing ?? [])].map((p) => p.catch(() => {})));
		for (const n of r.nets) this.session.conns.delete(n.fid >>> 0);
		if (r.pump) {
			r.pump.sock.destroy();
			await this.docker.req("DELETE", `/containers/${r.pump.cid}?force=1`).catch(() => {});
		}
		await Promise.all(r.nets.map((n) => this.dropNet(n)));
	}

	/** Remove a range network from Docker (a failure is logged: makeNet clears what is left over later). */
	async dropNet(n) {
		const r = await this.docker.req("DELETE", `/networks/${n.id}`).catch((e) => ({ status: 500, body: Buffer.from(e.message) }));
		if (r.status >= 400 && r.status !== 404) this.session.log(`removing network ${n.docker ?? n.id}: ${r.body.toString().trim()}`);
	}

	/** The page went away: remove everything it ran. */
	teardown() {
		shared(this.docker).live.delete(this.tag);
		return this.track(this.removeAll());
	}

	async removeAll() {
		const keys = [...this.ranges.keys()];
		await Promise.all(keys.map((k) => this.down(k).catch(() => {})));
		const holder = await this.nixHolderP?.catch(() => null);
		if (holder) await this.docker.req("DELETE", `/containers/${holder}?force=1`).catch(() => {});
		if (keys.length) this.session.log(`removed the containers and networks of ${keys.length} range(s)`);
	}
}
