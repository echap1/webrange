// The phone layout. On a narrow screen (or a phone turned sideways) there
// is no window manager: the window last brought to the front fills the
// page, the others wait behind it, and a drawer (the status sidebar, with
// the open windows listed at its top and the top bar's buttons) switches
// between them. A row of extra keys (Esc, Tab, Ctrl, Alt, arrows...) sits
// above the on-screen keyboard while a terminal is in front.
//
// Nothing here changes how windows are made: they keep their desktop
// geometry, which CSS overrides while the page has the `mobile` class, so
// turning a phone into a desktop-sized window puts everything back.

import { $, fill, h, raise, raiseHooks } from "./dom.js";

/** Phones: narrow, or short and touch (a phone held sideways). */
const QUERY = "(max-width: 760px), (pointer: coarse) and (max-height: 520px)";

const KEYS = [
	{ label: "Esc", data: "\x1b" },
	{ label: "Tab", data: "\t" },
	{ label: "Ctrl", mod: "ctrl" },
	{ label: "Alt", mod: "alt" },
	{ label: "←", key: "ArrowLeft", aria: "Left" },
	{ label: "↓", key: "ArrowDown", aria: "Down" },
	{ label: "↑", key: "ArrowUp", aria: "Up" },
	{ label: "→", key: "ArrowRight", aria: "Right" },
	{ label: "|", data: "|" },
	{ label: "~", data: "~" },
	{ label: "/", data: "/" },
	{ label: "-", data: "-" },
	{ label: "Home", key: "Home" },
	{ label: "End", key: "End" },
	{ label: "PgUp", key: "PageUp" },
	{ label: "PgDn", key: "PageDown" },
	{ label: "Paste", paste: true },
];

/** A character typed with Ctrl held: the control code a terminal sends for it. */
function ctrlOf(c) {
	if (c === " " || c === "@" || c === "2") return "\x00";
	if (c === "?" || c === "8") return "\x7f";
	const u = c.toUpperCase().charCodeAt(0);
	if (u >= 64 && u <= 95) return String.fromCharCode(u - 64);
	if (c >= "3" && c <= "7") return String.fromCharCode(c.charCodeAt(0) - 24); // ^3 = ESC ... ^7 = ^_
	return c;
}

export class MobileShell {
	constructor(app) {
		this.app = app;
		this.on = false;
		/** Windows (.win elements) in the order they were last raised: the last visible one is in front. */
		this.mru = [];
		this.front = null;
		this.mods = { ctrl: false, alt: false };
		this.observed = new WeakSet();
		this.desktop = app.desktop;
		this.sidebar = $("#sidebar");

		// Top bar: the drawer's button, what's in front, and a keyboard and a close button for it.
		this.titleEl = h("div", { id: "mtitle", className: "monly" });
		this.kbdBtn = h("button", { id: "mkbd", className: "monly", title: "Show or hide the keyboard", "aria-label": "Keyboard",
			onpointerdown: (e) => e.preventDefault(), onmousedown: (e) => e.preventDefault(), onclick: () => this.toggleKeyboard() }, "⌨");
		this.closeBtn = h("button", { id: "mclose", className: "monly", title: "Close this window", "aria-label": "Close window",
			onclick: () => this.closeFront() }, h("i", { className: "ico close" }));
		this.navBtn = h("button", { id: "mnavbtn", className: "monly", title: "Boxes and windows", "aria-label": "Boxes and windows",
			"aria-expanded": "false", onclick: () => this.toggleDrawer() }, h("span", { className: "burger" }, h("i"), h("i"), h("i")));
		const bar = $("#bar");
		bar.prepend(this.navBtn);
		$("#status").before(this.titleEl);
		bar.append(this.kbdBtn, this.closeBtn);

		// The drawer's own part, above the boxes: the top bar's buttons and the open windows.
		this.winList = h("ul", { className: "mwins" });
		this.actions = h("div", { className: "mactions" });
		this.nav = h("div", { className: "mnav monly" },
			h("div", { className: "mhead" },
				h("div", { className: "brand" }, h("span", { className: "logo", "aria-hidden": "true" }, h("i"), h("i")), "WebRange"),
				h("button", { className: "x", "aria-label": "Close the drawer", onclick: () => this.toggleDrawer(false) }, h("i", { className: "ico close" })),
			),
			this.actions,
			h("h2", {}, "Windows"),
			this.winList,
		);
		this.sidebar.prepend(this.nav);
		this.scrim = h("div", { id: "mscrim", className: "monly", onclick: () => this.toggleDrawer(false) });
		$("#main").append(this.scrim);

		// The extra keys, above the on-screen keyboard.
		this.keysEl = h("div", { id: "mkeys", className: "monly", role: "toolbar", "aria-label": "Extra keys" },
			KEYS.map((k) => {
				const b = h("button", { tabIndex: -1, "aria-label": k.aria ?? k.label, dataset: k.mod ? { mod: k.mod } : {},
					// Keep the terminal's focus (and so the keyboard) where it is.
					onpointerdown: (e) => e.preventDefault(), onmousedown: (e) => e.preventDefault(),
					onclick: () => this.press(k) }, k.label);
				if (k.mod) this[`${k.mod}Btn`] = b;
				return b;
			}));
		$("#main").after(this.keysEl);

		raiseHooks.add((el) => this.raised(el));
		// Windows come and go as children of the desktop (GUI apps' in their layer), and hide by attribute.
		// Not every change below: terminals are DOM text, rewritten as they print.
		this.mo = new MutationObserver(() => this.sync());
		this.mo.observe(this.desktop, { childList: true });
		this.attrs = new MutationObserver(() => this.sync());
		this.attrs.observe(this.desktop, { subtree: true, attributes: true, attributeFilter: ["hidden", "open"] });
		this.mq = matchMedia(QUERY);
		this.mq.addEventListener("change", () => this.set(this.mq.matches));
		const vv = window.visualViewport;
		const fitViewport = () => {
			// The on-screen keyboard shrinks the visual viewport (iOS doesn't resize the page): fit the page to it.
			const r = document.documentElement.style;
			r.setProperty("--app-h", `${Math.round(vv ? vv.height : innerHeight)}px`);
			r.setProperty("--app-top", `${Math.round(vv ? vv.offsetTop : 0)}px`);
		};
		vv?.addEventListener("resize", fitViewport);
		vv?.addEventListener("scroll", fitViewport);
		addEventListener("resize", fitViewport);
		fitViewport();
		this.set(this.mq.matches);
	}

