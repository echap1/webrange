// Web browser windows: pages as one box would load them, drawn by this
// browser. Each tab is an iframe on a view URL (src/browse/sw.js), so every
// request a page makes goes out from the box's own network stack
// (src/browse/client.js); nothing needs a browser running in the box.
//
// The frame is on the view origin, so the window can't look inside it: the
// view runtime in each page (src/browse/runtime.js) reports its address and
// title, keeps its navigations in the view, passes on the window's keys and
// finds text for the find bar; pages without one (not HTML) are located by
// client.js as they load. Each tab keeps its own back/forward list (of
// target URLs) and moves through it with location.replace(), so frames
// never add entries to the WebRange tab's history.
//
// Besides pages, a tab can show view-source:URL (fetched from the box
// again, as a browser does), about:history and about:downloads (the box's
// history, kept by client.js in localStorage), and the start page.

import { $, dragBy, h, mb, raise } from "./dom.js";
import { showMenu } from "./menu.js";

const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const ZOOM_KEY = "webrange-browse-zoom-v1";
/** "box|origin" -> zoom factor (not 1), kept like a browser's per-site zoom. */
const zooms = (() => {
	try {
		return new Map(Object.entries(JSON.parse(localStorage.getItem(ZOOM_KEY) ?? "{}")));
	} catch {
		return new Map();
	}
})();
const SOURCE = "view-source:";
/** replaceChildren, skipping null/false and flattening lists (as h() does). */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false && k !== ""));
const SPECIAL = new Set(["about:history", "about:downloads"]);

const originOf = (entry) => {
	try {
		const u = new URL(entry.startsWith(SOURCE) ? entry.slice(SOURCE.length) : entry);
		return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
	} catch {
		return null;
	}
};

