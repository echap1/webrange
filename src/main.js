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
import { canon, hostsLines, planChanges, validateRange } from "./range.js";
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
import { MobileShell } from "./ui/mobile.js";
import { pickFiles, showUpload } from "./ui/upload.js";
import { DEFAULT_HELPER, HelperLink, HostNet, usesHelper } from "./hostnet.js";
import { LocalDocker, getBackend, runsLocally } from "./local.js";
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
		// Phones: one window at a time, the sidebar as a drawer (ui/mobile.js).
		this.mobile = new MobileShell(this);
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
		this.linkHelper(usesHelper(spec) || locals.length > 0);
		if (locals.length) {
			this.local = new LocalDocker(this, this.helper);
			for (const b of locals) this.local.addBox(b);
		}
		if (usesHelper(spec)) this.startHostNet();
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
		// On a phone, the first box's terminal is the one in front.
		if (this.mobile.on) [...this.windows][0]?.focus(false);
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

	/**
	 * The local helper's link, when the range needs it (host LAN, forwards,
	 * boxes on this computer). A restart keeps the link it had (same
	 * address): the helper then takes the old range down before it makes
	 * the new one's networks, in order, on one connection.
	 */
	linkHelper(needed) {
		const url = this.spec.helper ?? DEFAULT_HELPER;
		if (this.helper && (!needed || this.helper.url !== url)) {
			this.helper.stop();
			this.helper = null;
		}
		if (!needed) return;
		const onChange = () => {
			this.sidebar.renderHost();
			this.settings.renderHostStatus();
		};
		if (this.helper) this.helper.onChange ??= onChange;
		else this.helper = new HelperLink(url, onChange);
	}

	startHostNet() {
		this.hostNet = new HostNet(this, () => {
			this.sidebar.renderHost();
			this.settings.renderHostStatus();
		});
		for (const sw of this.switches.values()) sw.hostNet = this.hostNet;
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
		// The helper's link stays for the next range (start: linkHelper), so its d.down comes before the new d.up.
		if (this.helper) Object.assign(this.helper, { onChange: null, onAccept: null, onListen: null, onUp: null });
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

	/** What a box's running instance depends on beyond the spec's text (range.js boxFingerprint): where it runs, its Ansible play. */
	boxExtra(spec, name, targets = spec.ansible ? targetsOf(spec, yamlValue) : new Set()) {
		const b = spec.boxes.find((x) => x.name === name);
		return { local: runsLocally(b, this.backend, targets), ansible: targets.has(name) ? spec.ansible : null };
	}

	/**
	 * What applying `draft` to the running range does (Settings shows it):
	 * { full } when the whole range restarts, else { restart, added,
	 * removed: [names], netsChanged, hostsChanged }. A box restarts when what
	 * it was made from changed (range.js planChanges), and so does every box
	 * on a network that must be made again: its subnet changed, it has no
	 * spare switch port left for the boxes that join it, or its Docker side
	 * no longer fits (local.js netStale).
	 */
	planApply(draft) {
		if (!this.spec) return { full: "no range is running" };
		let plan;
		try {
			const t0 = this.spec.ansible ? targetsOf(this.spec, yamlValue) : new Set();
			const t1 = draft.ansible ? targetsOf(draft, yamlValue) : new Set();
			plan = planChanges(this.spec, draft, (spec, name) => this.boxExtra(spec, name, spec === draft ? t1 : t0));
		} catch (e) {
			return { full: e.message };
		}
		if (plan.full) return plan;
		const restart = plan.restart;
		const onNet = (spec, net) => spec.boxes.filter((b) => (b.nics ?? []).some((c) => c.net === net)).map((b) => b.name);
		const rebuild = new Set(plan.netsChanged);
		const t1 = draft.ansible ? targetsOf(draft, yamlValue) : new Set();
		for (;;) {
			const before = restart.size + rebuild.size;
			for (const n of rebuild) for (const name of onNet(draft, n)) if (this.boxes.has(name)) restart.add(name);
			for (const n of draft.networks) {
				if (rebuild.has(n.name)) continue;
				const sw = this.switches.get(n.name);
				if (!sw) continue;
				// Ports the boxes that go give back, against those the boxes that come take.
				const going = [...this.boxes.values()].filter((b) => restart.has(b.name) || plan.removed.includes(b.name));
				const back = going.reduce((k, b) => k + b.nics.filter((c) => c.net === n.name).length, 0);
				const want = draft.boxes.filter((b) => restart.has(b.name) || plan.added.includes(b.name))
					.reduce((k, b) => k + (b.nics ?? []).filter((c) => c.net === n.name).length, 0);
				if (want > sw.free + back) rebuild.add(n.name);
				// A box on your computer needs the network's Docker side as it is.
				if (this.local?.netStale(n.name, draft) && draft.boxes.some((b) => (b.nics ?? []).some((c) => c.net === n.name) && runsLocally(b, this.backend, t1)))
					for (const b of this.local.boxes.values()) if (b.nics.some((c) => c.net === n.name)) restart.add(b.name);
			}
			if (restart.size + rebuild.size === before) break;
		}
		return { ...plan, restart, netsChanged: rebuild };
	}

	/**
	 * Apply a Settings draft to the running range, restarting only what has
	 * to (planApply): boxes that changed restart, new ones start, removed
	 * ones stop, and the rest keep running, with their packages, hosts file,
	 * host LAN rules and the README brought up to date in place. Anything
	 * planApply can't do piecemeal restarts the whole range.
	 */
	async apply(draft, config = configFromSpec(draft, this.config)) {
		const plan = this.planApply(draft);
		if (plan.full) return this.restart(draft, config);
		validateRange(draft);
		this.ready = false;
		try {
			await this.applyPlan(plan, draft, config);
		} finally {
			this.ready = true;
		}
	}

	async applyPlan(plan, draft, config) {
		const before = this.spec;
		const going = [...plan.restart, ...plan.removed].map((n) => this.boxes.get(n)).filter(Boolean);
		// Where the restarted boxes' windows were, for their new ones.
		const geos = new Map();
		for (const b of going) {
			for (const w of [...this.windows].filter((w) => w.box === b)) {
				if (!geos.has(b.name)) geos.set(b.name, { x: w.el.offsetLeft, y: w.el.offsetTop, w: w.el.offsetWidth, h: w.el.offsetHeight });
				w.close();
			}
			for (const w of [...this.browsers].filter((w) => w.box === b)) w.close();
			this.local?.removeBox(b);
			b.stop();
			b.unplug();
			this.boxes.delete(b.name);
		}
		this.spec = draft;
		this.config = config;
		this.ansibleTargets = draft.ansible ? targetsOf(draft, yamlValue) : new Set();
		// Networks: gone ones and ones made again leave; new ones (and the remade) get a switch.
		for (const name of [...this.switches.keys()]) if (plan.netsChanged.has(name) || !draft.networks.some((n) => n.name === name)) this.switches.delete(name);
		const fresh = [];
		for (const n of draft.networks) {
			if (this.switches.has(n.name)) continue;
			const sw = await VirtualSwitch.create(n);
			this.switches.set(n.name, sw);
			fresh.push(sw);
		}
		// Boxes that stay: the new spec, and their packages as it lists them.
		const jobs = [];
		const indexes = new Set([...this.boxes.values()].map((b) => b.index));
		const oldIndex = new Map(going.map((b) => [b.name, b.index]));
		const boxes = [];
		for (const [i, bspec] of draft.boxes.entries()) {
			let box = this.boxes.get(bspec.name);
			if (box) {
				jobs.push(...this.syncPackages(box, bspec));
				box.spec = bspec;
				box.color = bspec.color ?? "#868e96";
			} else {
				// A new box keeps its old MAC (its index) when it had one, else takes the first free index.
				let idx = oldIndex.get(bspec.name);
				if (idx == null || indexes.has(idx)) for (idx = i; indexes.has(idx); idx++);
				indexes.add(idx);
				box = new Box(bspec, idx, this);
				box.isNew = true;
			}
			boxes.push(box);
		}
		this.boxes = new Map(boxes.map((b) => [b.name, b]));
		const added = boxes.filter((b) => b.isNew);
		for (const b of added) await b.connect();
		for (const sw of fresh) await sw.ready();
		// The helper: for host LAN and forwards, and boxes on this computer.
		const locals = added.filter((b) => b.local);
		const needsLocal = locals.length > 0 || (this.local?.boxes.size ?? 0) > 0;
		this.linkHelper(usesHelper(draft) || needsLocal);
		if (!needsLocal && this.local) {
			this.local.stop();
			this.local = null;
		}
		if (locals.length) {
			this.local ??= new LocalDocker(this, this.helper);
			for (const b of locals) this.local.addBox(b);
		}
		// Networks that went from Docker go now; new ones come when their first box asks (local.js up).
		if (this.local?.upPromise) this.local.up().catch(() => {});
		if (usesHelper(draft)) {
			if (this.hostNet) this.hostNet.reconfigure(draft);
			else this.startHostNet();
			for (const sw of this.switches.values()) sw.hostNet = this.hostNet;
		} else if (this.hostNet) {
			this.hostNet.stop();
			this.hostNet = null;
			if (this.helper) Object.assign(this.helper, { onChange: null, onAccept: null, onListen: null, onUp: null });
			this.linkHelper(needsLocal);
			for (const sw of this.switches.values()) sw.hostNet = null;
		}
		// Boxes that kept running: the range's names as they are now.
		if (plan.hostsChanged) {
			const was = hostsLines(before), now = hostsLines(draft);
			for (const b of boxes) if (!b.isNew) jobs.push(b.updateHosts(was, now));
		}
		this.sidebar.renderHost();
		this.sidebar.setBoxes(boxes);
		this.sidebar.renderStore();
		for (const b of added) b.listeners.add(() => this.renderTitle());
		this.renderTitle();
		if (canon(before.ctf) !== canon(draft.ctf)) {
			this.ctfWin?.destroy();
			this.ctfWin = draft.ctf ? new CtfWindow(this) : null;
			this.ctfWin?.listeners.add(() => this.renderCtf());
			this.ctfWin?.show();
			this.renderCtf();
		}
		this.setReadme(draft.readme);
		const n = added.length;
		if (n) status(`Starting ${added.map((b) => b.name).join(", ")}…`);
		for (const b of added) {
			delete b.isNew;
			b.start().catch(() => {});
			this.newWindow(b, { geo: geos.get(b.name) ?? null });
		}
		await this.save();
		await Promise.allSettled([...jobs, ...added.map((b) => b.ready)]);
		const failed = added.filter((b) => b.state === "failed");
		if (n) status(failed.length ? `${failed.map((b) => b.name).join(", ")} failed to start; see the sidebar.` : "", failed.length ? "error" : "");
	}

	/** A running box's packages to match `bspec`'s: jobs installing and removing them. */
	syncPackages(box, bspec) {
		const jobs = [];
		const want = new Set(bspec.packages ?? []);
		for (const p of [...box.packages.keys()]) if (!want.has(p) && !box.packages.get(p)?.auto) jobs.push(box.removePackage(p));
		for (const p of want) if (!box.packages.has(p)) jobs.push(box.addPackage(p));
		return jobs;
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