	set(on) {
		this.on = on;
		document.documentElement.classList.toggle("mobile", on);
		if (!on) {
			this.toggleDrawer(false);
			for (const el of this.desktop.querySelectorAll(".win.mfront")) el.classList.remove("mfront");
			clearInterval(this.timer);
			this.timer = null;
			return;
		}
		// GUI apps: maximized, the way they fill the page here.
		for (const b of this.app.boxes.values()) for (const f of b.gui?.frames?.values() ?? []) if (!f.maximized) f.toggleMax();
		// Titles change as shells run things: keep the bar's in step.
		this.timer ??= setInterval(() => this.renderBar(), 1000);
		this.sync({ force: true });
	}

	raised(el) {
		if (!el.classList?.contains("win")) return;
		const i = this.mru.indexOf(el);
		if (i >= 0) this.mru.splice(i, 1);
		this.mru.push(el);
		this.sync({ raised: true });
	}

	visible(el) {
		return el.isConnected && !el.hidden && (el.tagName !== "DIALOG" || el.open) && !el.parentElement.closest("[hidden]");
	}

	/** Windows open now (front last), in the order they were raised. */
	windows() {
		for (const layer of this.desktop.querySelectorAll(":scope > .gui-layer")) {
			if (this.observed.has(layer)) continue;
			this.observed.add(layer);
			this.mo.observe(layer, { childList: true });
		}
		const all = [...this.desktop.querySelectorAll(".win")].filter((el) => this.visible(el));
		this.mru = this.mru.filter((el) => el.isConnected);
		for (const el of all) if (!this.mru.includes(el)) this.mru.unshift(el);
		return this.mru.filter((el) => all.includes(el));
	}

	/** Which window is in front, after windows opened, closed, showed or hid. */
	sync({ force = false, raised = false } = {}) {
		if (!this.on) return;
		const wins = this.windows();
		const front = wins.at(-1) ?? null;
		if (front !== this.front || force) {
			this.front?.classList.remove("mfront");
			this.front = front;
			front?.classList.add("mfront");
			// A window brought up (not one left in front by a close) is what the user went for.
			if (raised) this.toggleDrawer(false);
			// The newly shown terminal measures itself (it may have been laid out at its desktop size).
			requestAnimationFrame(() => this.frontTerm()?.active?.fit());
		}
		this.renderBar();
		if (this.sidebar.classList.contains("open")) this.renderDrawer(wins);
	}

	/** The terminal window in front, if a terminal is. */
	frontTerm() {
		return this.front ? [...this.app.windows].find((w) => w.el === this.front) ?? null : null;
	}

	describe(el) {
		const label = el.querySelector(":scope > .titlebar .label")?.textContent || el.dataset.box || "Window";
		const title = el.querySelector(":scope > .titlebar .title")?.textContent || "";
		const color = el.style.getPropertyValue("--vm") || "#868e96";
		return { label, title: title.replace(new RegExp(` — ${label}$`), ""), color };
	}

