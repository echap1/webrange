// WebRange: boot every box of a range spec as an unkernel guest in this page,
// join them with virtual switches, and lay out the UI around them: the
// status sidebar (a tab per box), terminal windows (any number per box,
// each with tabs), right-click menus everywhere, and the Settings dialog
// that edits the range.

import { checkSupport } from "../vendor/unkernel/web.mjs";
import { NixStore } from "./nix-store.js";
import { VirtualSwitch } from "./switch.js";
import { Box } from "./box.js";
import { DEFAULT_RANGE, decodeRange, encodeRange, validateRange } from "./range.js";
import { $, fill, h } from "./ui/dom.js";
import { Sidebar } from "./ui/sidebar.js";
import { TermWindow } from "./ui/term-window.js";
import { Settings } from "./ui/settings.js";
import { showMenu } from "./ui/menu.js";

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
		/** Open terminal windows, and each box's last focused one. */
		this.windows = new Set();
		this.lastWindow = new Map();
		this.desktop = $("#desktop");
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
		// Right-click: the nearest element with menu items (el.contextItems(e) -> items or null) gets its menu;
		// text fields keep the browser's own.
		document.addEventListener("contextmenu", (e) => {
			if (e.target.closest("input, textarea, select, [contenteditable=true], .cm-editor")) return;
			e.preventDefault();
			for (let el = e.target; el; el = el.parentElement) {
				const items = typeof el.contextItems === "function" ? el.contextItems(e) : null;
				if (items) return void showMenu(items, e.clientX, e.clientY);
			}
		});
		this.desktop.contextItems = () => this.desktopMenu();
		$("#bar").contextItems = () => this.desktopMenu();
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
		for (const b of boxes) b.start().catch(() => {});
		boxes.forEach((b, i) => this.newWindow(b, { geo: this.tileGeo(i) }));
		await Promise.allSettled(boxes.map((b) => b.ready));
		if (gen !== this.generation) return;
		const failed = boxes.filter((b) => b.state === "failed");
		status(failed.length ? `${failed.map((b) => b.name).join(", ")} failed to start; see the sidebar.` : "", failed.length ? "error" : "");
		this.ready = true;
	}

	/** Stop everything and boot `spec` instead (in this page; the Nix store stays). */
	async restart(spec) {
		this.generation++;
		for (const w of [...this.windows]) w.close();
		for (const b of this.boxes.values()) b.stop();
		this.windows.clear();
		this.lastWindow.clear();
		this.boxes.clear();
		this.switches.clear();
		fill(this.desktop);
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

	/** Where the i-th of the range's first windows goes: two columns, later rows cascade. */
	tileGeo(i) {
		const W = this.desktop.clientWidth || 1200, H = this.desktop.clientHeight || 700;
		const w = Math.max(380, Math.min(720, Math.floor((W - 48) / 2)));
		const hgt = Math.max(260, Math.min(460, Math.floor((H - 48) / 2)));
		const col = i % 2, row = Math.floor(i / 2), extra = row > 1 ? (row - 1) * 30 : 0;
		return { x: 16 + col * (w + 16) + extra, y: 16 + Math.min(row, 1) * (hgt + 16) + extra, w, h: hgt };
	}

	/** A new terminal window for a box, with a new shell (or `adopt`: a tab moved from another window). */
	newWindow(box, { adopt = null, geo = null } = {}) {
		if (!geo) {
			// Cascade from the box's current window, else from the top left.
			const from = this.lastWindow.get(box) ?? [...this.windows].at(-1);
			const r = from?.el;
			const W = this.desktop.clientWidth || 1200, H = this.desktop.clientHeight || 700;
			const w = r ? r.offsetWidth : Math.min(720, W - 32), hh = r ? r.offsetHeight : Math.min(460, H - 32);
			let x = r ? r.offsetLeft + 28 : 16, y = r ? r.offsetTop + 28 : 16;
			if (x + w > W) x = 16;
			if (y + hh > H) y = 16;
			geo = { x, y, w, h: hh };
		}
		if (adopt) adopt.win?.detach(adopt);
		const win = new TermWindow(box, this, geo);
		this.windows.add(win);
		win.addTab(adopt);
		win.focus();
		return win;
	}

	/** A new terminal for a box: a tab in its current window, else a new window. */
	newTab(box) {
		const w = this.lastWindow.get(box);
		if (!w) return this.newWindow(box);
		w.addTab();
		w.focus();
		return w;
	}

	focusWindow(win) {
		this.lastWindow.set(win.box, win);
		for (const w of this.windows) w.el.classList.toggle("focused", w === win);
	}

	windowClosed(win) {
		this.windows.delete(win);
		if (this.lastWindow.get(win.box) === win) {
			const other = [...this.windows].reverse().find((w) => w.box === win.box);
			if (other) this.lastWindow.set(win.box, other);
			else this.lastWindow.delete(win.box);
		}
	}

	/** Lay every window out again in the starting grid. */
	tileWindows() {
		[...this.windows].forEach((w, i) => {
			const g = this.tileGeo(i);
			w.el.classList.remove("max");
			Object.assign(w.el.style, { left: `${g.x}px`, top: `${g.y}px`, width: `${g.w}px`, height: `${g.h}px` });
		});
	}

	/** A box's menu: in the sidebar, a window's Box menu and the desktop's. */
	boxMenu(box, win = null) {
		const copy = (t) => navigator.clipboard.writeText(t).catch(() => {});
		return [
			{ label: "New Window", action: () => this.newWindow(box) },
			{ label: win ? "New Tab" : "New Tab in Current Window", disabled: !win && !this.lastWindow.get(box), action: () => (win ? win.addTab() : this.newTab(box)) },
			"-",
			...(box.spec.nics ?? []).map((n, i) => ({ label: `Copy ${n.ip} (eth${i}, ${n.net})`, action: () => copy(n.ip) })),
			!(box.spec.nics ?? []).length && { label: "No network", disabled: true },
			"-",
			{ label: "Show Status", action: () => this.sidebar.select(box) },
			{ label: "Configure Box…", action: () => this.openSettings(box.name) },
		];
	}

	desktopMenu() {
		const boxes = [...this.boxes.values()];
		return [
			{ label: "New Window", disabled: !boxes.length, items: boxes.map((b) => ({ label: b.name, color: b.color, action: () => this.newWindow(b) })) },
			"-",
			{ label: "Tile Windows", disabled: !this.windows.size, action: () => this.tileWindows() },
			{ label: "Close All Windows", disabled: !this.windows.size, action: () => [...this.windows].forEach((w) => w.close()) },
			"-",
			{ label: "Copy Range Link", action: () => $("#share").click() },
			{ label: "Settings…", action: () => this.openSettings() },
		];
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
