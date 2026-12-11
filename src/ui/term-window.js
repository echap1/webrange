// Terminal windows, Konsole-style: a box can have any number of windows,
// each with a title bar in the box's colour (Qubes-style label), a menu
// bar (File, Edit, View, Box), a tab bar and its terminals as tabs. Each
// tab is a login shell on its own pty, drawn by wterm (DOM text, so the
// browser's own selection, find and scrolling work).
//
// Titles follow the shell like Konsole's "%d : %n": the shell's directory
// and the program in the foreground (or the shell itself). Every second,
// while a box has open terminals, one exec() in it reads every shell's
// foreground process group and directory from /proc (TitleWatch). A tab
// renamed by hand keeps its name.
//
// Shortcuts (Konsole's): Ctrl+Shift+T new tab, Ctrl+Shift+N new window,
// Ctrl+Shift+W close tab, Ctrl+Shift+Q close window, Ctrl+Shift+C/V copy
// and paste, Ctrl+Shift+F find, Shift+Left/Right previous/next tab,
// Ctrl+Shift+Left/Right move tab, Ctrl++/Ctrl+-/Ctrl+0 text size.

import { WTerm } from "../../vendor/deps/dist/deps.mjs";
import { $, dragBy, h, raise } from "./dom.js";
import { menuBar } from "./menu.js";
import { attachDrop, pickFiles, showUpload } from "./upload.js";

const FONT_PX = 13;
const SGR = { dim: "\x1b[2m", red: "\x1b[31m", off: "\x1b[0m" };

/** wterm takes the row height from --term-row-height, not from the font: set both. */
function setFont(el, px) {
	el.style.setProperty("--term-font-size", `${px}px`);
	el.style.setProperty("--term-row-height", `${Math.round(px * 1.2)}px`);
}