export class BrowserWindow {
	/**
	 * @param {import("../box.js").Box} box
	 * @param {object} app  the range (browse, boxes, desktop, focusGui(), browserClosed())
	 * @param {{ url?: string, geo?: { x?: number, y?: number, w?: number, h?: number } }} [opts]
	 */
	constructor(box, app, { url = null, geo = {} } = {}) {
		this.box = box;
		this.app = app;
		this.closed = false;
		/** @type {BrowserTab[]} */
		this.tabs = [];
		this.active = null;
		this.onMessage = (e) => this.tabs.find((t) => t.frame.contentWindow === e.source)?.message(e);
		window.addEventListener("message", this.onMessage);
		this.offHistory = this.browse.history.onChange(() => {
			for (const t of this.tabs) if (SPECIAL.has(t.current)) t.renderPanel();
		});

		this.titleEl = h("span", { className: "title" }, "New tab");
		this.tabStrip = h("div", { className: "tabs", role: "tablist" });
		this.suggest = h("datalist", { id: `webrange-browse-${Math.random().toString(36).slice(2)}` });
		this.url = h("input", { className: "addr", type: "text", spellcheck: false, autocomplete: "off", list: this.suggest.id,
			placeholder: "Address, as the box would type it: 10.10.0.20, target:8080/admin",
			"aria-label": "Address",
			onkeydown: (e) => {
				if (e.key === "Enter") {
					this.active?.go(this.url.value);
					this.url.blur();
				} else if (e.key === "Escape") this.showUrl();
				else return;
				e.preventDefault();
			},
			onfocus: () => {
				this.url.select();
				this.fillSuggestions();
			},
		});
		this.backBtn = h("button", { className: "nav", title: "Back (Alt+Left)", "aria-label": "Back", onclick: () => this.active?.step(-1) }, "←");
		this.fwdBtn = h("button", { className: "nav", title: "Forward (Alt+Right)", "aria-label": "Forward", onclick: () => this.active?.step(1) }, "→");
		this.reloadBtn = h("button", { className: "nav", title: "Reload (F5)", "aria-label": "Reload", onclick: () => this.active?.reload() }, "⟳");
		this.lock = h("span", { className: "lock", hidden: true });
		this.zoomBtn = h("button", { className: "zoom", hidden: true, title: "Reset zoom (Ctrl+0)", onclick: () => this.zoom(0) });
		this.menuBtn = h("button", { className: "nav more", title: "Menu", "aria-label": "Menu", onclick: () => {
			const r = this.menuBtn.getBoundingClientRect();
			showMenu(this.menu(), r.right - 220, r.bottom + 2);
		} }, "⋮");

		this.findInput = h("input", { type: "search", placeholder: "Find in page", "aria-label": "Find in page",
			oninput: () => this.active?.find(this.findInput.value, false, true),
			onkeydown: (e) => {
				if (e.key === "Enter") this.findNext(e.shiftKey);
				else if (e.key === "Escape") this.hideFind();
				else return;
				e.preventDefault();
			},
		});
		this.findCount = h("span", { className: "count" });
		this.findBar = h("div", { className: "findbar", hidden: true },
			this.findInput, this.findCount,
			h("button", { title: "Previous match (Shift+Enter)", "aria-label": "Previous match", onclick: () => this.findNext(true) }, "↑"),
			h("button", { title: "Next match (Enter)", "aria-label": "Next match", onclick: () => this.findNext(false) }, "↓"),
			h("button", { className: "x", title: "Close (Escape)", "aria-label": "Close find bar", onclick: () => this.hideFind() }, "×"),
		);
		this.status = h("div", { className: "bstatus", hidden: true });
		this.body = h("div", { className: "bbody" }, this.status);

		this.el = h("section", { className: "win browser", style: { "--vm": box.color }, dataset: { box: box.name } },
			h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
				h("span", { className: "label" }, h("span", { className: "dot" }), box.name),
				this.titleEl,
				h("span", { className: "ctls" },
					h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" })),
					h("button", { className: "ctl close", title: "Close window", "aria-label": "Close window", onclick: () => this.close() }, h("i", { className: "ico close" })),
				),
			),
			h("nav", { className: "tabbar" },
				this.tabStrip,
				h("button", { className: "newtab", title: "New tab (Ctrl+Shift+T)", "aria-label": "New tab", onclick: () => this.addTab() }, "+"),
			),
			h("nav", { className: "urlbar" },
				this.backBtn, this.fwdBtn, this.reloadBtn,
				h("span", { className: "from", title: `Requests go out from ${box.name}, over its own network` }, `from ${box.name}`),
				this.lock,
				this.url,
				this.suggest,
				this.zoomBtn,
				this.menuBtn,
			),
			this.findBar,
			this.body,
		);
		this.el.contextItems = (e) => (e.target.closest(".titlebar, .tabbar, .urlbar") ? this.menu() : null);
		const W = geo.w ?? 760, H = geo.h ?? 540;
		Object.assign(this.el.style, { width: `${W}px`, height: `${H}px`, left: `${geo.x ?? 40}px`, top: `${geo.y ?? 40}px` });
		this.el.addEventListener("pointerdown", () => this.focus(), true);
		this.el.addEventListener("focusin", () => this.focus());
		this.el.addEventListener("keydown", (e) => this.onKey(e));
		dragBy($(".titlebar", this.el), this.el);
		app.desktop.append(this.el);
		this.focus();
		this.addTab(url);
	}

	get browse() {
		return this.app.browse;
	}

	focus() {
		raise(this.el);
		this.app.focusGui(this);
	}

	toggleMax() {
		this.el.classList.toggle("max");
	}

	// --- tabs --------------------------------------------------------------

	/** A new tab at `url` (or its start page), in front unless `background`. */
	addTab(url = null, { background = false, after = null } = {}) {
		const tab = new BrowserTab(this);
		const i = after ? this.tabs.indexOf(after) + 1 : this.tabs.length;
		this.tabs.splice(i, 0, tab);
		this.tabStrip.insertBefore(tab.tabEl, this.tabStrip.children[i] ?? null);
		this.body.insertBefore(tab.pane, this.status);
		if (!background || !this.active) this.select(tab);
		else tab.show(false);
		if (url) tab.go(url);
		else tab.showStart();
		return tab;
	}

	select(tab) {
		this.active = tab;
		this.el.dataset.tab = tab?.frame.name ?? "";
		for (const t of this.tabs) t.show(t === tab);
		if (!this.findBar.hidden) {
			this.findCount.textContent = "";
			if (this.findInput.value) tab?.find(this.findInput.value, false, true);
		}
		this.render();
		tab?.tabEl.scrollIntoView({ block: "nearest", inline: "nearest" });
		if (tab && !tab.panel.hidden && this.el.contains(document.activeElement)) tab.panel.focus({ preventScroll: true });
	}

	closeTab(tab) {
		const i = this.tabs.indexOf(tab);
		if (i < 0) return;
		this.tabs.splice(i, 1);
		tab.dispose();
		if (!this.tabs.length) return this.close();
		if (this.active === tab) this.select(this.tabs[Math.min(i, this.tabs.length - 1)]);
	}

	tabMenu(tab) {
		const i = this.tabs.indexOf(tab);
		return [
			{ label: "Reload", disabled: !tab.current, action: () => tab.reload() },
			{ label: "Duplicate", disabled: !tab.current, action: () => this.addTab(tab.current, { after: tab }) },
			{ label: "Move Tab Left", disabled: i <= 0, action: () => this.moveTab(tab, -1) },
			{ label: "Move Tab Right", disabled: i >= this.tabs.length - 1, action: () => this.moveTab(tab, 1) },
			"-",
			{ label: "Close Other Tabs", disabled: this.tabs.length < 2, action: () => this.tabs.filter((t) => t !== tab).forEach((t) => this.closeTab(t)) },
			{ label: "Close Tab", shortcut: "Ctrl+Shift+W", action: () => this.closeTab(tab) },
		];
	}

	moveTab(tab, d) {
		const i = this.tabs.indexOf(tab), j = i + d;
		if (i < 0 || j < 0 || j >= this.tabs.length) return;
		this.tabs.splice(i, 1);
		this.tabs.splice(j, 0, tab);
		this.tabStrip.insertBefore(tab.tabEl, this.tabs[j + 1]?.tabEl ?? null);
	}

	// --- the chrome, for the tab in front ------------------------------------

	/** Bring the address bar, buttons, padlock, zoom and title in line with the tab in front (or `tab`, if it is). */
	render(tab = this.active) {
		if (!tab || tab !== this.active) return;
		if (document.activeElement !== this.url) this.url.value = tab.current ?? "";
		this.backBtn.disabled = tab.at <= 0;
		this.fwdBtn.disabled = tab.at >= tab.history.length - 1;
		this.reloadBtn.disabled = !tab.current;
		this.titleEl.textContent = tab.title;
		this.renderLock(tab);
		const z = tab.zoomLevel();
		this.zoomBtn.hidden = z === 1;
		this.zoomBtn.textContent = `${Math.round(z * 100)}%`;
		this.setStatus(tab.statusText);
	}

	renderLock(tab) {
		let u = null;
		try { u = tab.page && new URL(tab.page); } catch {}
		this.lock.hidden = u?.protocol !== "https:";
		if (this.lock.hidden) return;
		const [version, cipher, verified, subject] = (tab.tlsInfo.get(u.origin) ?? "").split("|");
		const ok = verified === "verified";
		this.lock.className = `lock ${ok ? "ok" : "warn"}`;
		this.lock.textContent = ok ? "🔒" : "⚠";
		this.lock.title = version
			? `${version}, ${cipher}\nCertificate: ${subject || "(no subject)"}\n${ok ? "Verified against the box's CA certificates" : "Not verified by the box's CA certificates (self-signed or unknown issuer): shown anyway, as in a range"}`
			: "Encrypted (TLS from the box)";
		this.lock.setAttribute("aria-label", ok ? "Secure connection" : "Certificate not verified");
	}

	showUrl() {
		this.url.value = this.active?.current ?? "";
		this.url.blur();
	}

	setStatus(text) {
		this.status.hidden = !text;
		this.status.textContent = text ?? "";
	}

	/** The address bar's suggestions: this box's history. */
	fillSuggestions() {
		const seen = new Set();
		const opts = [];
		for (const v of this.browse.history.visits(this.box.name)) {
			if (seen.has(v.url)) continue;
			seen.add(v.url);
			opts.push(h("option", { value: v.url }, v.title || ""));
			if (opts.length >= 50) break;
		}
		this.suggest.replaceChildren(...opts);
	}

	menu() {
		const tab = this.active;
		const z = tab?.zoomLevel() ?? 1;
		return [
			{ label: "New Tab", shortcut: "Ctrl+Shift+T", action: () => this.addTab() },
			{ label: "New Window", action: () => this.app.newBrowser?.(this.box) },
			"-",
			{ label: "Find…", shortcut: "Ctrl+F", disabled: !tab?.current, action: () => this.showFind() },
			{ label: "Zoom In", shortcut: "Ctrl+=", disabled: !tab?.page, action: () => this.zoom(1) },
			{ label: "Zoom Out", shortcut: "Ctrl+-", disabled: !tab?.page, action: () => this.zoom(-1) },
			{ label: `Actual Size (now ${Math.round(z * 100)}%)`, shortcut: "Ctrl+0", disabled: z === 1, action: () => this.zoom(0) },
			"-",
			{ label: "View Page Source", shortcut: "Ctrl+U", disabled: !tab?.page, action: () => this.addTab(`${SOURCE}${tab.page}`, { after: tab }) },
			{ label: "History", shortcut: "Ctrl+H", action: () => this.openSpecial("about:history") },
			{ label: "Downloads", shortcut: "Ctrl+J", action: () => this.openSpecial("about:downloads") },
			"-",
			{ label: "Close Tab", shortcut: "Ctrl+Shift+W", disabled: !tab, action: () => tab && this.closeTab(tab) },
			{ label: "Close Window", action: () => this.close() },
		];
	}

	/** History or Downloads: the tab that has it, else a new one. */
	openSpecial(entry) {
		this.url.blur();
		const t = this.tabs.find((x) => x.current === entry);
		if (t) return this.select(t);
		if (this.active && !this.active.current) this.active.go(entry);
		else this.addTab(entry, { after: this.active });
	}

	// --- keys ----------------------------------------------------------------

	onKey(e) {
		if (e.target === this.findInput && e.key !== "F3") return;
		if (this.key({ key: e.key.length === 1 ? e.key.toLowerCase() : e.key, ctrl: (e.ctrlKey || e.metaKey) && !e.altKey, shift: e.shiftKey, alt: e.altKey }, e.target)) {
			e.preventDefault();
			e.stopPropagation();
		}
	}

	/** A key for the window, pressed in its chrome or in a page (runtime.js). True if it did something. */
	key({ key: k, ctrl, shift, alt }, target = null) {
		const tab = this.active;
		const inAddr = target === this.url;
		const act =
			(ctrl && !shift && k === "l") || k === "F6" ? () => this.url.focus() :
			k === "F5" || (ctrl && !shift && k === "r") ? () => tab?.reload() :
			alt && !ctrl && k === "ArrowLeft" && !inAddr ? () => tab?.step(-1) :
			alt && !ctrl && k === "ArrowRight" && !inAddr ? () => tab?.step(1) :
			alt && !ctrl && k === "Home" ? () => this.addTab() :
			ctrl && !shift && k === "f" ? () => this.showFind() :
			k === "F3" ? () => (this.findBar.hidden ? this.showFind() : this.findNext(shift)) :
			ctrl && (k === "=" || k === "+") ? () => this.zoom(1) :
			ctrl && !shift && k === "-" ? () => this.zoom(-1) :
			ctrl && !shift && k === "0" ? () => this.zoom(0) :
			ctrl && !shift && k === "u" && tab?.page ? () => this.addTab(`${SOURCE}${tab.page}`, { after: tab }) :
			ctrl && !shift && k === "h" ? () => this.openSpecial("about:history") :
			ctrl && !shift && k === "j" ? () => this.openSpecial("about:downloads") :
			ctrl && shift && k === "t" ? () => this.addTab() :
			ctrl && shift && k === "w" && tab ? () => this.closeTab(tab) :
			k === "Escape" && !this.findBar.hidden ? () => this.hideFind() :
			null;
		if (!act) return false;
		act();
		return true;
	}

	// --- zoom ----------------------------------------------------------------

	/** Zoom the page in front in (1), out (-1) or back to 100% (0); kept per site, as browsers do. */
	zoom(d) {
		const tab = this.active;
		const origin = tab && originOf(tab.page ?? "");
		if (!origin) return;
		const z = tab.zoomLevel();
		let i = ZOOMS.findIndex((x) => x >= z - 1e-6);
		if (i < 0) i = ZOOMS.length - 1;
		const next = d === 0 ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS[i] === z ? i + d : d > 0 ? i : i - 1))];
		const key = `${this.box.name}|${origin}`;
		if (next === 1) zooms.delete(key);
		else zooms.set(key, next);
		try {
			localStorage.setItem(ZOOM_KEY, JSON.stringify(Object.fromEntries(zooms)));
		} catch {}
		for (const t of this.tabs) t.applyZoom();
		this.render();
	}

	// --- find ----------------------------------------------------------------

	showFind() {
		if (!this.active?.current) return;
		this.findBar.hidden = false;
		this.findInput.focus();
		this.findInput.select();
		if (this.findInput.value) this.active.find(this.findInput.value, false, true);
	}

	hideFind() {
		this.findBar.hidden = true;
		this.findCount.textContent = "";
		for (const t of this.tabs) t.find("", false, true);
		this.findInput.blur();
	}

	findNext(back) {
		if (this.findInput.value) this.active?.find(this.findInput.value, back, false);
	}

	/** The tab in front found `q`: match `i` of `n`. */
	found(tab, q, n, i) {
		if (tab !== this.active || q !== this.findInput.value) return;
		this.findCount.textContent = !q ? "" : n ? `${i || "?"} of ${n}` : "No matches";
		this.findCount.classList.toggle("none", !!q && !n);
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		window.removeEventListener("message", this.onMessage);
		this.offHistory();
		for (const t of this.tabs) t.dispose();
		this.tabs = [];
		this.el.remove();
		this.app.browserClosed?.(this);
	}
}

