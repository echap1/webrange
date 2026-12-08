// Web browser windows: a page as one box would load it, drawn by this
// browser. The window is an iframe on a view URL (src/browse/sw.js), so
// every request the page makes goes out from the box's own network stack
// (src/browse/client.js); nothing needs a browser running in the box.
//
// The window keeps its own back/forward list (of target URLs) and moves
// through it with location.replace(), so the frame never adds entries to
// the WebRange tab's history. Links and forms that point outside the view
// (absolute paths, http://<address>/...) are rewritten as they are clicked
// or submitted, and links that would open a new window or navigate the
// whole tab stay in this one.

import { $, dragBy, h, raise } from "./dom.js";

let nextWin = 1;

export class BrowserWindow {
	/**
	 * @param {import("../box.js").Box} box
	 * @param {object} app  the range (browse, boxes, focusGui(), browserClosed())
	 * @param {{ url?: string, geo?: { x?: number, y?: number, w?: number, h?: number } }} [opts]
	 */
	constructor(box, app, { url = null, geo = {} } = {}) {
		this.box = box;
		this.app = app;
		this.closed = false;
		this.history = [];
		this.at = -1;
		this.titleEl = h("span", { className: "title" }, "New page");
		this.url = h("input", { className: "addr", type: "text", spellcheck: false, autocomplete: "off", placeholder: "Address, as the box would type it: 10.10.0.20, target:8080/admin",
			"aria-label": "Address",
			onkeydown: (e) => {
				if (e.key === "Enter") {
					this.go(this.url.value);
					this.url.blur();
				}
				else if (e.key === "Escape") this.showUrl();
				else return;
				e.preventDefault();
			},
			onfocus: () => this.url.select(),
		});
		this.backBtn = h("button", { className: "nav", title: "Back (Alt+Left)", "aria-label": "Back", onclick: () => this.step(-1) }, "←");
		this.fwdBtn = h("button", { className: "nav", title: "Forward (Alt+Right)", "aria-label": "Forward", onclick: () => this.step(1) }, "→");
		this.reloadBtn = h("button", { className: "nav", title: "Reload (F5)", "aria-label": "Reload", onclick: () => this.reload() }, "⟳");
		this.frame = h("iframe", {
			name: `webrange-browser-${nextWin++}`,
			title: `Web page in ${box.name}`,
			// No allow-top-navigation: a page can't navigate the WebRange tab away.
			sandbox: "allow-scripts allow-forms allow-same-origin allow-modals allow-popups allow-downloads allow-pointer-lock",
			onload: () => this.loaded(),
		});
		this.start = h("div", { className: "start" });
		this.status = h("div", { className: "bstatus", hidden: true });
		this.el = h("section", { className: "win browser", style: { "--vm": box.color }, dataset: { box: box.name } },
			h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
				h("span", { className: "label" }, h("span", { className: "dot" }), box.name),
				this.titleEl,
				h("span", { className: "ctls" },
					h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" })),
					h("button", { className: "ctl close", title: "Close window", "aria-label": "Close window", onclick: () => this.close() }, h("i", { className: "ico close" })),
				),
			),
			h("nav", { className: "urlbar" },
				this.backBtn, this.fwdBtn, this.reloadBtn,
				h("span", { className: "from", title: `Requests go out from ${box.name}, over its own network` }, `from ${box.name}`),
				this.url,
			),
			h("div", { className: "bbody" }, this.frame, this.start, this.status),
		);
		const W = geo.w ?? 760, H = geo.h ?? 540;
		Object.assign(this.el.style, { width: `${W}px`, height: `${H}px`, left: `${geo.x ?? 40}px`, top: `${geo.y ?? 40}px` });
		this.el.addEventListener("pointerdown", () => this.focus(), true);
		this.el.addEventListener("focusin", () => this.focus());
		this.el.addEventListener("keydown", (e) => this.onKey(e));
		dragBy($(".titlebar", this.el), this.el);
		app.desktop.append(this.el);
		this.focus();
		// Single-page apps change their address without loading: follow it.
		this.poll = setInterval(() => this.track(), 700);
		this.renderButtons();
		if (url) this.go(url);
		else this.showStart();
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

