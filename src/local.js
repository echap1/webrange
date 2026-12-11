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
//
// GUI apps: as in the browser, wland's relay (the one for the image's
// machine) runs in the box with its Wayland socket at
// $XDG_RUNTIME_DIR/wayland-0, and X11 apps go through xwayland-satellite on
// :0. Instead of vsock, the relay dials a unix socket that the box's
// sidecar listens on (in a volume they share, /opt/webrange), and the
// helper hands each connection to the page (d.gui), where the box's
// compositor (gui.js) draws its windows like any box's.

import { DEFAULT_HELPER, HelperLink } from "./hostnet.js";
import { finishPartial, segmentTcp } from "./segment.js";
import { ip4str, macStr } from "./switch.js";
import { bytesToBase64, fileBytes, fileMode, isRouter, parseSubnet, routesFor } from "./range.js";
import { jailOfImage } from "./jail.js";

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

/** wland's relay for each machine a local box's image can be (box.js startLocalGui puts it at /opt/webrange/wlandr). */
const WLANDR = {
	amd64: new URL("../vendor/wland/wlandr-x64", import.meta.url).href,
	arm64: new URL("../vendor/wland/wlandr-arm64", import.meta.url).href,
};
const wlandrBytes = new Map();

/** The relay's bytes for an image's machine (fetched once per page), or null when there is none for it. */
export function wlandrFor(arch) {
	const url = WLANDR[arch];
	if (!url) return Promise.resolve(null);
	if (!wlandrBytes.has(arch)) {
		const p = fetch(url).then((r) => {
			if (!r.ok) throw new Error(`wland's relay: HTTP ${r.status}`);
			return r.arrayBuffer();
		}).then((b) => new Uint8Array(b));
		p.catch(() => wlandrBytes.delete(arch));
		wlandrBytes.set(arch, p);
	}
	return wlandrBytes.get(arch);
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
		this.link.onGui = (m) => {
			const id = m.id >>> 0;
			const box = m.range === this.key ? this.boxes.get(m.box) : null;
			if (!box) return void this.link.json({ t: "close", id });
			box.gui.connect(this.guiStream(id));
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

	/** Whether the helper runs privileged containers, for CTF jails (hello's privileged; older helpers don't). */
	get privileged() {
		return !!this.link.hello?.privileged;
	}

	/** Whether the helper can carry GUI apps' windows (hello's gui; older helpers can't). */
	get gui() {
		return !!this.link.hello?.gui;
	}

	/** A box's relay connection (d.gui on `id`) as the byte stream the box's compositor reads (gui.js BoxGui.connect). */
	guiStream(id) {
		const link = this.link;
		let ctl;
		const readable = new ReadableStream({ start: (c) => (ctl = c) });
		const end = () => {
			try { ctl.close(); } catch {}
		};
		const close = () => {
			end();
			link.close(id);
		};
		link.conns.set(id, { data: (b) => { try { ctl.enqueue(b.slice()); } catch {} }, end, close: end });
		const writable = new WritableStream({
			write: async (chunk) => {
				// A big frame of pixels the other way is rare (input, acks), but don't flood the socket.
				while (link.backlog > NIX_BACKLOG && link.conns.has(id)) await new Promise((r) => setTimeout(r, 20));
				link.data(id, chunk);
			},
			close,
			abort: close,
		});
		return { readable, writable, close };
	}

	/** Wait for the helper and its Docker; throws a message for the box when either isn't there. */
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

	/**
	 * A local box leaves the running range (restarted or removed: main.js
	 * apply). Its container goes with its vm (d.rm); a network left with no
	 * local box goes from Docker at the next up().
	 */
	removeBox(box) {
		if (this.boxes.get(box.name) !== box) return;
		this.boxes.delete(box.name);
		box.nics.forEach((nic, n) => {
			const mac = box.macOf(n).toLowerCase();
			this.macs.delete(mac);
			const net = this.nets.get(nic.net);
			if (!net) return;
			const port = net.ports.get(mac);
			net.ports.delete(mac);
			if (net.primary === port) net.primary = net.ports.values().next().value ?? null;
			if (!net.ports.size) {
				this.nets.delete(nic.net);
				this.link.conns.delete(net.fid);
			}
		});
	}

	/**
	 * Whether a network's Docker side would have to be made again for `spec`
	 * (its subnet changed, or a box now has the address Docker's gateway or
	 * the pump took): the local boxes on it restart with it.
	 */
	netStale(name, spec) {
		const net = this.nets.get(name);
		if (!net?.docker) return false;
		const sn = parseSubnet(spec.networks.find((n) => n.name === name)?.subnet);
		if (!sn || `${ip4str(sn.net)}/${sn.prefix}` !== net.docker.subnet) return true;
		const used = new Set(spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => n.ip)));
		return used.has(net.docker.gateway) || used.has(net.docker.ip);
	}

	/**
	 * The networks in Docker and the pump: made when the first local box
	 * needs them, and brought in line again (d.up is incremental) when the
	 * set of networks with local boxes changes.
	 */
	up() {
		const spec = this.app.spec;
		const nets = [...this.nets.values()].map((net) => {
			if (!net.docker) {
				const sn = parseSubnet(spec.networks.find((n) => n.name === net.name)?.subnet);
				// Docker wants a gateway, and the pump an address: two the range doesn't use, from the top
				// (below the switch's own address, the last usable one). Kept while the network lives.
				const used = new Set(spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => n.ip)));
				const bcast = (sn.net | ~sn.mask) >>> 0;
				const free = [];
				for (let a = bcast - 2; a > sn.net && free.length < 2; a--) if (!used.has(ip4str(a >>> 0))) free.push(ip4str(a >>> 0));
				if (free.length < 2) return { error: `network ${net.name} (${ip4str(sn.net)}/${sn.prefix}) has no free addresses for Docker's gateway and the frame pump` };
				const i = (this.netSeq = (this.netSeq ?? -1) + 1);
				net.docker = { subnet: `${ip4str(sn.net)}/${sn.prefix}`, gateway: free[0], ip: free[1], mac: `02:77:72:70:${hex2(i >> 8)}:${hex2(i)}` };
			}
			this.link.conns.set(net.fid, { data: (f) => this.fromDocker(net, f), close() {} });
			return { name: net.name, ...net.docker, fid: net.fid };
		});
		const sig = JSON.stringify(nets);
		if (this.upPromise && this.upSig === sig) return this.upPromise;
		const bad = nets.find((n) => n.error);
		if (bad) return Promise.reject(new Error(bad.error));
		this.upSig = sig;
		// One at a time, in order: each brings the helper's side to the list it sends.
		const prev = this.upPromise?.catch(() => {}) ?? Promise.resolve();
		const p = (this.upPromise = prev.then(() => this.ready()).then(async () => {
			const r = await this.call({ t: "d.up", range: this.key, nets });
			// Networks Docker wouldn't make (the boxes on them fail with why): tried again at the next up().
			if (r.failed && Object.keys(r.failed).length && this.upPromise === p) this.upSig = null;
			return r.failed ?? {};
		}).catch((e) => {
			if (this.upPromise === p) {
				this.upPromise = null;
				this.upSig = null;
			}
			throw e;
		}));
		return p;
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

	/**
	 * Make the helper's Nix volume hold these store paths (a closure the
	 * page's store has): asks which it lacks, then streams those from the
	 * page's store. Paths are sent once per computer (the volume keeps them)
	 * and once at a time (boxes wanting the same path wait for one upload).
	 * onProgress({ done, total, bytes, totalBytes }) as they go.
	 */
	async nixUpload(store, storePaths, onProgress = () => {}) {
		const nix = (this.link.nix ??= new Map());
		const bases = [...new Set(storePaths.map((p) => p.slice(NIX_STORE.length).split("/")[0]))];
		const ask = bases.filter((b) => !nix.has(b));
		if (ask.length) {
			const { missing } = await this.call({ t: "d.nix-missing", paths: ask });
			for (const b of ask) if (!missing.includes(b)) nix.set(b, Promise.resolve());
			if (missing.length) {
				const p = this.nixSend(store, missing, onProgress);
				for (const b of missing) nix.set(b, p);
				p.catch(() => {
					for (const b of missing) if (nix.get(b) === p) nix.delete(b);
				});
			}
		}
		await Promise.all(bases.map((b) => nix.get(b)));
	}

	/** Stream store paths to the helper's volume, in batches of about NIX_BATCH. */
	async nixSend(store, bases, onProgress) {
		const sizes = await Promise.all(bases.map(async (b) => (await store.readPath(b)).manifest.entries.reduce((n, e) => n + (e.s ?? 0) + 512, 0)));
		const totalBytes = sizes.reduce((a, b) => a + b, 0);
		let bytes = 0, done = 0;
		onProgress({ done, total: bases.length, bytes, totalBytes });
		for (let i = 0; i < bases.length;) {
			const batch = [];
			for (let n = 0; i < bases.length && (!batch.length || n + sizes[i] <= NIX_BATCH); i++) {
				batch.push(bases[i]);
				n += sizes[i];
			}
			await this.nixPutBatch(store, batch, (n) => {
				bytes += n;
				onProgress({ done, total: bases.length, bytes, totalBytes });
			});
			done += batch.length;
			onProgress({ done, total: bases.length, bytes, totalBytes });
		}
	}

	/** One archive of store paths to the helper (d.nix-put): its bytes on a stream id, then end; resolves when Docker has unpacked it. */
	async nixPutBatch(store, bases, onBytes) {
		const link = this.link;
		const id = link.nextId++ & 0x7fffffff;
		let failed = null;
		const answer = new Promise((resolve, reject) => {
			link.conns.set(id, {
				res: (m) => (m.error ? reject(new Error(m.error)) : resolve()),
				close: (why) => reject(new Error(why ?? "the helper went away")),
			});
		});
		answer.catch((e) => (failed = e));
		this.send({ t: "d.nix-put", id });
		// Headers and small files gathered into messages of about NIX_CHUNK.
		const buf = new Uint8Array(NIX_CHUNK);
		let fill = 0;
		const flush = async () => {
			if (!fill) return;
			while (link.backlog > NIX_BACKLOG && !failed) await new Promise((r) => setTimeout(r, 20));
			if (failed) throw failed;
			link.data(id, buf.subarray(0, fill));
			onBytes(fill);
			fill = 0;
		};
		for (const base of [...bases, null]) {
			for await (const piece of base ? storePathTar(store, base) : [new Uint8Array(1024)]) {
				if (fill + piece.length > NIX_CHUNK) await flush();
				buf.set(piece, fill);
				fill += piece.length;
			}
		}
		await flush();
		link.json({ t: "end", id });
		await answer;
	}

	/** Remove the range's containers and networks (a restart, or the page going on to another range). */
	stop() {
		this.link.onBoxExit = null;
		this.link.onDown = null;
		this.link.onGui = null;
		for (const n of this.nets.values()) this.link.conns.delete(n.fid);
		if (this.upPromise) this.send({ t: "d.down", range: this.key, id: this.link.nextId++ & 0x7fffffff });
	}
}

