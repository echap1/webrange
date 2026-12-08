// WebRange: boot every box of a range spec as an unkernel guest in this page,
// join them with virtual switches, and give each a labelled terminal window.
import { checkSupport } from "../vendor/unkernel/web.mjs";
import { RemoteVm } from "./remote-vm.js";
import { NixStore } from "./nix-store.js";
import { Terminal } from "../vendor/xterm/xterm.mjs";
import { FitAddon } from "../vendor/xterm/addon-fit.mjs";
import { VirtualSwitch, macStr } from "./switch.js";
import { DEFAULT_RANGE, boxMac, decodeRange, encodeRange } from "./range.js";

const DISTROS = { alpine: new URL("../vendor/distros/alpine.erofs", import.meta.url).href };
const $ = (sel, el = document) => el.querySelector(sel);
const status = (msg) => ($("#status").textContent = msg);

/** Everything live in the page, for the console and tests (window.webrange). */
const range = { spec: null, switches: new Map(), boxes: new Map(), store: null };
window.webrange = range;

class Box {
	constructor(spec, index) {
		this.spec = spec;
		this.index = index;
		this.name = spec.name;
		this.color = spec.color ?? "#868e96";
		this.vm = null;
		this.ports = [];
		this.windows = [];
		this.ready = null;
	}

	/** Plug the box's NIC into its network's switch (before the switch is bridged). */
	async connect() {
		const nic = this.spec.nics?.[0];
		if (!nic) return;
		const sw = range.switches.get(nic.net);
		this.ports.push(await sw.addPort(this.name, boxMac(this.index, 0), nic.ip));
	}

	async boot() {
		const net = this.ports[0];
		const distro = DISTROS[this.spec.distro ?? "alpine"];
		if (!distro) throw new Error(`${this.name}: unknown distro ${this.spec.distro}`);
		// Each box's kernel runs in its own Web Worker (box-worker.js), with
		// the shared Nix store mounted at /nix/store.
		this.vm = new RemoteVm({
			name: this.name,
			distro,
			mac: net ? boxMac(this.index, 0) : undefined,
			port: net,
			memoryMiB: this.spec.memoryMiB ?? 256,
			log: (m) => console.debug(`[${this.name}]`, m),
		});
		for (const [basename, p] of range.store.memory) this.vm.addStorePath({ basename, ...p });
		await this.vm.booted;
		this.vm.exited.then((e) => this.windows.forEach((w) => w.banner(`\r\n[${this.name} halted: ${e.reason ?? e.kind}]\r\n`)));
		// The guest's own boot ran udhcpc on eth0, which the switch answers;
		// wait for that job, then name the box and run its init script.
		const sh = (cmd) => this.vm.exec("sh", ["-c", cmd], { user: "root" });
		await sh("/usr/lib/kw/net wait");
		await sh(`hostname ${this.name} && echo ${this.name} > /etc/hostname`);
		// Every box of the range resolves by name.
		const hosts = range.spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => `${n.ip}\t${b.name}`)).join("\n");
		await sh(`printf '%s\\n' ${shq(hosts)} >> /etc/hosts`);
		await this.installPackages(sh);
		if (this.spec.init) {
			// Detached into its own session so services it starts outlive the exec.
			const r = await sh(`setsid sh -c ${shq(this.spec.init)} </dev/null >/var/log/webrange-init.log 2>&1 & sleep 0.2`);
			if (r.exitCode) console.warn(`[${this.name}] init exited ${r.exitCode}:`, r.stderr);
		}
	}

	/**
	 * Fetch the box's Nix packages into the shared store (once per browser,
	 * when OPFS keeps them) and put their programs on PATH in the box.
	 */
	async installPackages(sh) {
		const specs = this.spec.packages ?? [];
		if (!specs.length) return;
		const store = range.store;
		const roots = await Promise.all(specs.map((p) => store.resolve(p)));
		await store.install(roots, ({ phase, done, total }) => {
			if (phase === "fetch") status(`${this.name}: Nix packages ${done}/${total}`);
		});
		for (const b of range.boxes.values()) b.vm?.refreshStore();
		// Programs go where every shell and exec() already look.
		const links = roots.map((r) => `for f in ${r}/bin/* ${r}/sbin/*; do [ -e "$f" ] && ln -sf "$f" /usr/local/bin/; done`).join("; ");
		const r = await sh(`sleep 1.1; mkdir -p /usr/local/bin; ${links}; true`);
		if (r.exitCode) throw new Error(`${this.name}: linking packages failed: ${r.stderr}`);
		this.installed = roots;
	}

	/** Open a new labelled terminal window on this box (a login shell on its own pty). */
	async openTerminal() {
		const w = new TermWindow(this);
		this.windows.push(w);
		await this.ready;
		await w.start();
		return w;
	}
}

const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

