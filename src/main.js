// WebRange: boot every box of a range spec as an unkernel guest in this page,
// join them with virtual switches, and lay out the UI around them: the
// status sidebar (a tab per box), terminal windows (any number per box,
// each with tabs), right-click menus everywhere, and the Settings window
// that edits the range.

import { checkSupport } from "../vendor/unkernel/web.mjs";
import { NixStore } from "./nix-store.js";
import { ImageStore } from "./oci.js";
import { VirtualSwitch } from "./switch.js";
import { Box } from "./box.js";
import { validateRange } from "./range.js";
import { DEFAULT_CONFIG, configFromSpec, decodeConfig, encodeConfig, parseConfig } from "./config.js";
import { $, fill, h } from "./ui/dom.js";
import { Sidebar } from "./ui/sidebar.js";
import { TermWindow } from "./ui/term-window.js";
import { BrowserWindow } from "./ui/browser-window.js";
import { BrowseService } from "./browse/client.js";
import { Settings } from "./ui/settings.js";
import { CtfWindow } from "./ui/ctf-window.js";
import { ReadmeWindow } from "./ui/readme-window.js";
import { showMenu } from "./ui/menu.js";
import { pickFiles, showUpload } from "./ui/upload.js";
import { DEFAULT_HELPER, HelperLink, HostNet, usesHelper } from "./hostnet.js";
import { LocalDocker, getBackend } from "./local.js";
import { targetsOf } from "./ansible.js";
import { parseDocument } from "../vendor/deps/dist/deps.mjs";

const status = (msg, kind = "") => {
	const el = $("#status");
	el.textContent = msg;
	el.dataset.kind = kind;
};

