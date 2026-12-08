// WebRange: boot every box of a range spec as an unkernel guest in this page,
// join them with virtual switches, and lay out the UI around them: the
// status sidebar (a tab per box), one window per box with terminal tabs,
// and the Settings dialog that edits the range.

import { checkSupport } from "../vendor/unkernel/web.mjs";
import { NixStore } from "./nix-store.js";
import { VirtualSwitch } from "./switch.js";
import { Box } from "./box.js";
import { DEFAULT_RANGE, decodeRange, encodeRange, validateRange } from "./range.js";
import { $, fill, h } from "./ui/dom.js";
import { Sidebar } from "./ui/sidebar.js";
import { BoxWindow } from "./ui/box-window.js";
import { Settings } from "./ui/settings.js";

const status = (msg, kind = "") => {
	const el = $("#status");
	el.textContent = msg;
	el.dataset.kind = kind;
};

/** The running range. window.webrange, for the console and tests. */
class App {
	constructor() {
		this.spec = null;
		this.store = null;
		this.switches = new Map();
		this.boxes = new Map();
		this.windows = new Map();
		this.generation = 0;
		this.ready = false;
	}

	async init() {
		const support = await checkSupport();
		if (!support.ok) {
			status(`This browser can't run unkernel: ${support.problems.join(", ")}. Use Chrome/Edge 137+, Firefox 153+ or Safari 27+.`, "error");
			return;
		}
		let spec;
		try {
			spec = (await decodeRange(location.hash)) ?? structuredClone(DEFAULT_RANGE);
		} catch (e) {
			status(`The range in this link is invalid (${e.message}); loaded the default range.`, "warn");
			spec = structuredClone(DEFAULT_RANGE);
		}
		this.store = await NixStore.open({ log: (m) => console.warn(m) });
		this.store.onMemoryPath = (p) => { for (const b of this.boxes.values()) b.vm?.addStorePath(p); };
		this.sidebar = new Sidebar($("#sidebar"), this);
		this.settings = new Settings(this);
		$("#settings").onclick = () => this.openSettings();
		$("#share").onclick = async () => {
			await this.save();
			await navigator.clipboard.writeText(location.href).then(
				() => flash($("#share"), "Copied"),
				() => prompt("Copy this range link:", location.href),
			);
		};
		window.addEventListener("hashchange", async () => {
			const next = await decodeRange(location.hash).catch(() => null);
			if (next && JSON.stringify(next) !== JSON.stringify(this.spec)) this.restart(next);
		});
		await this.start(spec);
	}

	/** Boot a spec: networks, then boxes, then a window per box. */
	async start(spec) {
		const gen = ++this.generation;
		this.ready = false;
		this.spec = validateRange(spec);
		await this.save();
		for (const n of spec.networks) this.switches.set(n.name, await VirtualSwitch.create(n));
		const boxes = spec.boxes.map((b, i) => new Box(b, i, this));
		for (const b of boxes) this.boxes.set(b.name, b);
		for (const b of boxes) await b.connect();
		for (const sw of this.switches.values()) await sw.ready();
		this.sidebar.setBoxes(boxes);
		this.sidebar.renderStore();
		this.renderTitle();
		for (const b of boxes) b.listeners.add(() => this.renderTitle());
		status(boxes.length ? `Booting ${boxes.length} box${boxes.length > 1 ? "es" : ""}…` : "No boxes: add some in Settings.");
		for (const b of boxes) {
			b.start().catch(() => {});
			this.openWindow(b);
		}
		await Promise.allSettled(boxes.map((b) => b.ready));
		if (gen !== this.generation) return;
		const failed = boxes.filter((b) => b.state === "failed");
		status(failed.length ? `${failed.map((b) => b.name).join(", ")} failed to start; see the sidebar.` : "", failed.length ? "error" : "");
		this.ready = true;
	}

	/** Stop everything and boot `spec` instead (in this page; the Nix store stays). */
	async restart(spec) {
		this.generation++;
		for (const w of [...this.windows.values()]) w.close();
		for (const b of this.boxes.values()) b.stop();
		this.windows.clear();
		this.boxes.clear();
		this.switches.clear();
		fill($("#desktop"), );
		await this.start(spec);
	}

	/** Apply a draft that differs only in packages: install/remove in the running boxes. */
	async applyPackages(draft) {
		const jobs = [];
		for (const bspec of draft.boxes) {
			const box = this.boxes.get(bspec.name);
			if (!box) continue;
			const want = new Set(bspec.packages ?? []);
			for (const p of [...box.packages.keys()]) if (!want.has(p)) jobs.push(box.removePackage(p));
			for (const p of want) if (!box.packages.has(p)) jobs.push(box.addPackage(p));
		}
		await Promise.allSettled(jobs);
	}

	/** Write the spec into the URL fragment: the link is the range. */
	async save() {
		const frag = "#" + (await encodeRange(this.spec));
		if (location.hash !== frag) history.replaceState(null, "", frag);
	}

	/** Show (or create) a box's window; with no terminal open, open one. */
	openWindow(box) {
		let w = this.windows.get(box);
		if (!w) {
			w = new BoxWindow(box, $("#desktop"), { onClose: () => this.windows.delete(box) });
			this.windows.set(box, w);
		}
		w.raise();
		if (!w.tabs.length) w.addTab();
		return w;
	}

	openSettings(boxName = null, section = "boxes") {
		this.settings.open(boxName, section);
	}

	onStoreChanged() {
		this.sidebar.renderStore();
	}

	renderTitle() {
		const all = [...this.boxes.values()];
		const run = all.filter((b) => b.state === "running").length;
		fill($("#summary"), 
			h("span", {}, `${all.length} box${all.length === 1 ? "" : "es"}`),
			h("span", {}, `${run} running`),
			h("span", {}, `${this.spec.networks.length} network${this.spec.networks.length === 1 ? "" : "s"}`),
		);
	}
}

function flash(btn, text) {
	const old = btn.textContent;
	btn.textContent = text;
	setTimeout(() => (btn.textContent = old), 1200);
}

const app = new App();
window.webrange = app;
app.init().catch((e) => {
	console.error(e);
	status(`Error: ${e.message}`, "error");
});