let zTop = 10;
class TermWindow {
	constructor(box) {
		this.box = box;
		const n = box.windows.length + 1;
		const el = document.createElement("section");
		el.className = "win";
		el.style.setProperty("--vm", box.color);
		el.innerHTML = `
			<header><span class="dot"></span><b class="vm"></b><span class="title"></span><span class="spacer"></span>
				<button class="new" title="New terminal on this box">+</button></header>
			<div class="term"></div>`;
		$(".vm", el).textContent = box.name;
		const ip = box.spec.nics?.[0]?.ip;
		$(".title", el).textContent = `Terminal ${n}${ip ? " · " + ip : ""}`;
		$(".new", el).onclick = () => box.openTerminal();
		el.style.left = `${24 + box.index * 520 + (n - 1) * 28}px`;
		el.style.top = `${70 + (n - 1) * 28}px`;
		el.addEventListener("pointerdown", () => (el.style.zIndex = ++zTop));
		dragBy($("header", el), el);
		$("#desktop").append(el);
		this.el = el;
		this.term = new Terminal({
			fontSize: 13,
			cursorBlink: true,
			theme: { background: "#101418", cursor: box.color },
			fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
		});
		this.fit = new FitAddon();
		this.term.loadAddon(this.fit);
		this.term.open($(".term", el));
		this.fit.fit();
		this.banner(`\x1b[2mbooting ${box.name}…\x1b[0m\r\n`);
		new ResizeObserver(() => {
			this.fit.fit();
			this.pty?.resize(this.term.cols, this.term.rows);
		}).observe($(".term", el));
	}

	banner(text) {
		this.term.write(text);
	}

	async start() {
		this.pty = await this.box.vm.spawn(undefined, undefined, { cols: this.term.cols, rows: this.term.rows });
		this.term.reset();
		this.term.onData((d) => this.pty.write(d));
		this.pty.output.pipeTo(new WritableStream({ write: (b) => this.term.write(b) })).catch(() => {});
		this.pty.ended.then(() => this.banner("\r\n\x1b[2m[session ended]\x1b[0m\r\n"));
		this.term.focus();
	}
}

function dragBy(handle, el) {
	handle.addEventListener("pointerdown", (e) => {
		if (e.target.closest("button")) return;
		const x0 = e.clientX - el.offsetLeft, y0 = e.clientY - el.offsetTop;
		const move = (ev) => {
			el.style.left = `${ev.clientX - x0}px`;
			el.style.top = `${Math.max(0, ev.clientY - y0)}px`;
		};
		handle.setPointerCapture(e.pointerId);
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", () => handle.removeEventListener("pointermove", move), { once: true });
	});
}

async function main() {
	const support = await checkSupport();
	if (!support.ok) {
		status(`This browser can't run unkernel: ${support.problems.join(", ")} (needs Chrome/Edge 137+, Firefox 153+ or Safari 27+).`);
		return;
	}
	let spec;
	try {
		spec = (await decodeRange(location.hash)) ?? DEFAULT_RANGE;
	} catch (e) {
		status(`Bad range in the URL (${e.message}); using the default range.`);
		spec = DEFAULT_RANGE;
	}
	range.spec = spec;
	range.store = await NixStore.open({ log: (m) => console.warn(m) });
	range.store.onMemoryPath = (p) => { for (const b of range.boxes.values()) b.vm?.addStorePath(p); };
	if (!location.hash) history.replaceState(null, "", "#" + (await encodeRange(spec)));
	$("#share").onclick = async () => {
		await navigator.clipboard.writeText(location.href);
		status("Range link copied.");
	};

	for (const n of spec.networks) range.switches.set(n.name, await VirtualSwitch.create(n));
	const boxes = spec.boxes.map((b, i) => new Box(b, i));
	for (const b of boxes) range.boxes.set(b.name, b);
	for (const b of boxes) await b.connect();
	for (const sw of range.switches.values()) await sw.ready();

	renderLegend(spec, boxes);
	status(`Booting ${boxes.length} boxes…`);
	for (const b of boxes) {
		b.ready = b.boot();
		b.openTerminal().catch((e) => b.windows[0]?.banner(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`));
	}
	const results = await Promise.allSettled(boxes.map((b) => b.ready));
	const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${boxes[i].name}: ${r.reason?.message ?? r.reason}`] : []));
	const st = range.store;
	const storeNote = st.mode === "opfs"
		? `Nix store in OPFS${st.persisted ? " (persistent)" : " (may be evicted under storage pressure)"}`
		: "Nix store in memory only (this browser gave no OPFS); packages download again next visit";
	status(failed.length ? `Some boxes failed: ${failed.join("; ")}` : `Range up: ${boxes.length} boxes on ${spec.networks.length} network(s). ${storeNote}.`);
	range.ready = true;
}

function renderLegend(spec, boxes) {
	const ul = $("#legend");
	for (const b of boxes) {
		const li = document.createElement("li");
		li.style.setProperty("--vm", b.color);
		const nic = b.spec.nics?.[0];
		li.textContent = `${b.name}${nic ? ` ${nic.ip} (${nic.net}, ${macStr(Uint8Array.from(boxMac(b.index).split(":"), (h) => parseInt(h, 16)))})` : ""}`;
		ul.append(li);
	}
}

main().catch((e) => {
	console.error(e);
	status(`Error: ${e.message}`);
});