export class TermWindow {
	/**
	 * @param {import("../box.js").Box} box
	 * @param {object} app  the range (windows, newWindow(), openSettings(), focusWindow())
	 * @param {{ x?: number, y?: number, w?: number, h?: number }} [geo]
	 */
	constructor(box, app, geo = {}) {
		this.box = box;
		this.app = app;
		this.tabs = [];
		this.active = null;
		this.fontPx = FONT_PX;
		this.closed = false;
		this.titleEl = h("span", { className: "title" });
		this.tabStrip = h("div", { className: "tabs", role: "tablist" });
		this.body = h("div", { className: "panes" });
		this.findInput = h("input", { type: "search", placeholder: "Find", "aria-label": "Find in terminal",
			oninput: () => this.active?.term.search(this.findInput.value),
			onkeydown: (e) => {
				if (e.key === "Enter") this.active?.term[e.shiftKey ? "findPrevious" : "findNext"]();
				else if (e.key === "Escape") this.hideFind();
				else return;
				e.preventDefault();
			},
		});
		this.findBar = h("div", { className: "findbar", hidden: true },
			this.findInput,
			h("button", { title: "Previous match (Shift+Enter)", onclick: () => this.active?.term.findPrevious() }, "↑"),
			h("button", { title: "Next match (Enter)", onclick: () => this.active?.term.findNext() }, "↓"),
			h("button", { className: "x", title: "Close (Escape)", onclick: () => this.hideFind() }, "×"),
		);
		this.el = h("section", { className: "win", style: { "--vm": box.color }, dataset: { box: box.name } },
			h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
				h("span", { className: "label" }, h("span", { className: "dot" }), box.name),
				this.titleEl,
				h("span", { className: "ctls" },
					h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" })),
					h("button", { className: "ctl close", title: "Close window (Ctrl+Shift+Q)", "aria-label": "Close window", onclick: () => this.close() }, h("i", { className: "ico close" })),
				),
			),
			menuBar([
				{ label: "File", items: () => this.fileMenu() },
				{ label: "Edit", items: () => this.editMenu() },
				{ label: "View", items: () => this.viewMenu() },
				{ label: "Box", items: () => this.app.boxMenu(box, this) },
			]),
			h("nav", { className: "tabbar" },
				this.tabStrip,
				h("button", { className: "newtab", title: "New tab (Ctrl+Shift+T)", "aria-label": "New tab", onclick: () => this.addTab() }, "+"),
			),
			this.body,
			this.findBar,
		);
		this.el.contextItems = (e) => (e.target.closest(".titlebar, .menubar, .tabbar") ? this.windowMenu() : null);
		const W = geo.w ?? 640, H = geo.h ?? 400;
		Object.assign(this.el.style, { width: `${W}px`, height: `${H}px`, left: `${geo.x ?? 16}px`, top: `${geo.y ?? 16}px` });
		this.el.addEventListener("pointerdown", () => this.focus(false), true);
		this.el.addEventListener("focusin", () => this.focus(false));
		this.el.addEventListener("keydown", (e) => this.onKey(e), true);
		dragBy($(".titlebar", this.el), this.el);
		app.desktop.append(this.el);
		new ResizeObserver(() => this.active?.fit()).observe(this.body);
		attachDrop(this);
		this.focus(false);
		this.renderTitle();
	}

	// --- menus -----------------------------------------------------------

	fileMenu() {
		return [
			{ label: "New Tab", shortcut: "Ctrl+Shift+T", action: () => this.addTab() },
			{ label: "New Window", shortcut: "Ctrl+Shift+N", action: () => this.app.newWindow(this.box) },
			"-",
			{ label: "Upload Files…", disabled: !this.active, action: () => pickFiles((files) => showUpload(this, files)) },
			"-",
			{ label: "Close Tab", shortcut: "Ctrl+Shift+W", disabled: !this.active, action: () => this.active && this.closeTab(this.active) },
			{ label: "Close Window", shortcut: "Ctrl+Shift+Q", action: () => this.close() },
		];
	}

	editMenu(tab = this.active) {
		const sel = tab?.term.getSelectionText?.() || "";
		return [
			{ label: "Copy", shortcut: "Ctrl+Shift+C", disabled: !sel, action: () => tab.copy() },
			{ label: "Paste", shortcut: "Ctrl+Shift+V", disabled: !tab?.pty, action: () => tab.paste() },
			{ label: "Select All", disabled: !tab, action: () => tab.term.selectAll() },
			"-",
			{ label: "Find…", shortcut: "Ctrl+Shift+F", disabled: !tab, action: () => this.showFind() },
			"-",
			{ label: "Clear Scrollback and Reset", shortcut: "Ctrl+Shift+K", disabled: !tab, action: () => tab.clear() },
		];
	}

	viewMenu() {
		return [
			{ label: "Bigger Text", shortcut: "Ctrl++", action: () => this.zoom(1) },
			{ label: "Smaller Text", shortcut: "Ctrl+-", action: () => this.zoom(-1) },
			{ label: "Reset Text Size", shortcut: "Ctrl+0", disabled: this.fontPx === FONT_PX, action: () => this.zoom(0) },
			"-",
			{ label: this.el.classList.contains("max") ? "Restore Window" : "Maximize Window", action: () => this.toggleMax() },
		];
	}

	windowMenu() {
		return [
			{ label: "New Tab", shortcut: "Ctrl+Shift+T", action: () => this.addTab() },
			{ label: "New Window", shortcut: "Ctrl+Shift+N", action: () => this.app.newWindow(this.box) },
			"-",
			{ label: this.el.classList.contains("max") ? "Restore" : "Maximize", action: () => this.toggleMax() },
			{ label: "Close Window", shortcut: "Ctrl+Shift+Q", danger: true, action: () => this.close() },
		];
	}

	/** The menu of a tab (its strip button) or of the terminal in it. */
	tabMenu(tab, inTerminal) {
		const i = this.tabs.indexOf(tab);
		return [
			...(inTerminal ? [...this.editMenu(tab), "-"] : []),
			{ label: "New Tab", shortcut: "Ctrl+Shift+T", action: () => this.addTab() },
			{ label: "New Window", shortcut: "Ctrl+Shift+N", action: () => this.app.newWindow(this.box) },
			"-",
			{ label: "Rename Tab…", action: () => tab.rename() },
			{ label: "Move Tab to New Window", disabled: this.tabs.length < 2, action: () => this.app.newWindow(this.box, { adopt: tab }) },
			!inTerminal && { label: "Move Tab Left", disabled: i <= 0, action: () => this.moveTab(tab, -1) },
			!inTerminal && { label: "Move Tab Right", disabled: i >= this.tabs.length - 1, action: () => this.moveTab(tab, 1) },
			"-",
			{ label: "Close Tab", shortcut: "Ctrl+Shift+W", danger: true, action: () => this.closeTab(tab) },
			!inTerminal && { label: "Close Other Tabs", disabled: this.tabs.length < 2, action: () => this.tabs.filter((t) => t !== tab).forEach((t) => this.closeTab(t)) },
		];
	}

	// --- tabs ------------------------------------------------------------

	/** Open a new terminal tab (a login shell), or take `adopt` (a tab moved from another window). */
	addTab(adopt = null) {
		const tab = adopt ?? new TermTab(this.box);
		tab.win = this;
		this.tabs.push(tab);
		this.tabStrip.append(tab.tabEl);
		this.body.append(tab.pane);
		tab.setFont(this.fontPx);
		this.select(tab);
		if (!adopt) tab.start();
		return tab;
	}

	select(tab) {
		this.active = tab;
		for (const t of this.tabs) t.show(t === tab);
		this.renderTitle();
		tab?.fit();
		tab?.focus();
	}

	/** Remove a tab from this window without ending it (to move it), or close it. */
	detach(tab) {
		const i = this.tabs.indexOf(tab);
		if (i < 0) return;
		this.tabs.splice(i, 1);
		tab.tabEl.remove();
		tab.pane.remove();
		if (this.active === tab) this.select(this.tabs[Math.min(i, this.tabs.length - 1)] ?? null);
		if (!this.tabs.length) this.close();
	}

	closeTab(tab) {
		this.detach(tab);
		tab.dispose();
	}

	moveTab(tab, d) {
		const i = this.tabs.indexOf(tab), j = i + d;
		if (i < 0 || j < 0 || j >= this.tabs.length) return;
		this.tabs.splice(i, 1);
		this.tabs.splice(j, 0, tab);
		for (const t of this.tabs) this.tabStrip.append(t.tabEl);
	}

	cycle(d) {
		if (this.tabs.length < 2) return;
		const i = this.tabs.indexOf(this.active);
		this.select(this.tabs[(i + d + this.tabs.length) % this.tabs.length]);
	}

	// --- window ----------------------------------------------------------

	/** Bring to front, and remember as the box's (and the page's) current window. */
	focus(andTerminal = true) {
		if (this.closed) return;
		raise(this.el);
		this.app.focusWindow(this);
		if (andTerminal) this.active?.focus();
	}

	toggleMax() {
		this.el.classList.toggle("max");
		requestAnimationFrame(() => this.active?.fit());
	}

	zoom(d) {
		this.fontPx = d === 0 ? FONT_PX : Math.max(8, Math.min(28, this.fontPx + d));
		for (const t of this.tabs) t.setFont(this.fontPx);
	}

	showFind() {
		this.findBar.hidden = false;
		this.findInput.focus();
		this.findInput.select();
		if (this.findInput.value) this.active?.term.search(this.findInput.value);
	}

	hideFind() {
		this.findBar.hidden = true;
		for (const t of this.tabs) t.term.clearSearch?.();
		this.active?.focus();
	}

	renderTitle() {
		const t = this.active?.title ?? "";
		this.titleEl.textContent = t ? `${t} — ${this.box.name}` : this.box.name;
		this.el.setAttribute("aria-label", `${this.box.name} terminal: ${t}`);
	}

	onKey(e) {
		if (e.target === this.findInput) return;
		const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
		const cs = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
		const act = {
			t: cs && (() => this.addTab()),
			n: cs && (() => this.app.newWindow(this.box)),
			w: cs && (() => this.active && this.closeTab(this.active)),
			q: cs && (() => this.close()),
			c: cs && (() => this.active?.copy()),
			v: cs && (() => this.active?.paste()),
			f: cs && (() => this.showFind()),
			k: cs && (() => this.active?.clear()),
			ArrowLeft: e.shiftKey && !e.altKey && !e.metaKey && (() => (e.ctrlKey ? this.moveTab(this.active, -1) : this.cycle(-1))),
			ArrowRight: e.shiftKey && !e.altKey && !e.metaKey && (() => (e.ctrlKey ? this.moveTab(this.active, 1) : this.cycle(1))),
			"+": e.ctrlKey && !e.altKey && (() => this.zoom(1)),
			"=": e.ctrlKey && !e.altKey && (() => this.zoom(1)),
			"-": e.ctrlKey && !e.altKey && (() => this.zoom(-1)),
			0: e.ctrlKey && !e.shiftKey && !e.altKey && (() => this.zoom(0)),
		}[k];
		if (!act) return;
		e.preventDefault();
		e.stopPropagation();
		act();
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		for (const t of this.tabs.splice(0)) t.dispose();
		this.el.remove();
		this.app.windowClosed(this);
	}
}