/**
 * One tab of a browser window: its frame, its back/forward list, and what
 * client.js tells it (where its page is, sign-in requests, TLS, downloads).
 */
class BrowserTab {
	/** @param {BrowserWindow} win */
	constructor(win) {
		this.win = win;
		this.box = win.box;
		this.history = [];
		this.at = -1;
		/** What the tab shows: a page's URL, view-source:URL, about:history, about:downloads, or null (start page). */
		this.current = null;
		this.title = "New tab";
		this.statusText = null;
		this.runtime = false;
		this.pending = false;
		/** origin -> what the box's TLS connection said: "version|cipher|verified|subject" */
		this.tlsInfo = new Map();
		this.id = this.browse.addWindow(this);
		this.frame = h("iframe", {
			name: `webrange-browser-${this.id}`,
			title: `Web page in ${this.box.name}`,
			hidden: true,
			// No allow-top-navigation: a page can't navigate the WebRange tab away.
			sandbox: "allow-scripts allow-forms allow-same-origin allow-modals allow-popups allow-downloads allow-pointer-lock",
			onload: () => this.setStatus(null),
		});
		this.panel = h("div", { className: "start", tabIndex: -1 });
		this.pane = h("div", { className: "bpane" }, this.frame, this.panel);
		this.label = h("span", { className: "tlabel" }, "New tab");
		this.tabEl = h("div", { className: "tab", role: "tab", tabIndex: -1,
			onpointerdown: (e) => !e.target.closest("button") && e.button === 0 && this.win.select(this),
			onauxclick: (e) => e.button === 1 && this.win.closeTab(this),
		},
			this.label,
			h("button", { className: "x", title: "Close tab (Ctrl+Shift+W)", "aria-label": "Close tab", onclick: (e) => { e.stopPropagation(); this.win.closeTab(this); } }, "×"),
		);
		this.tabEl.contextItems = () => this.win.tabMenu(this);
	}

