// Web browser windows: a page as one box would load it, drawn by this
// browser. The window is an iframe on a view URL (src/browse/sw.js), so
// every request the page makes goes out from the box's own network stack
// (src/browse/client.js); nothing needs a browser running in the box.
//
// The frame is on the view origin, so the window can't look inside it: the
// view runtime in each page (src/browse/runtime.js) reports its address and
// title and keeps its navigations in the view, and pages without one (not
// HTML) are located by client.js as they load. The window keeps its own
// back/forward list (of target URLs) and moves through it with
// location.replace(), so the frame never adds entries to the WebRange
// tab's history.

import { $, dragBy, h, raise } from "./dom.js";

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
		this.id = app.browse.addWindow(this);
		this.onMessage = (e) => this.message(e);
		window.addEventListener("message", this.onMessage);
		this.titleEl = h("span", { className: "title" }, "New page");
		this.tlsInfo = new Map(); // origin -> what the box's TLS connection said
		this.lock = h("span", { className: "lock", hidden: true });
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
			name: `webrange-browser-${this.id}`,
			title: `Web page in ${box.name}`,
			// No allow-top-navigation: a page can't navigate the WebRange tab away.
			sandbox: "allow-scripts allow-forms allow-same-origin allow-modals allow-popups allow-downloads allow-pointer-lock",
			onload: () => this.setStatus(null),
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
				this.lock,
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
		if (target.protocol !== "http:" && target.protocol !== "https:") return this.fail(`${target.protocol} addresses can't be opened here: only http:// and https://.`);
		// user:password@host: Basic credentials for that site, sent up front (and kept out of the address).
		if (target.username || target.password) {
			this.browse.setAuth(this.box.name, target, null, decodeURIComponent(target.username), decodeURIComponent(target.password));
			target.username = target.password = "";
		}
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
		this.load(this.browse.viewUrl(this.id, this.box.name, target));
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
		this.setStatus(`Loading ${this.current} from ${this.box.name}…`);
		// A page with the runtime reloads itself (a real reload: POST results, #hash pages); others load again.
		if (this.runtime) this.frame.contentWindow.postMessage({ webrange: 1, t: "reload" }, this.browse.viewOrigin);
		else this.load(this.browse.viewUrl(this.id, this.box.name, this.current));
	}

	/** A message from the framed page's runtime (any page can send these: they only move this window). */
	message(e) {
		if (e.source !== this.frame.contentWindow || e.origin !== this.browse.viewOrigin || !e.data?.webrange) return;
		const m = e.data;
		if (m.t === "loc" && typeof m.href === "string") {
			this.runtime = true;
			this.located(m.href, String(m.title ?? ""));
		} else if (m.t === "cookie" && typeof m.value === "string" && this.sameOrigin(m.url)) {
			this.browse.scriptCookie(this.box.name, m.url, m.value);
		} else if (m.t === "ws" && e.ports[0] && typeof m.url === "string") {
			void this.browse.webSocket(this.box.name, m.url, Array.isArray(m.protocols) ? m.protocols.map(String) : [], this.sameOrigin(m.page) ? m.page : null, e.ports[0]);
		} else if (m.t === "open" && typeof m.url === "string") {
			// A link or window.open() for a new window: this window, for now.
			const t = this.targetOf(m.url);
			if (t) this.navigate(t, true);
		}
	}

	/**
	 * A site asks for HTTP Basic credentials (client.js): a sign-in form over
	 * the page, as a browser would show. Resolves { user, pass } or null.
	 */
	askAuth(url, realm, failed) {
		this.authDone?.(null);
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
				h("p", { className: "muted" }, `Sent from ${this.box.name} as HTTP Basic authentication (not encrypted over http://).`),
				h("div", { className: "btns" },
					h("button", { type: "button", onclick: () => finish(null) }, "Cancel"),
					h("button", { type: "submit", className: "primary" }, "Sign in")),
			);
			form.addEventListener("keydown", (e) => e.key === "Escape" && finish(null));
			this.setStatus(null);
			$(".bbody", this.el).append(form);
			user.focus();
		});
	}

	/** Whether `url` is on the origin this window shows (what a page may speak for). */
	sameOrigin(url) {
		try {
			return !!this.current && new URL(url).origin === new URL(this.current).origin;
		} catch {
			return false;
		}
	}

	/** The box's cookies changed: the page's document.cookie follows. */
	cookiesChanged() {
		if (!this.current || !this.runtime) return;
		const list = this.browse.jar(this.box.name).scriptList(new URL(this.current));
		this.frame.contentWindow?.postMessage({ webrange: 1, t: "cookies", list }, this.browse.viewOrigin);
	}

	/** A view URL's target URL, if it is this window's. */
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

	/** An https: page's connection, from client.js: "version|cipher|verified|subject". */
	secured(origin, info) {
		this.tlsInfo.set(origin, info);
		if (this.current && new URL(this.current).origin === origin) this.renderLock();
	}

	renderLock() {
		let u = null;
		try { u = this.current && new URL(this.current); } catch {}
		this.lock.hidden = u?.protocol !== "https:";
		if (this.lock.hidden) return;
		const [version, cipher, verified, subject] = (this.tlsInfo.get(u.origin) ?? "").split("|");
		const ok = verified === "verified";
		this.lock.className = `lock ${ok ? "ok" : "warn"}`;
		this.lock.textContent = ok ? "🔒" : "⚠";
		this.lock.title = version
			? `${version}, ${cipher}\nCertificate: ${subject || "(no subject)"}\n${ok ? "Verified against the box's CA certificates" : "Not verified by the box's CA certificates (self-signed or unknown issuer): shown anyway, as in a range"}`
			: "Encrypted (TLS from the box)";
		this.lock.setAttribute("aria-label", ok ? "Secure connection" : "Certificate not verified");
	}

	/** The frame is showing `target` (from its runtime, or client.js for pages without one). */
	located(target, title, fromRuntime = true) {
		if (!fromRuntime) this.runtime = false;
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
		this.renderLock();
		this.titleEl.textContent = title.trim() || new URL(target).host;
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
			this.browse.readyP && !this.browse.isolated && this.browse.viewBase
				? h("p", { className: "muted" }, "Pages here share WebRange's own origin (the site has no separate view origin), so a hostile page could script this tab.")
				: null,
		);
		this.start.hidden = false;
		if (!error) this.url.focus();
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		this.authDone?.(null);
		window.removeEventListener("message", this.onMessage);
		this.browse.removeWindow(this.id);
		this.frame.src = "about:blank";
		this.el.remove();
		this.app.browserClosed?.(this);
	}
}