	onKey(e) {
		if ((e.ctrlKey && e.key.toLowerCase() === "l") || e.key === "F6") this.url.focus();
		else if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) this.reload();
		else if (e.altKey && e.key === "ArrowLeft") this.step(-1);
		else if (e.altKey && e.key === "ArrowRight") this.step(1);
		else return;
		e.preventDefault();
		e.stopPropagation();
	}

	/** Open what was typed: a URL, host, host:port or host/path, as http://. */
	go(text) {
		text = text.trim();
		if (!text) return;
		let target;
		try {
			target = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`);
		} catch {
			return this.fail(`"${text}" isn't an address.`);
		}
		if (target.protocol !== "http:" && target.protocol !== "https:") return this.fail(`${target.protocol} addresses can't be opened here: only http://.`);
		this.navigate(target.href, true);
	}

	async navigate(target, push) {
		if (push) {
			this.history.splice(this.at + 1, Infinity, target);
			this.at = this.history.length - 1;
		}
		this.current = target;
		// Where this load ends up (after redirects) takes this entry's place.
		this.pending = true;
		this.url.value = target;
		this.start.hidden = true;
		this.frame.hidden = false;
		this.setStatus(`Loading ${target} from ${this.box.name}…`);
		this.renderButtons();
		try {
			await this.browse.ready();
		} catch (e) {
			return this.fail(`Web browser windows need a service worker, and it didn't start: ${e.message}.`);
		}
		const view = this.browse.viewUrl(this.box.name, target);
		// replace(): moving through this window's own list adds nothing to the tab's history.
		try {
			if (this.frame.contentWindow && this.frame.contentWindow.location.href !== "about:blank") this.frame.contentWindow.location.replace(view);
			else this.frame.src = view;
		} catch {
			this.frame.src = view;
		}
	}

	step(d) {
		this.track(); // a link may have moved the frame since the last look
		const i = this.at + d;
		if (i < 0 || i >= this.history.length) return;
		this.at = i;
		this.navigate(this.history[i], false);
	}

	reload() {
		if (!this.current) return;
		try {
			this.setStatus(`Loading ${this.current} from ${this.box.name}…`);
			this.frame.contentWindow.location.reload();
		} catch {
			this.navigate(this.current, false);
		}
	}

	/** The frame finished a load: its address, title, and the hooks that keep its links in the view. */
	loaded() {
		this.setStatus(null);
		let doc;
		try {
			doc = this.frame.contentDocument;
		} catch {
			return;
		}
		if (!doc || this.frame.contentWindow.location.href === "about:blank") return;
		this.track();
		if (doc.webrangeHooked) return;
		doc.webrangeHooked = true;
		const fix = (e) => {
			const a = e.target.closest?.("a[href], area[href]");
			if (!a) return;
			const to = this.mapUrl(a.href);
			if (to) a.href = to;
			if (/^_(blank|top|parent)$/i.test(a.target) || (a.target && a.target !== "_self" && !this.frame.contentWindow.frames[a.target])) a.target = "_self";
		};
		doc.addEventListener("click", fix, true);
		doc.addEventListener("auxclick", fix, true);
		doc.addEventListener("submit", (e) => {
			const f = e.target;
			const to = this.mapUrl(f.action);
			if (to) f.action = to;
			if (/^_(blank|top|parent)$/i.test(f.target)) f.target = "_self";
		}, true);
	}

	/** A URL the framed page asked for, as a view URL (null: it is one already, or not ours to map). */
	mapUrl(href) {
		let u;
		try {
			u = new URL(href);
		} catch {
			return null;
		}
		if (this.browse.parseView(u.href)) return null;
		if (u.origin === location.origin && this.current) return this.browse.viewUrl(this.box.name, new URL(u.pathname + u.search + u.hash, this.current).href);
		if (u.protocol === "http:") return this.browse.viewUrl(this.box.name, u.href);
		return null;
	}

	/** Follow the frame: its target address, title and this window's list. */
	track() {
		let href, title;
		try {
			href = this.frame.contentWindow.location.href;
			title = this.frame.contentDocument?.title;
		} catch {
			return;
		}
		const v = this.browse?.parseView(href);
		if (!v) return;
		const target = v.target.href;
		if (target !== this.current) {
			// A redirect replaces the entry; a link, a form or a script adds one.
			this.current = target;
			if (this.pending && this.at >= 0) this.history[this.at] = target;
			else {
				this.history.splice(this.at + 1, Infinity, target);
				this.at = this.history.length - 1;
			}
			this.renderButtons();
		}
		this.pending = false;
		if (document.activeElement !== this.url) this.url.value = target;
		this.titleEl.textContent = title?.trim() || v.target.host;
	}

	showUrl() {
		this.url.value = this.current ?? "";
		this.url.blur();
	}

	renderButtons() {
		this.backBtn.disabled = this.at <= 0;
		this.fwdBtn.disabled = this.at >= this.history.length - 1;
		this.reloadBtn.disabled = !this.current;
	}

	setStatus(text) {
		this.status.hidden = !text;
		this.status.textContent = text ?? "";
	}

	fail(message) {
		this.setStatus(null);
		this.showStart(message);
	}

	/** The new-window page: the range's web addresses, one click each. */
	showStart(error = null) {
		this.frame.hidden = true;
		if (!error) this.titleEl.textContent = "New page";
		const links = [];
		for (const b of this.app.boxes.values())
			for (const n of b.spec.nics ?? []) links.push({ box: b, ip: n.ip, net: n.net });
		this.start.replaceChildren(
			error ? h("p", { className: "err" }, error) : null,
			h("h2", {}, `Browse from ${this.box.name}`),
			h("p", { className: "muted" }, `Pages load over ${this.box.name}'s own network: its addresses, routes and names (/etc/hosts). Type an address above, or pick a box:`),
			h("ul", { className: "hosts" }, links.map((l) =>
				h("li", {}, h("button", { className: "link", style: { "--vm": l.box.color }, onclick: () => this.go(`http://${l.ip}/`) },
					h("span", { className: "swatch" }), h("b", {}, l.box.name), h("span", { className: "mono" }, ` http://${l.ip}/`), h("span", { className: "muted" }, ` on ${l.net}`))))),
			h("p", { className: "muted" }, "Plain HTTP only for now. Cookies are kept per box while the page is open."),
		);
		this.start.hidden = false;
		if (!error) this.url.focus();
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.poll);
		this.frame.src = "about:blank";
		this.el.remove();
		this.app.browserClosed?.(this);
	}
}