	get browse() {
		return this.win.app.browse;
	}

	/** The page this tab is on (its URL, for a page or its source), or null. */
	get page() {
		if (!this.current || SPECIAL.has(this.current)) return null;
		return this.current.startsWith(SOURCE) ? this.current.slice(SOURCE.length) : this.current;
	}

	get front() {
		return this.win.active === this;
	}

	show(on) {
		this.pane.hidden = !on;
		this.tabEl.classList.toggle("on", on);
		this.tabEl.setAttribute("aria-selected", String(on));
	}

	setTitle(title) {
		this.title = title;
		this.label.textContent = title;
		this.tabEl.title = this.current ? `${title}\n${this.current}` : title;
		this.win.render(this);
	}

	setStatus(text) {
		this.statusText = text;
		this.tabEl.classList.toggle("busy", !!text && /^Loading/.test(text));
		if (this.front) this.win.setStatus(text);
	}

	// --- going places ----------------------------------------------------------

	/** Open what was typed: a URL, host, host:port or host/path (as http://), view-source:..., about:history or about:downloads. */
	go(text) {
		text = text.trim();
		if (!text) return;
		if (SPECIAL.has(text.toLowerCase())) return this.navigate(text.toLowerCase(), true);
		const source = text.toLowerCase().startsWith(SOURCE);
		if (source) text = text.slice(SOURCE.length).trim();
		let target;
		try {
			target = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`);
		} catch {
			return this.fail(`"${text}" isn't an address.`);
		}
		if (target.protocol !== "http:" && target.protocol !== "https:") return this.fail(`${target.protocol} addresses can't be opened here: only http:// and https://.`);
		// user:password@host: Basic credentials for that site, sent up front (and kept out of the address).
		if (target.username || target.password) {
			this.browse.setAuth(this.box.name, target, null, decodeURIComponent(target.username), decodeURIComponent(target.password));
			target.username = target.password = "";
		}
		this.navigate(source ? `${SOURCE}${target.href}` : target.href, true);
	}