const NIX_STORE = "/nix/store/";
/** Where the helper marks a store path its Nix volume holds whole (helper/docker.mjs NIX_OK). */
const NIX_OK = ".webrange-ok";
/** Tar data to the helper is sent in pieces of at most this, and held back while the WebSocket has this much waiting. */
const NIX_CHUNK = 1 << 20, NIX_BACKLOG = 8 << 20;
/** Store paths go to the helper in archives of about this much (one request each, so a failure costs one). */
const NIX_BATCH = 64 << 20;

/**
 * A store path from the page's Nix store (nix-store.js readPath) as tar
 * pieces: "<basename>/..." entries as Nix lays them out (read-only, mtime
 * 1), then the helper's marker that it arrived whole.
 */
async function* storePathTar(store, base) {
	const { manifest, file } = await store.readPath(base);
	for (const e of manifest.entries) {
		const path = e.p ? `${base}/${e.p}` : base;
		if (e.t === "d") yield* tarEntry(path, { type: "5", mode: 0o555, mtime: 1 });
		else if (e.t === "l") yield* tarEntry(path, { type: "2", link: e.l, mode: 0o777, mtime: 1 });
		else {
			const data = await file(e.f);
			yield* tarEntry(path, { size: data.length, mode: e.x ? 0o555 : 0o444, mtime: 1 });
			for (let o = 0; o < data.length; o += NIX_CHUNK) yield data.subarray(o, o + NIX_CHUNK);
			yield tarPad(data.length);
		}
	}
	yield* tarEntry(`${NIX_OK}/${base}`, { size: 0, mode: 0o444, mtime: 1 });
}