/** One terminal: a wterm and the login shell's pty behind it. */
class TermTab {
	constructor(box) {
		this.box = box;
		this.win = null;
		this.pty = null;
		this.disposed = false;
		this.ended = false;
		this.custom = "";
		this.dir = "";
		this.fg = "";
		this.shell = "sh";
		this.label = h("span", { className: "tlabel" }, "Shell");
		this.tabEl = h("div", { className: "tab", role: "tab", tabIndex: -1,
			onpointerdown: (e) => !e.target.closest("button") && this.win?.select(this),
			onauxclick: (e) => e.button === 1 && this.win?.closeTab(this),
			ondblclick: () => this.rename(),
		},
			h("i", { className: "ico prompt" }),
			this.label,
			h("button", { className: "x", title: "Close tab (Ctrl+Shift+W)", "aria-label": "Close tab", onclick: (e) => { e.stopPropagation(); this.win?.closeTab(this); } }, "×"),
		);
		this.tabEl.contextItems = () => this.win?.tabMenu(this, false);
		this.pane = h("div", { className: "term" });
		this.pane.contextItems = () => this.win?.tabMenu(this, true);
		this.term = new WTerm(this.pane, {
			cursorBlink: true,
			scrollbackLines: 5000,
			onData: (d) => this.input(d),
			onBinary: (d) => this.pty?.write(d),
			onResize: (cols, rows) => this.pty?.resize(cols, rows),
		});
		this.pending = [];
		/** Resolves with the shell's pty once it's up (null if it never comes): uploads wait for it. */
		this.shellUp = new Promise((r) => (this.resolveShell = r));
		this.inited = this.term.init().catch((e) => console.error("wterm", e));
	}