	async navigate(entry, push) {
		if (push) {
			this.history.splice(this.at + 1, Infinity, entry);
			this.at = this.history.length - 1;
		}
		this.pushed = push;
		this.current = entry;
		this.authDone?.(null);
		if (SPECIAL.has(entry) || entry.startsWith(SOURCE)) {
			this.pending = false;
			this.frame.hidden = true;
			this.panel.hidden = false;
			this.setStatus(null);
			this.applyZoom();
			this.setTitle(entry === "about:history" ? "History" : entry === "about:downloads" ? "Downloads" : entry);
			// (Keys go to the window, not to a hidden frame.)
			if (this.front && document.activeElement !== this.win.url) this.panel.focus({ preventScroll: true });
			return this.renderPanel();
		}
		// Where this load ends up (after redirects) takes this entry's place.
		this.pending = true;
		this.panel.hidden = true;
		this.frame.hidden = false;
		this.applyZoom();
		this.setStatus(`Loading ${entry} from ${this.box.name}…`);
		this.win.render(this);
		try {
			await this.browse.ready();
		} catch (e) {
			return this.fail(`Web browser windows need a service worker, and it didn't start: ${e.message}.`);
		}
		this.load(this.browse.viewUrl(this.id, this.box.name, entry));
	}

	/** Point the frame at a view URL without adding to the tab's history (cross-origin location.replace is allowed). */
	load(view) {
		try {
			if (this.loadedOnce) return void this.frame.contentWindow.location.replace(view);
		} catch {}
		this.loadedOnce = true;
		this.frame.src = view;
	}

	step(d) {
		const i = this.at + d;
		if (i < 0 || i >= this.history.length) return;
		this.at = i;
		this.navigate(this.history[i], false);
	}

	reload() {
		if (!this.current) return;
		if (!this.page || this.current.startsWith(SOURCE)) return this.navigate(this.current, false);
		this.setStatus(`Loading ${this.current} from ${this.box.name}…`);
		// A page with the runtime reloads itself (a real reload: POST results, #hash pages); others load again.
		if (this.runtime) this.frame.contentWindow.postMessage({ webrange: 1, t: "reload" }, this.browse.viewOrigin);
		else this.load(this.browse.viewUrl(this.id, this.box.name, this.current));
	}

	fail(message) {
		this.setStatus(null);
		this.showStart(message);
	}

	// --- what the page and client.js say ---------------------------------------

