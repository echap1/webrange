// Boxes on your computer: the page's side of the "Your computer" backend.
// With it chosen (Settings > Networks > Your computer), a range's container
// image boxes run as real Docker containers on the user's machine, through
// the local helper (helper/docker.mjs), instead of in this page's emulators:
// an amd64 image runs at native speed, a JVM or gunicorn service answers in
// seconds rather than minutes.
//
// The range stays the page's: its networks are still the in-page switches,
// and plain boxes (Alpine + Nix) still run here. Each local box NIC is a
// switch port like any box's; frames the switch sends it go to the helper,
// whose pump container puts them on the box's Docker network, and frames
// from that network come back into the switch through the port of the box
// that sent them. So a box in the browser and a container on your computer
// share a LAN: ARP, ping, TCP and UDP between them just work.
//
// Everything a box needs from its engine (remote-vm.js's API) LocalVm does
// through the helper: exec and terminals are `docker exec`, openTcp is a
// connection from the box's own network namespace (its sidecar), and
// terminate removes the container.

import { DEFAULT_HELPER, HelperLink } from "./hostnet.js";
import { finishPartial, segmentTcp } from "./segment.js";
import { ip4str, macStr } from "./switch.js";
import { bytesToBase64, fileBytes, fileMode, isRouter, parseSubnet, routesFor } from "./range.js";

/** Where the page keeps the choice (a preference of this browser, not the range's: a shared link runs wherever its viewer chose). */
const BACKEND_KEY = "webrange.backend";

/** The backends a user can pick for container image boxes. */
export const BACKENDS = {
	browser: { label: "In this browser", doc: "Emulated in the page: nothing to install, but amd64 images and heavy services (JVM, Python web servers) are slow." },
	local: { label: "On your computer", doc: "Real containers through the local helper: native speed, any image. In your Docker, or in the helper's own VM when you have none." },
};

/** Which Docker the helper uses for them (a choice of this browser too). */
const ENGINE_KEY = "webrange.engine";

/** The Dockers a user can pick: the helper's own VM (helper/vm.mjs) or the one on their computer. */
export const ENGINES = {
	auto: { label: "Automatic", doc: "Your Docker when it is running, else the helper's VM." },
	vm: { label: "The helper's VM", doc: "A small Linux VM the helper runs, with Docker inside: nothing to install, no admin rights. It downloads about 100 MB the first time." },
	docker: { label: "Your Docker", doc: "The Docker already on this computer: Docker Desktop, OrbStack, Colima, Rancher Desktop, Podman's Docker API or Docker Engine." },
};

export function getEngine() {
	try {
		const v = localStorage.getItem(ENGINE_KEY);
		return v in ENGINES ? v : "auto";
	} catch {
		return "auto";
	}
}

export function setEngine(v) {
	try {
		if (v === "auto" || !(v in ENGINES)) localStorage.removeItem(ENGINE_KEY);
		else localStorage.setItem(ENGINE_KEY, v);
	} catch {}
}

/** The engine a choice comes to with this helper: "auto" is your Docker when it answers, else the VM (a helper without one: your Docker). */
export function engineFor(hello, pref = getEngine()) {
	if (pref === "vm" || pref === "docker") return pref;
	if (!hello?.vm || (hello.vm.error && hello.vm.state !== "failed")) return "docker";
	return hello.docker && !hello.docker.error ? "docker" : "vm";
}

export function getBackend() {
	try {
		return localStorage.getItem(BACKEND_KEY) === "local" ? "local" : "browser";
	} catch {
		return "browser";
	}
}

export function setBackend(v) {
	try {
		if (v === "local") localStorage.setItem(BACKEND_KEY, "local");
		else localStorage.removeItem(BACKEND_KEY);
	} catch {}
}

/** Whether a box of `spec` runs on the user's computer under backend `backend`: container image boxes only (not ones Ansible provisions). */
export function runsLocally(spec, backend, ansibleTargets) {
	return backend === "local" && !!(spec.image || spec.build) && !ansibleTargets?.has(spec.name);
}