	renderBar() {
		if (!this.on) return;
		const el = this.front;
		const term = this.frontTerm();
		this.keysEl.hidden = !term;
		this.kbdBtn.hidden = !term;
		this.closeBtn.hidden = !el;
		if (!el) return void fill(this.titleEl, h("span", { className: "t" }, "No window open"));
		const d = this.describe(el);
		const key = `${d.label}\n${d.title}\n${d.color}`;
		if (this.titleKey === key) return;
		this.titleKey = key;
		fill(this.titleEl,
			h("span", { className: "label", style: { "--vm": d.color } }, h("span", { className: "dot" }), d.label),
			d.title && h("span", { className: "t" }, d.title));
	}

	renderDrawer(wins = this.windows()) {
		const app = this.app;
		const click = (sel) => () => $(sel).click();
		fill(this.actions,
			h("button", { className: "primary", onclick: () => app.openSettings() }, "Settings"),
			app.ctfWin && h("button", { onclick: () => app.ctfWin.show() }, $("#ctf").textContent),
			app.readmeWin && h("button", { onclick: () => app.readmeWin.show() }, "README"),
			h("button", { onclick: click("#share") }, "Copy range link"),
		);
		fill(this.winList, wins.length
			? [...wins].reverse().map((el) => {
				const d = this.describe(el);
				return h("li", { className: el === this.front ? "on" : "", style: { "--vm": d.color } },
					h("button", { className: "go", onclick: () => this.show(el) },
						h("span", { className: "swatch" }),
						h("span", { className: "who" }, h("b", {}, d.label), d.title && h("small", {}, d.title))),
					h("button", { className: "x", "aria-label": `Close ${d.label} ${d.title}`, onclick: () => this.close(el) }, h("i", { className: "ico close" })));
			})
			: h("li", { className: "empty" }, "None open. Tap a box below for a terminal."));
	}

	/** Bring a window to the front (focusing it the way a click would). */
	show(el) {
		const app = this.app;
		const obj = [...app.windows, ...app.browsers].find((w) => w.el === el)
			?? [app.ctfWin, app.readmeWin].find((w) => w?.el === el);
		if (obj) obj.focus(false);
		else if (el === app.settings?.dialog) app.settings.focus();
		else raise(el);
		this.toggleDrawer(false);
	}

	close(el) {
		el.querySelector(":scope > .titlebar .ctl.close")?.click();
	}

	closeFront() {
		if (this.front) this.close(this.front);
	}

	/** A box's tab in the drawer: its terminal (a new one if it has none). */
	openBox(box) {
		this.app.sidebar.select(box);
		const w = this.app.lastWindow.get(box);
		if (w && !w.closed) w.focus(false);
		else this.app.newWindow(box);
		this.toggleDrawer(false);
	}

	toggleDrawer(open = !this.sidebar.classList.contains("open")) {
		if (open) this.renderDrawer();
		this.sidebar.classList.toggle("open", open);
		this.scrim.classList.toggle("open", open);
		this.navBtn.setAttribute("aria-expanded", String(open));
	}

	toggleKeyboard() {
		const tab = this.frontTerm()?.active;
		if (!tab) return;
		const ta = tab.pane.querySelector("textarea");
		if (ta && document.activeElement === ta) ta.blur();
		else tab.focus();
	}

	/** An extra key. */
	press(k) {
		const tab = this.frontTerm()?.active;
		if (k.mod) {
			this.mods[k.mod] = !this.mods[k.mod];
			this.renderMods();
			return;
		}
		if (!tab) return;
		if (k.paste) return void tab.paste();
		if (k.key) {
			// Through wterm's own key handling, so the sequence follows the terminal's modes (application cursor keys...).
			const ta = tab.pane.querySelector("textarea");
			const init = { key: k.key, code: k.key, bubbles: true, cancelable: true, ctrlKey: this.mods.ctrl, altKey: this.mods.alt };
			if (ta) {
				ta.dispatchEvent(new KeyboardEvent("keydown", init));
				ta.dispatchEvent(new KeyboardEvent("keyup", init));
			}
			this.clearMods();
			return;
		}
		tab.input(this.modify(k.data));
	}

	/** Input from the keyboard, with a latched Ctrl or Alt applied (and then released). */
	modify(d) {
		if (!this.mods.ctrl && !this.mods.alt) return d;
		if (this.mods.ctrl && d.length === 1) d = ctrlOf(d);
		if (this.mods.alt) d = "\x1b" + d;
		this.clearMods();
		return d;
	}

	clearMods() {
		this.mods.ctrl = this.mods.alt = false;
		this.renderMods();
	}

	renderMods() {
		this.ctrlBtn.classList.toggle("on", this.mods.ctrl);
		this.altBtn.classList.toggle("on", this.mods.alt);
	}
}