/** The running range. window.webrange, for the console and tests. */
class App {
	constructor() {
		this.spec = null;
		/** The range config file (YAML text, comments kept): what the link carries. */
		this.config = null;
		this.store = null;
		this.switches = new Map();
		this.boxes = new Map();
		/** Open terminal windows, and each box's last focused one. */
		this.windows = new Set();
		this.lastWindow = new Map();
		/** Open web browser windows (browser-window.js), and the service that sends their requests from boxes. */
		this.browsers = new Set();
		this.browse = new BrowseService(this);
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
		let config, spec;
		try {
			config = (await decodeConfig(location.hash)) ?? DEFAULT_CONFIG;
			const { spec: s, problems } = parseConfig(config);
			const bad = problems.find((p) => p.severity === "error");
			if (bad) throw new Error(`line ${bad.line}: ${bad.message}`);
			spec = s;
		} catch (e) {
			status(`The range in this link is invalid (${e.message}); loaded the default range.`, "warn");
			config = DEFAULT_CONFIG;
			spec = parseConfig(config).spec;
		}
		this.store = await NixStore.open({ log: (m) => console.warn(m) });
		this.store.onMemoryPath = (p) => { for (const b of this.boxes.values()) b.vm?.addStorePath(p); };
		this.images = await ImageStore.open({ log: (m) => console.warn(m) });
		this.sidebar = new Sidebar($("#sidebar"), this);
		this.settings = new Settings(this);
		$("#settings").onclick = () => this.openSettings();
		$("#ctf").onclick = () => this.ctfWin?.toggle();
		$("#readme").onclick = () => this.readmeWin?.toggle();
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
			// Inside a GUI app (its surfaces and popups) the right button goes to the app, which draws its own menu.
			if (e.target.closest(".gbody") || (e.target.closest(".gui-layer") && !e.target.closest(".titlebar"))) return;
			for (let el = e.target; el; el = el.parentElement) {
				const items = typeof el.contextItems === "function" ? el.contextItems(e) : null;
				if (items) return void showMenu(items, e.clientX, e.clientY);
			}
		});
		// Files dropped where nothing takes them would replace the page with the file (and lose the range).
		// Terminals (ui/upload.js) and the config editor take theirs first.
		const files = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
		document.addEventListener("dragover", (e) => {
			if (!files(e) || e.defaultPrevented) return;
			e.preventDefault();
			e.dataTransfer.dropEffect = "none";
		});
		document.addEventListener("drop", (e) => files(e) && e.preventDefault());
		this.desktop.contextItems = () => this.desktopMenu();
		$("#bar").contextItems = () => this.desktopMenu();
		window.addEventListener("hashchange", async () => {
			const text = await decodeConfig(location.hash).catch(() => null);
			if (text == null || text === this.config) return;
			const { spec: next, problems } = parseConfig(text);
			if (next && !problems.some((p) => p.severity === "error")) this.restart(next, text);
		});
		await this.start(spec, config);
	}

	/** Boot a spec (and its config text; by default, the current one updated to match). */
	async start(spec, config = configFromSpec(spec, this.config)) {
		const gen = ++this.generation;
		this.ready = false;
		this.spec = validateRange(spec);
		this.config = config;
		await this.save();
		for (const n of spec.networks) this.switches.set(n.name, await VirtualSwitch.create(n));
		// Ansible: the boxes its playbook targets fetch Ansible and run their part at boot (box.js runAnsible).
		this.ansibleTargets = spec.ansible ? targetsOf(spec, yamlValue) : new Set();
		// Where container image boxes run: this browser, or Docker on the user's computer (local.js). A preference of this browser.
		this.backend = getBackend();
		const boxes = spec.boxes.map((b, i) => new Box(b, i, this));
		for (const b of boxes) this.boxes.set(b.name, b);
		for (const b of boxes) await b.connect();
		for (const sw of this.switches.values()) await sw.ready();
		// The local helper: for host LAN and port forwards when the config asks, and for boxes on this computer.
		const locals = boxes.filter((b) => b.local);
		if (usesHelper(spec) || locals.length) {
			this.helper = new HelperLink(spec.helper ?? DEFAULT_HELPER, () => {
				this.sidebar.renderHost();
				this.settings.renderHostStatus();
			});
		}
		if (locals.length) {
			this.local = new LocalDocker(this, this.helper);
			for (const b of locals) this.local.addBox(b);
		}
		if (usesHelper(spec)) {
			this.hostNet = new HostNet(this, () => {
				this.sidebar.renderHost();
				this.settings.renderHostStatus();
			});
			for (const sw of this.switches.values()) sw.hostNet = this.hostNet;
		}
		this.sidebar.renderHost();
		this.sidebar.setBoxes(boxes);
		this.sidebar.renderStore();
		this.renderTitle();
		for (const b of boxes) b.listeners.add(() => this.renderTitle());
		status(boxes.length ? `Booting ${boxes.length} box${boxes.length > 1 ? "es" : ""}…` : "No boxes: add some in Settings.");
		for (const b of boxes) b.start().catch(() => {});
		// CTF mode: the Challenges window, open from the start on the right; the terminals tile beside it.
		this.ctfWin?.destroy();
		this.ctfWin = spec.ctf ? new CtfWindow(this) : null;
		this.ctfWin?.listeners.add(() => this.renderCtf());
		this.ctfWin?.show();
		this.renderCtf();
		// The README (readme:): open from the start too, below the Challenges window when there is one.
		this.readmeWin?.destroy();
		this.readmeWin = null;
		this.setReadme(spec.readme);
		boxes.forEach((b, i) => this.newWindow(b, { geo: this.tileGeo(i) }));
		await Promise.allSettled(boxes.map((b) => b.ready));
		if (gen !== this.generation) return;
		const failed = boxes.filter((b) => b.state === "failed");
		status(failed.length ? `${failed.map((b) => b.name).join(", ")} failed to start; see the sidebar.` : "", failed.length ? "error" : "");
		this.ready = true;
	}

	/** The top bar's Challenges button: shown for a CTF range, with the score. */
	renderCtf() {
		const btn = $("#ctf");
		btn.hidden = !this.ctfWin;
		if (!this.ctfWin) return;
		btn.textContent = `Challenges · ${this.ctfWin.summary()}`;
		btn.classList.toggle("on", this.ctfWin.shown);
	}

	/** The README window for `text` (none when empty), and the top bar's README button. */
	setReadme(text) {
		const was = this.readmeWin;
		this.spec.readme = text || undefined;
		if (!text) {
			was?.destroy();
			this.readmeWin = null;
		} else if (was) {
			was.render();
		} else {
			const W = this.desktop.clientWidth || 1200, H = this.desktop.clientHeight || 700;
			let geo;
			const ctf = this.ctfWin?.shown && this.ctfWin.el;
			if (ctf) {
				// Share the Challenges window's column: it keeps the top half.
				const top = Math.max(240, Math.floor((H - 48) / 2));
				ctf.style.height = `${top}px`;
				geo = { x: ctf.offsetLeft, y: 16 + top + 16, w: ctf.offsetWidth, h: Math.max(200, H - top - 48) };
			} else {
				const w = Math.min(540, W - 32);
				geo = { x: Math.max(16, W - w - 16), y: 16, w, h: Math.min(720, H - 32) };
			}
			this.readmeWin = new ReadmeWindow(this, geo);
			this.readmeWin.listeners.add(() => this.renderReadme());
			this.readmeWin.show();
		}
		this.renderReadme();
	}

	/** The top bar's README button: shown when the range has a README. */
	renderReadme() {
		const btn = $("#readme");
		btn.hidden = !this.readmeWin;
		btn.classList.toggle("on", !!this.readmeWin?.shown);
	}

	/** Stop everything and boot `spec` instead (in this page; the Nix store stays). */
	async restart(spec, config) {
		this.generation++;
		for (const w of [...this.windows]) w.close();
		for (const w of [...this.browsers]) w.close();
		for (const b of this.boxes.values()) b.stop();
		this.builds?.stop();
		this.builds = null;
		this.hostNet?.stop();
		this.hostNet = null;
		this.local?.stop();
		this.local = null;
		this.helper?.stop();
		this.helper = null;
		this.windows.clear();
		this.lastWindow.clear();
		this.boxes.clear();
		this.switches.clear();
		fill(this.desktop);
		await this.start(spec, config);
	}

	/** Boot the running range's config again (Settings: a new backend for container boxes). */
	reboot() {
		const { spec } = parseConfig(this.config);
		return this.restart(spec, this.config);
	}

	/** Apply a draft that differs only in packages: install/remove in the running boxes. */
	async applyPackages(draft, config = configFromSpec(draft, this.config)) {
		const jobs = [];
		for (const bspec of draft.boxes) {
			const box = this.boxes.get(bspec.name);
			if (!box) continue;
			const want = new Set(bspec.packages ?? []);
			for (const p of [...box.packages.keys()]) if (!want.has(p)) jobs.push(box.removePackage(p));
			for (const p of want) if (!box.packages.has(p)) jobs.push(box.addPackage(p));
			if (bspec.packages) box.spec.packages = [...want]; // the config's order
			else delete box.spec.packages;
		}
		this.setReadme(draft.readme);
		// The jobs' saves are queued behind this one, so they all see the new config.
		this.config = config;
		await this.save();
		await Promise.allSettled(jobs);
	}

	/** Write the config into the URL fragment: the link is the range. Package changes made outside Settings land in it too. */
	save() {
		this.saving = (this.saving ?? Promise.resolve()).then(async () => {
			this.config = configFromSpec(this.spec, this.config);
			const frag = "#" + (await encodeConfig(this.config));
			if (location.hash !== frag) history.replaceState(null, "", frag);
		}).catch((e) => console.error("saving the range link:", e));
		return this.saving;
	}

	/** Where the i-th of the range's first windows goes: two columns, later rows cascade. */
	tileGeo(i) {
		let W = this.desktop.clientWidth || 1200;
		const H = this.desktop.clientHeight || 700;
		// Leave the Challenges and README windows their column, if there's room.
		const side = [this.ctfWin, this.readmeWin].find((w) => w?.shown)?.el;
		if (side && W - side.offsetWidth - 16 >= 2 * 380 + 48) W -= side.offsetWidth + 16;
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

	/**
	 * Pick files from the user's computer and upload them into the box
	 * (ui/upload.js): into its current terminal's directory, opening a
	 * terminal first if it has none.
	 */
	uploadTo(box) {
		pickFiles((files) => {
			const win = this.lastWindow.get(box) ?? this.newWindow(box);
			win.focus(false);
			showUpload(win, files);
		});
	}

	focusWindow(win) {
		this.lastWindow.set(win.box, win);
		for (const w of this.windows) w.el.classList.toggle("focused", w === win);
		for (const el of this.desktop.querySelectorAll(".win.gui.focused")) el.classList.remove("focused");
		this.settings?.blur();
	}

	/** A web browser window for a box (browser-window.js), at `url` or its start page. */
	newBrowser(box, url = null) {
		const W = this.desktop.clientWidth || 1200, H = this.desktop.clientHeight || 700;
		const n = this.browsers.size;
		const w = Math.min(820, W - 32), hh = Math.min(580, H - 32);
		const geo = { x: Math.min(48 + n * 28, Math.max(16, W - w - 16)), y: Math.min(32 + n * 28, Math.max(16, H - hh - 16)), w, h: hh };
		const win = new BrowserWindow(box, this, { url, geo });
		this.browsers.add(win);
		return win;
	}

	browserClosed(win) {
		this.browsers.delete(win);
	}

	/** A GUI app's window (gui.js) or a web browser window took focus. */
	focusGui(frame) {
		for (const el of this.desktop.querySelectorAll(".win.focused")) el.classList.toggle("focused", el === frame.el);
		frame.el.classList.add("focused");
		this.settings?.blur();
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
			{ label: "New Web Browser", action: () => this.newBrowser(box) },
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
			{ label: "New Web Browser", disabled: !boxes.length, items: boxes.map((b) => ({ label: b.name, color: b.color, action: () => this.newBrowser(b) })) },
			"-",
			{ label: "Tile Windows", disabled: !this.windows.size, action: () => this.tileWindows() },
			{ label: "Close All Windows", disabled: !this.windows.size, action: () => [...this.windows].forEach((w) => w.close()) },
			"-",
			this.ctfWin && { label: "Challenges", action: () => this.ctfWin.show() },
			this.readmeWin && { label: "README", action: () => this.readmeWin.show() },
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

/** A YAML document's value (throws on syntax errors). */
function yamlValue(text) {
	const doc = parseDocument(text);
	if (doc.errors.length) throw doc.errors[0];
	return doc.toJS();
}