	/** A message from the framed page's runtime (any page can send these: they only move this tab). */
	message(e) {
		if (e.origin !== this.browse.viewOrigin || !e.data?.webrange) return;
		const m = e.data;
		if (m.t === "loc" && typeof m.href === "string") {
			this.runtime = true;
			this.located(m.href, String(m.title ?? ""));
		} else if (m.t === "cookie" && typeof m.value === "string" && this.sameOrigin(m.url)) {
			this.browse.scriptCookie(this.box.name, m.url, m.value);
		} else if (m.t === "ws" && e.ports[0] && typeof m.url === "string") {
			void this.browse.webSocket(this.box.name, m.url, Array.isArray(m.protocols) ? m.protocols.map(String) : [], this.sameOrigin(m.page) ? m.page : null, e.ports[0]);
		} else if (m.t === "open" && typeof m.url === "string") {
			// A link or window.open() for a new window: a new tab, next to this one.
			const t = this.targetOf(m.url);
			if (t) this.win.addTab(t, { after: this });
		} else if (m.t === "key" && typeof m.key === "string" && this.front) {
			this.win.key({ key: m.key, ctrl: !!m.ctrl, shift: !!m.shift, alt: !!m.alt });
		} else if (m.t === "download" && typeof m.url === "string") {
			// A download link the page's own browser saves (client.js sees only some of these).
			let name = String(m.name ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 200);
			if (!name) try { name = decodeURIComponent(new URL(m.url).pathname.split("/").pop() || "") || "download"; } catch { name = "download"; }
			const d = { url: m.url, name, size: null, type: "" };
			this.browse.history.download(this.box.name, d);
			this.setStatus(`Downloading ${d.name}: your browser saves it`);
			clearTimeout(this.statusTimer);
			this.statusTimer = setTimeout(() => this.statusText?.startsWith("Downloading") && this.setStatus(null), 5000);
		} else if (m.t === "found" && typeof m.q === "string") {
			this.win.found(this, m.q, Number(m.n) || 0, Number(m.i) || 0);
		}
	}

	/** The frame is showing `target` (from its runtime, or client.js for pages without one). */
	located(target, title, fromRuntime = true) {
		// A late report from a page this tab has left for a page of its own (start, source, history).
		if (this.frame.hidden) return;
		if (!fromRuntime) this.runtime = false;
		if (target !== this.current) {
			// A redirect replaces the entry; a link, a form or a script adds one.
			this.current = target;
			if (this.pending && this.at >= 0) this.history[this.at] = target;
			else {
				this.history.splice(this.at + 1, Infinity, target);
				this.at = this.history.length - 1;
			}
			this.applyZoom();
		}
		this.pending = false;
		const shown = title.trim() || new URL(target).host;
		if (target !== this.visited) {
			this.visited = target;
			this.browse.history.visit(this.box.name, target, title.trim());
		} else if (title.trim()) this.browse.history.title(this.box.name, target, title.trim());
		this.setTitle(shown);
	}

	/** client.js: a navigation turned out to be a download, which the browser saves; the tab stays where it was. */
	downloading(d) {
		if (this.pending) {
			this.pending = false;
			if (this.pushed && this.at >= 0) {
				this.history.splice(this.at, 1);
				this.at--;
			}
			const back = this.history[this.at] ?? null;
			if (!back) this.showStart(null, `Downloaded ${d.name}.`);
			else if (SPECIAL.has(back) || back.startsWith(SOURCE)) this.navigate(back, false);
			else this.current = back; // the frame is still on that page
		}
		this.setStatus(`Downloading ${d.name}${d.size ? ` (${mb(d.size)})` : ""}: your browser saves it`);
		clearTimeout(this.statusTimer);
		this.statusTimer = setTimeout(() => this.statusText?.startsWith("Downloading") && this.setStatus(null), 5000);
		this.win.render(this);
	}

	/** An https: page's connection, from client.js: "version|cipher|verified|subject". */
	secured(origin, info) {
		this.tlsInfo.set(origin, info);
		this.win.render(this);
	}

	/** Whether `url` is on the origin this tab shows (what a page may speak for). */
	sameOrigin(url) {
		try {
			return !!this.page && new URL(url).origin === new URL(this.page).origin;
		} catch {
			return false;
		}
	}

	/** The box's cookies changed: the page's document.cookie follows. */
	cookiesChanged() {
		if (!this.current || !this.runtime || this.frame.hidden) return;
		const list = this.browse.jar(this.box.name).scriptList(new URL(this.current));
		this.frame.contentWindow?.postMessage({ webrange: 1, t: "cookies", list }, this.browse.viewOrigin);
	}