/** How long to wait for the helper before a local box fails. */
const HELPER_WAIT_MS = 10000;
const enc = new TextEncoder();
const hex2 = (n) => (n & 255).toString(16).padStart(2, "0");

/**
 * One per running range with local boxes: the helper link's Docker side,
 * the range's networks in Docker and the frames between them and the
 * switches.
 */
export class LocalDocker {
	/**
	 * @param {object} app the running range (spec, switches, boxes)
	 * @param {HelperLink} link the helper link (shared with host LAN, hostnet.js)
	 */
	constructor(app, link) {
		this.app = app;
		this.link = link;
		this.key = `r${app.generation}-${Math.random().toString(36).slice(2, 8)}`;
		/** net name -> { sw, fid, ports: Map(mac -> SwitchPort), primary: SwitchPort } */
		this.nets = new Map();
		/** Every local box NIC's MAC (lowercase "aa:bb:..."), to keep their frames from going back out. */
		this.macs = new Set();
		this.boxes = new Map();
		this.upPromise = null;
		/** The choice when the range started (Settings changes apply on restart), and what it came to once the helper answered. */
		this.pref = getEngine();
		this.engine = null;
		this.vmStarting = null;
		this.link.onBoxExit = (m) => {
			if (m.range !== this.key) return;
			this.boxes.get(m.box)?.vm?.exitedWith({ kind: "exited", reason: `its command exited${m.code != null ? ` (code ${m.code})` : ""}` });
		};
		this.link.onDown = () => {
			for (const b of this.boxes.values()) b.vm?.exitedWith({ kind: "helper", reason: "the helper stopped" });
			this.upPromise = null;
			this.vmStarting = null;
		};
	}

	/**
	 * The Docker the range's boxes run in, as the helper reports it, or null
	 * before it answers: { engine: "docker", version, os, arch } (this
	 * computer's) or { engine: "vm", state, backend, detail, version, os, arch }
	 * (the helper's VM), with error when it can't be used.
	 */
	get docker() {
		const h = this.link.hello;
		if (!h) return null;
		const engine = this.engine ?? engineFor(h, this.pref);
		if (engine === "vm") {
			if (!h.vm) return { engine, error: "the helper is too old for its own VM: update it" };
			return { ...h.vm, engine, error: h.vm.state === "failed" || h.vm.state === "off" ? h.vm.error : undefined };
		}
		return { ...(h.docker ?? { error: "the helper is too old for boxes on your computer: update it" }), engine };
	}

	/** Wait for the helper and its Docker (booting the helper's VM if that's the one); throws a message for the box when either isn't there. */
	async ready(onStatus) {
		if (!this.link.up) await this.link.whenUp(HELPER_WAIT_MS).catch(() => {
			throw new Error(`boxes on your computer need the local helper, which isn't running at ${this.link.url} (start it with: nix run github:echap1/webrange#helper, or node helper/webrange-helper.mjs), or set Settings > Networks > Your computer > Container boxes run: In this browser`);
		});
		this.engine ??= engineFor(this.link.hello, this.pref);
		const d = this.docker;
		if (this.engine === "docker") {
			if (d?.error) throw new Error(`boxes on your computer need Docker: ${d.error}${this.pref === "docker" ? " (or pick the helper's VM: Settings > Networks > Your computer)" : ""}`);
			return d;
		}
		if (d?.error && d.state !== "failed") throw new Error(`boxes on your computer: ${d.error}`);
		if (d?.state !== "ready") {
			const waiters = (this.vmWaiters ??= new Set());
			if (onStatus) waiters.add(onStatus);
			try {
				await (this.vmStarting ??= this.call({ t: "d.vm-start" }, (m) => {
					if (m.status) for (const f of waiters) f(m.status);
				}).catch((e) => {
					this.vmStarting = null;
					throw e;
				}));
			} finally {
				waiters.delete(onStatus);
			}
		}
		return this.docker;
	}

	/** A message to the helper's Docker side, for the range's engine. */
	send(msg) {
		this.link.json({ ...msg, engine: this.engine ?? "docker" });
	}