	get title() {
		if (this.custom) return this.custom;
		if (!this.pty) return this.ended ? "Ended" : "Starting…";
		return `${this.dir || "~"} : ${this.fg || this.shell}`;
	}

	renderLabel() {
		this.label.textContent = this.title;
		this.tabEl.title = this.title;
		this.label.classList.toggle("ended", this.ended);
		this.tabEl.classList.toggle("busy", !!this.fg);
		if (this.win?.active === this) this.win.renderTitle();
	}

	show(on) {
		this.tabEl.classList.toggle("on", on);
		this.tabEl.setAttribute("aria-selected", on);
		this.pane.classList.toggle("hidden", !on);
		this.pane.inert = !on;
		this.term.setRenderingPaused?.(!on);
	}

	setFont(px) {
		setFont(this.pane, px);
		this.fit();
	}

	fit() {
		if (!this.pane.isConnected || this.pane.classList.contains("hidden")) return;
		try {
			this.term.fit();
		} catch {}
	}

	focus() {
		if (!this.pane.classList.contains("hidden")) this.term.focus?.();
	}

	input(d) {
		// The phone layout's latched Ctrl/Alt (mobile.js) applies to what the on-screen keyboard types.
		d = this.win?.app.mobile?.modify(d) ?? d;
		if (this.pty) this.pty.write(d);
		else if (!this.ended) this.pending.push(d);
	}

	async start() {
		await this.inited;
		this.renderLabel();
		const box = this.box;
		const wait = setTimeout(() => !this.pty && this.term.write(`${SGR.dim}waiting for ${box.name} to boot…${SGR.off}`), 400);
		try {
			await box.ready;
		} catch (e) {
			clearTimeout(wait);
			this.term.write(`\r\n${SGR.red}${box.name} failed to start: ${e.message}${SGR.off}\r\n`);
			this.ended = true;
			this.resolveShell(null);
			return this.renderLabel();
		}
		if (this.disposed) return void this.resolveShell(null);
		this.fit();
		let pty;
		try {
			pty = await box.spawnShell({ cols: this.term.cols, rows: this.term.rows });
		} catch (e) {
			clearTimeout(wait);
			this.term.write(`\r\n${SGR.red}could not open a shell: ${e.message}${SGR.off}\r\n`);
			this.ended = true;
			this.resolveShell(null);
			return this.renderLabel();
		}
		clearTimeout(wait);
		if (this.disposed) return void (pty.close().catch(() => {}), this.resolveShell(null));
		this.term.write("\r\x1b[2K");
		this.pty = pty;
		pty.resize(this.term.cols, this.term.rows);
		for (const d of this.pending.splice(0)) pty.write(d);
		pty.output.pipeTo(new WritableStream({ write: (b) => this.term.write(b) })).catch(() => {});
		this.resolveShell(pty);
		TitleWatch.add(this);
		pty.ended.then(() => {
			TitleWatch.remove(this);
			if (this.disposed) return;
			// The shell exited (exit, ^D): its tab goes, like Konsole's.
			this.pty = null;
			this.ended = true;
			this.win?.closeTab(this);
		});
		this.renderLabel();
	}