	/** A view URL's target URL, if it is this tab's. */
	targetOf(view) {
		const prefix = `${this.browse.viewBase}${this.browse.appId}/${this.id}/${encodeURIComponent(this.box.name)}/`;
		if (!view.startsWith(prefix)) return null;
		const m = /^(https?)\/([^/?#]+)(.*)$/.exec(view.slice(prefix.length));
		try {
			return m ? new URL(`${m[1]}://${m[2]}${m[3].startsWith("/") ? m[3] : `/${m[3]}`}`).href : null;
		} catch {
			return null;
		}
	}

	/**
	 * A site asks for HTTP Basic credentials (client.js): a sign-in form over
	 * the page, as a browser would show. Resolves { user, pass } or null.
	 */
	askAuth(url, realm, failed) {
		this.authDone?.(null);
		if (!this.win.tabs.includes(this)) return Promise.resolve(null);
		return new Promise((resolve) => {
			const user = h("input", { type: "text", autocomplete: "off", spellcheck: false, "aria-label": "User name" });
			const pass = h("input", { type: "password", autocomplete: "off", "aria-label": "Password" });
			const finish = (v) => {
				if (this.authDone !== finish) return;
				this.authDone = null;
				form.remove();
				resolve(v);
			};
			this.authDone = finish;
			const form = h("form", { className: "auth", onsubmit: (e) => { e.preventDefault(); finish({ user: user.value, pass: pass.value }); } },
				h("h3", {}, "Sign in"),
				h("p", {}, h("span", { className: "mono" }, url.origin), realm ? ` asks for a user name and password for "${realm}".` : " asks for a user name and password."),
				failed ? h("p", { className: "err" }, "Those didn't work. Try again.") : null,
				h("label", {}, "User name", user),
				h("label", {}, "Password", pass),
				h("p", { className: "muted" }, `Sent from ${this.box.name} as HTTP Basic authentication${url.protocol === "https:" ? "" : " (not encrypted over http://)"}.`),
				h("div", { className: "btns" },
					h("button", { type: "button", onclick: () => finish(null) }, "Cancel"),
					h("button", { type: "submit", className: "primary" }, "Sign in")),
			);
			form.addEventListener("keydown", (e) => e.key === "Escape" && finish(null));
			this.setStatus(null);
			this.pane.append(form);
			if (this.front) user.focus();
		});
	}

	// --- zoom and find ------------------------------------------------------------

	zoomLevel() {
		const o = originOf(this.page ?? "");
		return (o && zooms.get(`${this.box.name}|${o}`)) || 1;
	}

	/** Browser zoom for a cross-origin frame: lay it out 1/z as large and scale it by z. */
	applyZoom() {
		const z = this.frame.hidden ? 1 : this.zoomLevel();
		Object.assign(this.frame.style, z === 1
			? { width: "", height: "", transform: "", transformOrigin: "" }
			: { width: `${100 / z}%`, height: `${100 / z}%`, transform: `scale(${z})`, transformOrigin: "0 0" });
		this.panel.style.zoom = this.panel.hidden || !this.current?.startsWith(SOURCE) ? "" : String(this.zoomLevel());
	}

	/** Find `q` (a new search from the top unless `again`), forwards or `back`. The answer comes to win.found(). */
	find(q, back, fresh) {
		if (!this.frame.hidden) {
			if (!this.runtime) return void this.win.found(this, q, 0, 0);
			this.frame.contentWindow?.postMessage({ webrange: 1, t: "find", q, back }, this.browse.viewOrigin);
			return;
		}
		// Panels (source, history, downloads) are ours: CSS highlights.
		const hl = globalThis.CSS?.highlights;
		if (!hl) return void this.win.found(this, q, 0, 0);
		if (fresh || q !== this.findQ) {
			this.findQ = q;
			this.findRanges = [];
			this.findAt = -1;
			if (q) {
				const needle = q.toLowerCase();
				const w = document.createTreeWalker(this.panel, NodeFilter.SHOW_TEXT);
				for (let t = w.nextNode(); t; t = w.nextNode()) {
					const s = t.nodeValue.toLowerCase();
					for (let at = s.indexOf(needle); at >= 0; at = s.indexOf(needle, at + needle.length)) {
						const r = new Range();
						r.setStart(t, at);
						r.setEnd(t, at + needle.length);
						this.findRanges.push(r);
					}
				}
			}
			hl.set("webrange-find", new Highlight(...this.findRanges));
		}
		const n = this.findRanges.length;
		if (n) this.findAt = back ? (this.findAt <= 0 ? n - 1 : this.findAt - 1) : (this.findAt + 1) % n;
		const cur = this.findRanges[this.findAt];
		hl.set("webrange-find-current", cur ? new Highlight(cur) : new Highlight());
		cur?.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" });
		this.win.found(this, q, n, n ? this.findAt + 1 : 0);
	}

	// --- pages of our own: start, source, history, downloads ------------------------

	/** The new-tab page: the range's web addresses, one click each. */
	showStart(error = null, note = null) {
		this.current = null;
		this.frame.hidden = true;
		this.panel.hidden = false;
		this.applyZoom();
		const links = [];
		for (const b of this.win.app.boxes.values())
			for (const n of b.spec.nics ?? []) links.push({ box: b, ip: n.ip, net: n.net });
		const recent = this.browse.history.visits(this.box.name).slice(0, 8);
		fill(this.panel, 
			error ? h("p", { className: "err" }, error) : null,
			note ? h("p", { className: "note" }, note) : null,
			h("h2", {}, `Browse from ${this.box.name}`),
			h("p", { className: "muted" }, `Pages load over ${this.box.name}'s own network: its addresses, routes and names (/etc/hosts). Type an address above, or pick a box:`),
			h("ul", { className: "hosts" }, links.map((l) =>
				h("li", {}, h("button", { className: "link", style: { "--vm": l.box.color }, onclick: () => this.go(`http://${l.ip}/`) },
					h("span", { className: "swatch" }), h("b", {}, l.box.name), h("span", { className: "mono" }, ` http://${l.ip}/`), h("span", { className: "muted" }, ` on ${l.net}`))))),
			recent.length ? h("h3", {}, "Recently visited") : null,
			recent.length ? h("ul", { className: "visits" }, recent.map((v) => this.visitRow(v, false))) : null,
			h("p", { className: "muted" }, "https:// works too (TLS from the box). Cookies and history are kept per box. Ctrl+H shows the history, Ctrl+J downloads."),
			this.browse.readyP && !this.browse.isolated && this.browse.viewBase
				? h("p", { className: "muted" }, "Pages here share WebRange's own origin (the site has no separate view origin), so a hostile page could script this tab.")
				: null,
		);
		this.setTitle("New tab");
		if (!error && this.front) this.win.url.focus();
	}

	visitRow(v, withTime = true) {
		return h("li", {},
			withTime ? h("span", { className: "when" }, new Date(v.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) : null,
			h("button", { className: "link", title: v.url, onclick: () => this.go(v.url) }, h("b", {}, v.title || new URL(v.url).host), h("span", { className: "mono" }, ` ${v.url}`)),
			withTime ? h("button", { className: "x", title: "Remove from history", "aria-label": "Remove from history", onclick: () => this.browse.history.forget(this.box.name, v.url) }, "×") : null,
		);
	}

	renderPanel() {
		if (this.current === "about:history") return this.renderHistory();
		if (this.current === "about:downloads") return this.renderDownloads();
		if (this.current?.startsWith(SOURCE)) return this.renderSource();
	}

	renderHistory() {
		const hist = this.browse.history;
		const filter = this.historyFilter ??= h("input", { type: "search", placeholder: "Search history", "aria-label": "Search history", oninput: () => this.renderHistory() });
		const q = filter.value.trim().toLowerCase();
		const visits = hist.visits(this.box.name).filter((v) => !q || v.url.toLowerCase().includes(q) || v.title.toLowerCase().includes(q));
		const days = [];
		for (const v of visits) {
			const day = new Date(v.t).toLocaleDateString([], { weekday: "long", year: "numeric", month: "long", day: "numeric" });
			if (days.at(-1)?.day !== day) days.push({ day, list: [] });
			days.at(-1).list.push(v);
		}
		const hadFocus = document.activeElement === filter;
		fill(this.panel, 
			h("div", { className: "phead" }, h("h2", {}, `History of ${this.box.name}`), filter,
				h("button", { disabled: !hist.visits(this.box.name).length, onclick: () => hist.clear(this.box.name, "visits") }, "Clear history")),
			!visits.length ? h("p", { className: "muted" }, q ? "Nothing matches." : "Nothing yet: pages this box's browser windows show are listed here.") : "",
			...days.flatMap((d) => [h("h3", {}, d.day), h("ul", { className: "visits" }, d.list.map((v) => this.visitRow(v)))]),
		);
		if (hadFocus) filter.focus();
	}

	renderDownloads() {
		const hist = this.browse.history;
		const list = hist.downloads(this.box.name);
		fill(this.panel, 
			h("div", { className: "phead" }, h("h2", {}, `Downloads from ${this.box.name}`),
				h("button", { disabled: !list.length, onclick: () => hist.clear(this.box.name, "downloads") }, "Clear list")),
			h("p", { className: "muted" }, "Files pages here download come from the box and are saved by your browser, in its downloads folder."),
			!list.length ? h("p", { className: "muted" }, "Nothing downloaded yet.") : "",
			h("ul", { className: "visits downloads" }, list.map((d) => h("li", {},
				h("span", { className: "when" }, new Date(d.t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
				h("b", {}, d.name),
				h("span", { className: "muted" }, ` ${[d.size ? mb(d.size) : null, d.type].filter(Boolean).join(", ")}`),
				h("span", { className: "mono" }, ` ${d.url}`),
				h("button", { className: "again", title: `Download ${d.url} again from ${this.box.name}`, onclick: () => this.navigate(d.url, true) }, "Download again"),
			))),
		);
	}

	/** view-source: the page fetched again from the box (as browsers do), shown as numbered lines. */
	async renderSource() {
		const entry = this.current;
		const url = entry.slice(SOURCE.length);
		fill(this.panel, h("p", { className: "muted" }, `Loading the source of ${url} from ${this.box.name}…`));
		let res;
		try {
			await this.browse.ready().catch(() => {});
			res = await this.browse.source(this.box.name, url);
		} catch (e) {
			if (this.current === entry) fill(this.panel, h("p", { className: "err" }, `Can't load ${url}: ${e.message}`));
			return;
		}
		if (this.current !== entry) return;
		const lines = res.text.split(/\r?\n/);
		const MAX = 60_000;
		fill(this.panel, 
			h("div", { className: "source" },
				h("p", { className: "muted" }, `${res.status} ${res.statusText}`.trim(), res.truncated ? " (first 4 MB)" : "", lines.length > MAX ? ` (first ${MAX} lines)` : ""),
				h("pre", { className: "src" }, lines.slice(0, MAX).map((l) => h("span", {}, `${l}\n`))),
			),
		);
		this.applyZoom();
	}

	dispose() {
		this.authDone?.(null);
		clearTimeout(this.statusTimer);
		this.browse.removeWindow(this.id);
		this.frame.src = "about:blank";
		this.tabEl.remove();
		this.pane.remove();
	}
}