	/** A request to the helper's Docker side (the range's engine): resolves its answer, progress to onProgress. */
	call(msg, onProgress) {
		return new Promise((resolve, reject) => {
			const id = this.link.nextId++ & 0x7fffffff;
			this.link.conns.set(id, {
				res: (m) => (m.error ? reject(new Error(m.error)) : resolve(m)),
				progress: onProgress,
				close: (why) => reject(new Error(why ?? "the helper went away")),
			});
			this.send({ ...msg, id });
		});
	}

	/** Register a local box's NIC ports before the range's networks come up. */
	addBox(box) {
		this.boxes.set(box.name, box);
		box.nics.forEach((nic, n) => {
			const port = box.ports[n];
			if (!port) return;
			const mac = box.macOf(n).toLowerCase();
			this.macs.add(mac);
			let net = this.nets.get(nic.net);
			if (!net) {
				net = { name: nic.net, sw: this.app.switches.get(nic.net), fid: this.link.nextId++ & 0x7fffffff, ports: new Map(), primary: port };
				this.nets.set(nic.net, net);
			}
			net.ports.set(mac, port);
			port.attach({ receiveFrame: (f) => this.toDocker(net, port, f) });
		});
	}

	/** The networks in Docker and the pump: once per range, when the first local box needs them. */
	up() {
		return (this.upPromise ??= this.ready().then(async () => {
			const spec = this.app.spec;
			const used = new Set(spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => n.ip)));
			const nets = [];
			[...this.nets.values()].forEach((net, i) => {
				const sn = parseSubnet(spec.networks.find((n) => n.name === net.name)?.subnet);
				// Docker wants a gateway, and the pump an address: two the range doesn't use, from the top
				// (below the switch's own address, the last usable one).
				const bcast = (sn.net | ~sn.mask) >>> 0;
				const free = [];
				for (let a = bcast - 2; a > sn.net && free.length < 2; a--) if (!used.has(ip4str(a >>> 0))) free.push(ip4str(a >>> 0));
				if (free.length < 2) throw new Error(`network ${net.name} (${ip4str(sn.net)}/${sn.prefix}) has no free addresses for Docker's gateway and the frame pump`);
				nets.push({ name: net.name, subnet: `${ip4str(sn.net)}/${sn.prefix}`, gateway: free[0], ip: free[1], mac: `02:77:72:70:${hex2(i >> 8)}:${hex2(i)}`, fid: net.fid });
				this.link.conns.set(net.fid, { data: (f) => this.fromDocker(net, f), close() {} });
			});
			await this.call({ t: "d.up", range: this.key, nets });
		}).catch((e) => {
			this.upPromise = null;
			throw e;
		}));
	}

	/** A frame the switch sends a local box's port: onto its Docker network, once. */
	toDocker(net, port, frame) {
		if (frame.length < 14) return;
		// Frames a local box sent come back through the bridge to the other local ports: Docker delivered those already.
		if (this.macs.has(macStr(frame.subarray(6, 12)))) return;
		if (frame[0] & 1) {
			// The bridge floods broadcasts to every port: send one copy per network.
			if (port !== net.primary) return;
		} else if (macStr(frame.subarray(0, 6)) !== port.mac.toLowerCase()) return;
		// In-browser senders hand the switch TSO frames with partial checksums; a real network wants neither.
		const segs = segmentTcp(frame) ?? [frame.slice()];
		for (const s of segs) this.link.data(net.fid, finishPartial(s));
	}

	/** A frame from a Docker network: into the switch through the port of the local box that sent it. */
	fromDocker(net, f) {
		if (f.length < 14) return;
		const port = net.ports.get(macStr(f.subarray(6, 12)));
		if (!port) return;
		port.send(finishPartial(f.slice()));
	}

	/** Remove the range's containers and networks (a restart, or the page going on to another range). */
	stop() {
		this.link.onBoxExit = null;
		this.link.onDown = null;
		for (const n of this.nets.values()) this.link.conns.delete(n.fid);
		if (this.upPromise) this.send({ t: "d.down", range: this.key, id: this.link.nextId++ & 0x7fffffff });
	}
}