/**
 * What a box's packages put on PATH: a link in /usr/local/bin for each
 * program in a package's bin/ and sbin/ (as box.js linkCmd does in the
 * browser), from the store's manifests.
 */
export async function storeLinks(store, roots) {
	const links = new Map();
	for (const root of roots) {
		const base = root.slice(NIX_STORE.length).split("/")[0];
		const { manifest } = await store.readPath(base);
		for (const e of manifest.entries) {
			const m = /^s?bin\/([^/]+)$/.exec(e.p);
			if (m && e.t !== "d") links.set(`/usr/local/bin/${m[1]}`, `${NIX_STORE}${base}/${e.p}`);
			// Fonts (dejavu_fonts...) where GUI apps' fontconfig looks (box.js FONTS_CONF).
			if (e.p === "share/fonts" && e.t === "d") links.set(`/usr/share/fonts/${base}`, `${NIX_STORE}${base}/share/fonts`);
		}
	}
	return [...links].map(([path, target]) => ({ path, target }));
}

/** A box's image facts from Docker, shaped like the in-page ImageStore's (box.image). */
function imageOf(info) {
	return { ...info, layers: info.layers ?? [], local: true };
}

/** One tar header block (ustar). */
function tarHeader(name, size, mode, type = "0", link = "", mtime = 0) {
	const h = new Uint8Array(512);
	const put = (s, off, max = 512) => h.set(enc.encode(s).subarray(0, max), off);
	const oct = (v, len) => v.toString(8).padStart(len - 1, "0") + "\0";
	put(name, 0, 100);
	put(oct(mode, 8), 100);
	put(oct(0, 8), 108);
	put(oct(0, 8), 116);
	put(oct(size, 12), 124);
	put(oct(mtime, 12), 136);
	put("        ", 148);
	put(type, 156);
	put(link, 157, 100);
	put("ustar\0", 257);
	put("00", 263);
	let sum = 0;
	for (const b of h) sum += b;
	put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
	return h;
}