	copy() {
		const t = this.term.getSelectionText?.() || getSelection()?.toString() || "";
		if (t) navigator.clipboard.writeText(t).catch(() => {});
	}

	async paste() {
		const t = await navigator.clipboard.readText().catch(() => "");
		if (!t) return;
		// Bracketed paste when the program asked for it is wterm's to know; plain text is fine for a shell.
		this.input(t.replace(/\r?\n/g, "\r"));
		this.focus();
	}

	clear() {
		this.term.write("\x1b[H\x1b[2J\x1b[3J");
		this.pty?.write("\x0c");
		this.focus();
	}

	/** Edit the tab's name in place; an empty name goes back to following the shell. */
	rename() {
		const input = h("input", { className: "trename", value: this.custom || this.title, "aria-label": "Tab name" });
		const done = (keep) => {
			if (!input.isConnected) return;
			if (keep) this.custom = input.value.trim();
			input.replaceWith(this.label);
			this.renderLabel();
			this.focus();
		};
		input.addEventListener("keydown", (e) => {
			e.stopPropagation();
			if (e.key === "Enter") done(true);
			else if (e.key === "Escape") done(false);
		});
		input.addEventListener("blur", () => done(true));
		this.label.replaceWith(input);
		input.focus();
		input.select();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.resolveShell(null);
		TitleWatch.remove(this);
		this.pty?.close().catch(() => {});
		this.term.destroy?.();
		this.tabEl.remove();
		this.pane.remove();
	}
}

/**
 * The titles' source: once a second, per box with open shells, one exec()
 * prints for each shell pid its foreground program (when not the shell
 * itself), its directory and its own name (FG_SH).
 */
const FG_SH =
	'for p; do t=; c=; read -r s 2>/dev/null </proc/$p/stat && { set -- ${s##*\\) }; t=$6; }; ' +
	'[ "$t" -gt 0 ] 2>/dev/null && [ "$t" != "$p" ] && read -r c 2>/dev/null </proc/$t/comm; ' +
	'read -r n 2>/dev/null </proc/$p/comm; printf "%s\\t%s\\t%s\\n" "$c" "$(readlink /proc/$p/cwd 2>/dev/null)" "$n"; done';
const HOMES = [["/home/user", "~"], ["/root", "~"]];

export const TitleWatch = {
	tabs: new Set(),
	timer: null,
	add(tab) {
		this.tabs.add(tab);
		this.timer ??= setTimeout(() => this.poll(), 300);
	},
	remove(tab) {
		this.tabs.delete(tab);
	},
	async poll() {
		try {
			if (document.hidden) return;
			const byBox = new Map();
			for (const t of this.tabs) if (t.pty?.pid && !t.disposed) (byBox.get(t.box) ?? byBox.set(t.box, []).get(t.box)).push(t);
			await Promise.all([...byBox].map(async ([box, tabs]) => {
				if (box.state === "stopped" || box.state === "failed") return;
				const r = await box.vm.exec("sh", ["-c", FG_SH, "sh", ...tabs.map((t) => String(t.pty.pid))], { user: "root" }).catch(() => null);
				if (!r) return;
				const lines = r.stdout.split("\n");
				tabs.forEach((t, i) => {
					const [fg = "", cwd = "", shell = ""] = (lines[i] ?? "").split("\t");
					let dir = cwd;
					// An image box's shells are chrooted into its root: show their own paths.
					if (box.root && (dir === box.root || dir.startsWith(box.root + "/"))) dir = dir.slice(box.root.length) || "/";
					for (const [home, tilde] of HOMES) if (dir === home || dir.startsWith(home + "/")) dir = tilde + dir.slice(home.length);
					if (dir.length > 1 && !dir.startsWith("~")) dir = dir.split("/").pop() || "/";
					else if (dir.startsWith("~/")) dir = dir.split("/").pop();
					const sh = shell.trim() || t.shell;
					if (t.fg !== fg.trim() || t.dir !== dir || t.shell !== sh) {
						t.fg = fg.trim();
						t.dir = dir;
						t.shell = sh;
						t.renderLabel();
					}
				});
			}));
		} finally {
			this.timer = this.tabs.size ? setTimeout(() => this.poll(), 1000) : null;
		}
	},
};