/** A box's image facts from Docker, shaped like the in-page ImageStore's (box.image). */
function imageOf(info) {
	return { ...info, layers: info.layers ?? [], local: true };
}

/** A tar file (ustar; long names as GNU "L" entries) of [{ path, data, mode? }], for a build context. */
function tarOf(files) {
	const parts = [];
	const header = (name, size, mode, type = "0") => {
		const h = new Uint8Array(512);
		const put = (s, off) => h.set(enc.encode(s), off);
		const oct = (v, len) => v.toString(8).padStart(len - 1, "0") + "\0";
		put(name.slice(0, 100), 0);
		put(oct(mode, 8), 100);
		put(oct(0, 8), 108);
		put(oct(0, 8), 116);
		put(oct(size, 12), 124);
		put(oct(0, 12), 136);
		put("        ", 148);
		put(type, 156);
		put("ustar\0", 257);
		put("00", 263);
		let sum = 0;
		for (const b of h) sum += b;
		put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
		return h;
	};
	const pad = (n) => new Uint8Array((512 - (n % 512)) % 512);
	for (const f of files) {
		const name = f.path.replace(/^\/+/, "");
		if (enc.encode(name).length > 99) {
			const long = enc.encode(name + "\0");
			parts.push(header("././@LongLink", long.length, 0o644, "L"), long, pad(long.length));
		}
		parts.push(header(name, f.data.length, f.mode ?? 0o644), f.data, pad(f.data.length));
	}
	parts.push(new Uint8Array(1024));
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}

/** BuildKit's plain progress: "#7 [app 3/5] RUN pip install ..." -> { step, total, text }. */
function buildStep(line) {
	const m = /^#\d+ \[(?:[^\]]*? )?(\d+)\/(\d+)\] (.*)$/.exec(line) ?? /^Step (\d+)\/(\d+) : (.*)$/.exec(line);
	return m ? { step: Number(m[1]), total: Number(m[2]), text: m[3] } : null;
}

/**
 * A local box's engine: remote-vm.js's API (exec, spawn, openTcp, exited,
 * terminate) over the helper's Docker side.
 */
export class LocalVm {
	constructor(box, local) {
		this.box = box;
		this.local = local;
		this.name = box.name;
		this.vk = false;
		this.exited = new Promise((r) => (this.resolveExit = r));
		this.ptys = new Set();
	}

	/** Pull or build the box's image (progress on the box), run it, and wait until it's up. */
	async boot() {
		const box = this.box, spec = box.spec, local = this.local;
		await local.ready((status) => {
			// The helper's VM is downloading or booting.
			box.vmStatus = status;
			if (box.state !== "starting") box.setState("starting");
			else box.changed();
		});
		box.vmStatus = null;
		let image;
		if (spec.build) {
			box.setState("building");
			box.build = { step: 0, total: 0, text: "Sending the build context to Docker" };
			box.changed();
			const files = [
				{ path: ".webrange.Dockerfile", data: enc.encode(spec.build.dockerfile ?? "") },
				...(spec.build.context ?? []).map((f) => ({ path: String(f.path).replace(/^(\.\/|\/)+/, ""), data: fileBytes(f), mode: parseInt(String(f.mode ?? "644"), 8) })),
			];
			const log = [];
			try {
				const r = await local.call({
					t: "d.build", key: `${box.name}-${local.key}`, tar: bytesToBase64(tarOf(files)), dockerfile: ".webrange.Dockerfile",
					target: spec.build.target, args: spec.build.args, platform: spec.platform,
				}, (m) => {
					if (!m.line) return;
					log.push(m.line);
					if (log.length > 2000) log.shift();
					const st = buildStep(m.line);
					box.build = st ? { ...box.build, ...st, output: null } : { ...box.build, output: log.slice(-6).join("\n") };
					box.changed();
				});
				image = r.image;
				box.buildLog = log;
			} catch (e) {
				throw new Error(`building: ${e.message}`);
			} finally {
				box.build = null;
			}
		} else {
			box.setState("pulling");
			box.progress = { done: 0, total: 0, bytes: 0, totalBytes: 0 };
			box.changed();
			try {
				image = (await local.call({ t: "d.pull", ref: spec.image, platform: spec.platform }, (m) => {
					box.progress = m;
					box.changed();
				})).image;
			} catch (e) {
				throw new Error(`pulling ${spec.image}: ${e.message}`);
			} finally {
				box.progress = null;
			}
		}
		box.image = imageOf(image);
		box.setState("booting");
		await local.up();
		const r = await local.call({ t: "d.run", range: local.key, box: this.runSpec(image) });
		this.container = r.container;
	}