const tarPad = (n) => new Uint8Array((512 - (n % 512)) % 512);

/** The blocks of one tar entry before its data: GNU "L"/"K" records for long names and link targets, then its header. */
function tarEntry(path, { size = 0, mode = 0o644, type = "0", link = "", mtime = 0 } = {}) {
	const name = path.replace(/^\/+/, "");
	const parts = [];
	for (const [text, t] of [[name, "L"], [link, "K"]]) {
		if (enc.encode(text).length <= 99) continue;
		const long = enc.encode(text + "\0");
		parts.push(tarHeader("././@LongLink", long.length, 0o644, t), long, tarPad(long.length));
	}
	parts.push(tarHeader(name, size, mode, type, link, mtime));
	return parts;
}

/** A tar file (ustar; long names as GNU "L" entries) of [{ path, data, mode? }], for a build context. */
function tarOf(files) {
	const parts = [];
	for (const f of files) parts.push(...tarEntry(f.path, { size: f.data.length, mode: f.mode ?? 0o644 }), f.data, tarPad(f.data.length));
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
	/**
	 * `beforeRun(image)`, when given, runs once the image is here and before
	 * the container is made: the box's Nix packages ({ paths, links } for the
	 * helper, or null).
	 */
	async boot({ beforeRun } = {}) {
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
		const failed = await local.up();
		const bad = box.nics.find((n) => failed[n.net]);
		if (bad) throw new Error(failed[bad.net]);
		const files = await box.filesReady.catch((e) => {
			throw new Error(`files: ${e.message}`);
		});
		const nix = await beforeRun?.(box.image);
		// GUI apps: the relay and its files go in with the box's own (before them: a range file wins).
		// A CTF jail (jail.js) runs nsjail, which needs a privileged container, as the jail's own instructions say.
		const jail = jailOfImage(box.image.config, { command: spec.command, env: spec.env });
		if (jail && !local.privileged) throw new Error(`${box.imageName} is a CTF jail (nsjail), which needs a newer helper: update it and restart it`);
		const gui = local.gui ? await box.localGuiFiles().catch((e) => (console.warn(`[${box.name}] GUI apps:`, e.message), null)) : null;
		const run = { ...this.runSpec(image, gui ? [...gui, ...files] : files, !!gui), ...(jail ? { privileged: true } : {}) };
		const r = await local.call({ t: "d.run", range: local.key, box: { ...run, ...(nix ? { nix } : {}) } });
		this.container = r.container;
		this.gui = !!gui;
	}

	/** What the helper needs to run the box (helper/docker.mjs run). */
	runSpec(image, files = this.box.spec.files ?? [], gui = false) {
		const box = this.box, spec = box.spec, rspec = box.range.spec;
		const own = spec.command;
		const cmd = own == null ? null : Array.isArray(own) ? own.map(String) : ["/bin/sh", "-c", String(own)];
		const hosts = rspec.boxes.flatMap((b) => (b.nics ?? []).map((n) => `${b.name}:${n.ip}`));
		files = [...files, ...(box.buildLog ? [{ path: "/var/log/webrange-build.log", content: `${box.buildLog.join("\n")}\n` }] : [])]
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
			// GUI apps' session (unless the image sets a variable itself, as in the browser), then the range's env, which wins.
			env: [...Object.entries(gui ? box.localGuiEnv : {}), ...Object.entries(spec.env ?? {})].map(([k, v]) => `${k}=${v}`),
			hosts,
			files,
			nics: box.nics.map((n, i) => ({ net: n.net, ip: n.ip, mac: box.macOf(i) })),
			names: Object.fromEntries(box.nics.map((_, i) => [box.macOf(i), `eth${i}`])),
			routes,
			router: isRouter(spec),
			...(gui ? { gui: true } : {}),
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
			? ["/bin/sh", "-c", `printf '\\033]${PID_OSC};%s\\007' $$; if [ -x /bin/bash ]; then exec /bin/bash -l; elif [ -x /bin/ash ]; then exec /bin/ash -l; else exec /bin/sh -l; fi`]
			: [file, ...(args ?? [])];
		const link = this.local.link;
		const id = link.nextId++ & 0x7fffffff;
		const pty = new LocalPty(this, id, { ...options, sniffPid: file === undefined });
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

	/** Packages added while the box runs: { paths, links } into the container (helper/docker.mjs nixAdd). */
	nixAdd(nix) {
		return this.local.call({ t: "d.nix-add", range: this.local.key, box: this.name, nix });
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

/** The private OSC number a local login shell announces its pid with (LocalPty.push). */
const PID_OSC = 7655;

class LocalPty {
	constructor(vm, id, { cols = 80, rows = 24, sniffPid = false } = {}) {
		this.vm = vm;
		this.id = id;
		this.cols = cols;
		this.rows = rows;
		// The login shell's pid in the container (terminal titles, uploads to its directory): docker exec
		// only knows the host's, so the shell prints its own first, as a private OSC that push() takes out.
		this.pid = 0;
		this.sniff = sniffPid ? new Uint8Array(0) : null;
		let ctl;
		this.output = new ReadableStream({ start: (c) => (ctl = c) });
		this.ctl = ctl;
		this.ended = new Promise((r) => (this.resolveEnd = r));
		this.done = false;
	}
	push(bytes) {
		if (this.sniff) {
			const buf = new Uint8Array(this.sniff.length + bytes.length);
			buf.set(this.sniff);
			buf.set(bytes, this.sniff.length);
			const text = String.fromCharCode(...buf.subarray(0, 64));
			const m = new RegExp(`\x1b\\]${PID_OSC};(\\d+)\x07`).exec(text);
			if (m) {
				this.pid = +m[1];
				this.sniff = null;
				bytes = new Uint8Array([...buf.subarray(0, m.index), ...buf.subarray(m.index + m[0].length)]);
			} else if (buf.length < 64 && !text.includes("\x07") && text.startsWith(`\x1b]${PID_OSC};`.slice(0, buf.length))) {
				this.sniff = buf;
				return;
			} else {
				this.sniff = null;
				bytes = buf;
			}
			if (!bytes.length) return;
		}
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