	/** What the helper needs to run the box (helper/docker.mjs run). */
	runSpec(image) {
		const box = this.box, spec = box.spec, rspec = box.range.spec;
		const own = spec.command;
		const cmd = own == null ? null : Array.isArray(own) ? own.map(String) : ["/bin/sh", "-c", String(own)];
		const hosts = rspec.boxes.flatMap((b) => (b.nics ?? []).map((n) => `${b.name}:${n.ip}`));
		const files = [...(spec.files ?? []), ...(box.buildLog ? [{ path: "/var/log/webrange-build.log", content: `${box.buildLog.join("\n")}\n` }] : [])]
			.map((f) => ({ path: f.path, base64: bytesToBase64(fileBytes(f)), mode: fileMode(f), owner: f.owner }));
		const routes = routesFor(rspec, box.name).map((r) => ["route", "replace", r.subnet, "via", r.via, "dev", r.dev]);
		// Like a box in the browser, whose DHCP lease names the switch as its router: the default route goes there
		// (where host LAN traffic is taken, hostnet.js), unless the range routes everything elsewhere.
		const sw = box.nics.length ? box.range.switches.get(box.nics[0].net) : null;
		if (sw && !routes.some((r) => r[2] === "0.0.0.0/0" || r[2] === "default")) routes.push(["route", "replace", "default", "via", sw.bridgeIp, "dev", "eth0"]);
		return {
			name: box.name,
			image: image.id ?? image.ref,
			cmd,
			env: Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`),
			hosts,
			files,
			nics: box.nics.map((n, i) => ({ net: n.net, ip: n.ip, mac: box.macOf(i) })),
			names: Object.fromEntries(box.nics.map((_, i) => [box.macOf(i), `eth${i}`])),
			routes,
			router: isRouter(spec),
		};
	}

	/** The container stopped (its command exited) or the helper went away. */
	exitedWith(e) {
		this.resolveExit(e);
		for (const p of [...this.ptys]) p.end({ type: "terminated" });
	}

	/** Like KernelInstance.exec(): resolves { stdout, stderr, exitCode }. `options.user` "root" is uid 0 (any image has it). */
	async exec(file, args = [], options = {}) {
		const r = await this.local.call({
			t: "d.exec", range: this.local.key, box: this.name, argv: [file, ...args],
			user: options.user === "root" ? "0" : options.user, env: options.env ? Object.entries(options.env).map(([k, v]) => `${k}=${v}`) : undefined,
			workdir: options.cwd, stdin: options.stdin != null ? bytesToBase64(typeof options.stdin === "string" ? enc.encode(options.stdin) : options.stdin) : undefined,
		});
		return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? 0, signal: null };
	}

	/**
	 * A command on a terminal (docker exec -it): a login shell when `file`
	 * is undefined (bash when the image has it, else sh), as the image's
	 * user, in its working directory.
	 */
	async spawn(file, args, options = {}) {
		const argv = file === undefined
			? ["/bin/sh", "-c", "if [ -x /bin/bash ]; then exec /bin/bash -l; elif [ -x /bin/ash ]; then exec /bin/ash -l; else exec /bin/sh -l; fi"]
			: [file, ...(args ?? [])];
		const link = this.local.link;
		const id = link.nextId++ & 0x7fffffff;
		const pty = new LocalPty(this, id, options);
		this.ptys.add(pty);
		await new Promise((resolve, reject) => {
			link.conns.set(id, {
				stream: true,
				res: (m) => (m.error ? (link.conns.delete(id), reject(new Error(m.error))) : resolve()),
				data: (b) => pty.push(b.slice()),
				exited: (m) => pty.end({ type: "exited", code: m.code }),
				close: () => pty.end({ type: "terminated" }),
			});
			this.local.send({
				t: "d.exec", id, range: this.local.key, box: this.name, argv, tty: true, cols: options.cols ?? 80, rows: options.rows ?? 24,
				env: ["TERM=xterm-256color", ...Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`)],
				...(options.user ? { user: options.user === "root" ? "0" : options.user } : {}),
			});
		}).catch((e) => {
			this.ptys.delete(pty);
			throw e;
		});
		return pty;
	}

	/**
	 * A TCP connection from inside the box (its sidecar, in the box's
	 * network namespace: localhost is the box), for browser windows and
	 * port forwards. With `tls`, the sidecar speaks TLS and the page gets
	 * the plaintext; `conn.tls` is "version|cipher|verified|subject".
	 */
	openTcp(host, port, { tls = false, servername = null } = {}) {
		const link = this.local.link;
		const id = link.nextId++ & 0x7fffffff;
		let ctl;
		const readable = new ReadableStream({ start: (c) => (ctl = c), cancel: () => close() });
		const close = () => {
			if (!link.conns.has(id)) return;
			link.close(id);
			try { ctl.close(); } catch {}
		};
		const conn = {
			readable,
			write: (bytes) => link.data(id, bytes),
			shut: () => link.json({ t: "end", id }),
			close,
		};
		return new Promise((resolve, reject) => {
			link.conns.set(id, {
				ok: (info) => resolve(tls ? Object.assign(conn, { tls: info ?? "" }) : conn),
				err: (code, message) => reject(Object.assign(new Error(message || code), { code })),
				data: (b) => { try { ctl.enqueue(b.slice()); } catch {} },
				end: () => { try { ctl.close(); } catch {} },
				close: () => { try { ctl.close(); } catch {} },
			});
			this.local.send({ t: "d.tcp", id, range: this.local.key, box: this.name, host, port, tls, servername });
		});
	}

	/** The image's command's output (docker logs), last `tail` lines. */
	async logs(tail = 200) {
		return (await this.local.call({ t: "d.logs", range: this.local.key, box: this.name, tail })).text;
	}

	// Nix store hooks of the in-browser engines: nothing to do for a container.
	addStorePath() {}
	refreshStore() {}
	syncStore() {
		return Promise.resolve();
	}

	terminate() {
		this.local.boxes.delete(this.name);
		this.local.send({ t: "d.rm", id: this.local.link.nextId++ & 0x7fffffff, range: this.local.key, box: this.name });
		this.exitedWith({ kind: "terminated" });
	}
}

class LocalPty {
	constructor(vm, id, { cols = 80, rows = 24 } = {}) {
		this.vm = vm;
		this.id = id;
		this.cols = cols;
		this.rows = rows;
		// Terminal tabs poll their shells' foreground process by pid in the box; docker exec's pid is the host's, so none.
		this.pid = 0;
		let ctl;
		this.output = new ReadableStream({ start: (c) => (ctl = c) });
		this.ctl = ctl;
		this.ended = new Promise((r) => (this.resolveEnd = r));
		this.done = false;
	}
	push(bytes) {
		try { this.ctl.enqueue(bytes); } catch {}
	}
	end(info) {
		if (this.done) return;
		this.done = true;
		this.vm.ptys.delete(this);
		this.vm.local.link.conns.delete(this.id);
		try { this.ctl.close(); } catch {}
		this.resolveEnd(info);
	}
	async write(data) {
		this.vm.local.link.data(this.id, typeof data === "string" ? enc.encode(data) : Uint8Array.from(data));
	}
	resize(cols, rows) {
		this.cols = cols;
		this.rows = rows;
		this.vm.local.send({ t: "d.resize", id: this.id, cols, rows });
	}
	async close() {
		this.vm.local.link.close(this.id);
		this.end({ type: "closed" });
	}
}

export { DEFAULT_HELPER };
