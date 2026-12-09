// The page side of web browser windows: sets up the view service worker
// (sw.js) through a bridge frame (bridge.html) and answers its requests by
// sending them from the named box (Box.openTcp + http.js). Each box keeps
// its own cookies, as a browser on that box would: the service worker
// can't hand Set-Cookie to the frame, so the jar is here and its cookies
// go out with the box's requests.
//
// Views live on their own origin where the site gives one, so a page in a
// range can't reach into the WebRange tab: the "webrange-view-origin" meta
// tag in index.html names it, either "port+N" (this host, N ports up:
// scripts/serve.mjs serves the site there too) or the URL of this site on
// another origin. Empty, or an origin that doesn't answer, means views on
// this origin (not isolated; the start page says so).

import { BrowseHistory } from "./history.js";
import { HttpConnection, StaleConnection, request } from "./http.js";
import { runWebSocket } from "./ws.js";

const COOKIE_KEY = "webrange-cookies-v1";
/** How long a kept-alive connection to a server may sit unused. */
const IDLE_MS = 30_000;


/** The site's base URL on the view origin, from the meta tag, or null for this origin. */
function viewSite() {
	const v = document.querySelector('meta[name="webrange-view-origin"]')?.content.trim();
	if (!v) return null;
	const site = new URL("../../", import.meta.url); // the site root (src/browse/ is two below it)
	const m = /^port\+(\d+)$/.exec(v);
	if (m) {
		const port = Number(site.port || (site.protocol === "https:" ? 443 : 80)) + Number(m[1]);
		site.port = String(port);
		return site.href;
	}
	try {
		return new URL(v, location.href).href.replace(/\/?$/, "/");
	} catch {
		return null;
	}
}

export class BrowseService {
	/** @param {{ boxes: Map<string, import("../box.js").Box> }} app */
	constructor(app) {
		this.app = app;
		/** box name -> cookie jar */
		this.jars = new Map();
		/** view id -> the browser tab showing it (browser-window.js BrowserTab) */
		this.windows = new Map();
		/** Visits and downloads per box (history.js) */
		this.history = new BrowseHistory();
		/** Idle kept-alive connections: "box|tls|host|port" -> [{ hc, timer }] */
		this.idle = new Map();
		/** box name -> Basic credentials [{ origin, path, realm, header }] (this tab's session only) */
		this.auth = new Map();
		this.nextWin = 1;
		this.appId = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
		this.readyP = null;
		this.isolated = false;
		this.viewOrigin = location.origin;
	}

	/** Set up the bridge and its worker (once); resolves when views can load. */
	ready() {
		return (this.readyP ??= this.start().catch((e) => {
			this.readyP = null;
			throw e;
		}));
	}

	async start() {
		if (!("serviceWorker" in navigator)) throw new Error("this browser has no service workers (a private window, or not a secure context)");
		const site = viewSite();
		const own = new URL("../../", import.meta.url).href;
		if (site && new URL(site).origin !== location.origin) {
			try {
				await this.bridge(new URL("src/browse/", site).href, 6000);
				this.isolated = true;
				return;
			} catch (e) {
				console.warn(`web browser windows: the view origin ${new URL(site).origin} didn't answer (${e.message}); pages will share WebRange's origin`);
				this.bridgeEl?.remove();
			}
		}
		await this.bridge(new URL("src/browse/", own).href, 20000);
	}

	/** Load bridge.html from `base` and wait for its worker. */
	bridge(base, timeout) {
		const url = new URL("bridge.html", base);
		url.searchParams.set("app", this.appId);
		url.searchParams.set("parent", location.origin);
		const origin = url.origin;
		return new Promise((resolve, reject) => {
			const el = (this.bridgeEl = document.createElement("iframe"));
			el.hidden = true;
			el.title = "WebRange view bridge";
			const done = (err) => {
				clearTimeout(timer);
				window.removeEventListener("message", onMsg);
				if (err) reject(err);
				else resolve();
			};
			const timer = setTimeout(() => done(new Error("no answer")), timeout);
			const onMsg = (e) => {
				if (e.source !== el.contentWindow || e.origin !== origin || e.data?.webrangeBridge !== this.appId) return;
				if (e.data.t === "failed") return done(new Error(e.data.message));
				if (e.data.t !== "ready") return;
				const ch = new MessageChannel();
				ch.port1.onmessage = (ev) => {
					if (ev.data?.t === "webrange-browse") void this.serve(ev.data, ev.ports[0]);
				};
				el.contentWindow.postMessage({ webrangeBridge: this.appId, t: "port" }, origin, [ch.port2]);
				this.port = ch.port1;
				this.viewBase = e.data.base;
				this.viewOrigin = origin;
				done();
			};
			window.addEventListener("message", onMsg);
			el.src = url.href;
			document.body.append(el);
		});
	}

	/** A new window's id, for its view URLs. */
	addWindow(win) {
		const id = String(this.nextWin++);
		this.windows.set(id, win);
		return id;
	}

	removeWindow(id) {
		this.windows.delete(id);
	}

	/** The iframe URL that shows `target` (http(s)://host[:port]/path) in window `win` as `box` sees it. */
	viewUrl(win, boxName, target) {
		const u = new URL(target);
		return `${this.viewBase}${this.appId}/${win}/${encodeURIComponent(boxName)}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
	}

	/** A box's cookie jar, kept in localStorage so a reload keeps them (as a browser's profile would). */
	jar(boxName) {
		let j = this.jars.get(boxName);
		if (j) return j;
		let list = [];
		try {
			list = (JSON.parse(localStorage.getItem(COOKIE_KEY) ?? "{}")[boxName] ?? []).map((c) => ({ ...c, expires: c.expires ?? Infinity }));
		} catch {}
		j = new CookieJar(list, () => this.cookiesChanged(boxName));
		this.jars.set(boxName, j);
		return j;
	}

	/** A box's cookies changed: save them, and tell its pages (their document.cookie). */
	cookiesChanged(boxName) {
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => {
			try {
				const all = JSON.parse(localStorage.getItem(COOKIE_KEY) ?? "{}");
				for (const [name, jar] of this.jars) all[name] = jar.list.map((c) => ({ ...c, expires: c.expires === Infinity ? null : c.expires }));
				localStorage.setItem(COOKIE_KEY, JSON.stringify(all));
			} catch {}
		}, 200);
		for (const w of this.windows.values()) if (w.box.name === boxName) w.cookiesChanged();
	}

	/** document.cookie = value, from a page at `url` in a window of `boxName`. */
	scriptCookie(boxName, url, value) {
		this.jar(boxName).set(new URL(url), value, { script: true });
	}

	/**
	 * A WebSocket the page at `page` opened (runtime.js): to `url` from the
	 * box, carried over `port` (ws.js).
	 */
	async webSocket(boxName, url, protocols, page, port) {
		try {
			const box = this.app.boxes.get(boxName);
			const u = new URL(url);
			if (!box) throw new Error(`no box ${boxName}`);
			const tls = u.protocol === "wss:";
			const conn = await box.openTcp(u.hostname.replace(/^\[|\]$/g, ""), Number(u.port || (tls ? 443 : 80)), { tls, servername: u.hostname });
			const cookie = this.jar(boxName).header(new URL(url.replace(/^ws/, "http")));
			await runWebSocket(conn, port, { url: u, protocols, origin: page ? new URL(page).origin : null, cookie, userAgent: navigator.userAgent });
		} catch {
			port.postMessage({ t: "error" });
			port.postMessage({ t: "close", code: 1006, reason: "", wasClean: false });
			port.close();
		}
	}

	/** One request from the worker: send it from the box, stream the answer back on `port`. */
	async serve(m, port) {
		let cancelled = false, res = null;
		port.onmessage = ({ data }) => {
			if (data.t === "cancel") {
				cancelled = true;
				res?.body.cancel().catch(() => {});
			}
		};
		try {
			const box = this.app.boxes.get(m.box);
			if (!box) throw new Error(`There is no box named ${m.box} in this range.`);
			const url = new URL(m.url);
			const jar = this.jar(m.box);
			const headers = m.headers.filter(([k]) => !/^(origin|referer|cookie)$/i.test(k));
			if (m.referrer) headers.push(["Referer", m.referrer]);
			if (m.referrer && !["GET", "HEAD"].includes(m.method)) headers.push(["Origin", new URL(m.referrer).origin]);
			const body = m.body ? new Uint8Array(m.body) : null;
			const ownAuth = headers.some(([k]) => k.toLowerCase() === "authorization");
			for (let tries = 0; ; tries++) {
				const h = [...headers];
				const cookie = jar.header(url);
				if (cookie) h.push(["Cookie", cookie]);
				const auth = !ownAuth && this.authFor(m.box, url);
				if (auth) h.push(["Authorization", auth.header]);
				res = await this.fetchFrom(box, url, { method: m.method, url, headers: h, body });
				for (const [k, v] of res.headers) if (k.toLowerCase() === "set-cookie") jar.set(url, v);
				// HTTP Basic auth for a page: the window asks for a user name and password, as a browser would.
				const challenge = res.status === 401 && !ownAuth && m.navigate && tries < 3 &&
					res.headers.find(([k, v]) => k.toLowerCase() === "www-authenticate" && /^\s*basic\b/i.test(v))?.[1];
				const win = challenge && this.windows.get(m.win);
				if (!win || cancelled) break;
				const realm = /realm\s*=\s*"([^"]*)"/i.exec(challenge)?.[1] ?? /realm\s*=\s*([^\s,]+)/i.exec(challenge)?.[1] ?? "";
				const creds = await win.askAuth(url, realm, !!auth);
				if (!creds || cancelled) break;
				res.body.cancel().catch(() => {});
				this.setAuth(m.box, url, realm, creds.user, creds.pass);
			}
			// The window's padlock: what the box's TLS connection to the site said.
			if (m.navigate && res.tls !== undefined) this.windows.get(m.win)?.secured(url.origin, res.tls);
			// A page's runtime starts with the cookies its document.cookie shows.
			port.postMessage({ t: "head", status: res.status, statusText: res.statusText, headers: res.headers, cookies: m.navigate ? jar.scriptList(url) : undefined });
			const type = res.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
			const disposition = res.headers.find(([k]) => k.toLowerCase() === "content-disposition")?.[1] ?? "";
			const redirect = res.status >= 300 && res.status < 400;
			if (m.navigate && !redirect && (m.download || /^\s*attachment/i.test(disposition))) {
				// A download: the browser saves it, and the window stays on its page.
				const size = Number(res.headers.find(([k]) => k.toLowerCase() === "content-length")?.[1]) || null;
				const d = { url: url.href, name: fileName(disposition, url), size, type: type.split(";")[0].trim() };
				this.history.download(m.box, d);
				this.windows.get(m.win)?.downloading(d);
			} else if (m.navigate && !redirect && !/^\s*(text\/html|application\/xhtml\+xml)/i.test(type))
				// A page without the runtime (not HTML) can't say where its window is: say it here.
				this.windows.get(m.win)?.located(url.href, "", false);
			const reader = res.body.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done || cancelled) break;
				const buf = value.slice().buffer;
				port.postMessage({ t: "data", data: buf }, [buf]);
			}
			if (cancelled) reader.cancel().catch(() => {});
			port.postMessage({ t: "end" });
		} catch (e) {
			res?.body.cancel().catch(() => {});
			if (!cancelled) port.postMessage({ t: "error", message: e?.message ?? String(e) });
		}
	}

	/**
	 * A page's source, for view-source: fetched from the box with its cookies
	 * and credentials, as the page itself was. Resolves { status, statusText,
	 * headers, text, truncated }.
	 */
	async source(boxName, href, limit = 4 << 20) {
		const box = this.app.boxes.get(boxName);
		if (!box) throw new Error(`There is no box named ${boxName} in this range.`);
		const url = new URL(href);
		const jar = this.jar(boxName);
		const headers = [["User-Agent", navigator.userAgent], ["Accept", "text/html,application/xhtml+xml,*/*;q=0.8"]];
		const cookie = jar.header(url);
		if (cookie) headers.push(["Cookie", cookie]);
		const auth = this.authFor(boxName, url);
		if (auth) headers.push(["Authorization", auth.header]);
		const res = await this.fetchFrom(box, url, { method: "GET", url, headers, body: null });
		for (const [k, v] of res.headers) if (k.toLowerCase() === "set-cookie") jar.set(url, v);
		const reader = res.body.getReader();
		const parts = [];
		let n = 0, truncated = false;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			parts.push(value);
			n += value.length;
			if (n >= limit) {
				truncated = true;
				reader.cancel().catch(() => {});
				break;
			}
		}
		const bytes = new Uint8Array(n);
		let at = 0;
		for (const p of parts) bytes.set(p, at), (at += p.length);
		const type = res.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
		const charset = /charset\s*=\s*"?([\w-]+)/i.exec(type)?.[1] ?? "utf-8";
		let text;
		try {
			text = new TextDecoder(charset).decode(bytes.subarray(0, limit));
		} catch {
			text = new TextDecoder().decode(bytes.subarray(0, limit));
		}
		return { status: res.status, statusText: res.statusText, headers: res.headers, text, truncated };
	}

	/**
	 * One request from the box, on a kept-alive connection to the server
	 * where one is free (else a new one): browsers reuse connections, and a
	 * new TCP connection from a box costs a round trip through its kernel.
	 * A reused connection the server has closed meanwhile is retried on a new one.
	 */
	async fetchFrom(box, url, req) {
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const tls = url.protocol === "https:";
		const port = Number(url.port || (tls ? 443 : 80));
		const key = `${box.name}|${tls ? "s" : ""}|${host}|${port}`;
		for (let fresh = false; ; fresh = true) {
			let hc = fresh ? null : this.takeIdle(key, box);
			if (!hc) {
				try {
					hc = new HttpConnection(await box.openTcp(host, port, { tls, servername: host }));
				} catch (e) {
					throw new Error(`${box.name} couldn't connect to ${url.host}: ${e.message}`);
				}
				hc.box = box;
			}
			try {
				const res = await request(hc, req, (reusable) => reusable && this.putIdle(key, hc));
				if (tls) res.tls = hc.conn.tls ?? "";
				return res;
			} catch (e) {
				if (!(e instanceof StaleConnection) || fresh) throw e;
			}
		}
	}

	takeIdle(key, box) {
		const list = this.idle.get(key);
		while (list?.length) {
			const { hc, timer } = list.pop();
			clearTimeout(timer);
			if (!hc.closed && hc.box === box) return hc;
			hc.close();
		}
		return null;
	}

	putIdle(key, hc) {
		let list = this.idle.get(key);
		if (!list) this.idle.set(key, (list = []));
		if (list.length >= 6) return hc.close();
		// Idle connections close after a while, as a browser's do.
		const entry = { hc, timer: setTimeout(() => {
			const i = list.indexOf(entry);
			if (i >= 0) list.splice(i, 1);
			hc.close();
		}, IDLE_MS) };
		list.push(entry);
	}

	/** Saved Basic credentials for a request to `url` from `boxName` (sent up front in the same directory, as browsers do). */
	authFor(boxName, url) {
		const list = this.auth.get(boxName) ?? [];
		return list.filter((a) => a.origin === url.origin && url.pathname.startsWith(a.path)).sort((a, b) => b.path.length - a.path.length)[0] ?? null;
	}

	setAuth(boxName, url, realm, user, pass) {
		let list = this.auth.get(boxName);
		if (!list) this.auth.set(boxName, (list = []));
		const path = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) || "/";
		const bytes = new TextEncoder().encode(`${user}:${pass}`);
		const header = `Basic ${btoa(String.fromCharCode(...bytes))}`;
		const i = list.findIndex((a) => a.origin === url.origin && ((realm != null && a.realm === realm) || a.path === path));
		if (i >= 0) list.splice(i, 1);
		list.push({ origin: url.origin, path, realm, header });
	}
}

/** RFC 6265 cookies, enough for a box's sites: domain and path matching, expiry, host-only cookies. */
export class CookieJar {
	/** @param {() => void} [onChange] */
	constructor(list = [], onChange = () => {}) {
		this.list = list;
		this.onChange = onChange;
	}

	/** A Set-Cookie header (or, with `script`, a document.cookie write, which can't make HttpOnly cookies). */
	set(url, header, { script = false } = {}) {
		const [pair, ...attrs] = header.split(";");
		const eq = pair.indexOf("=");
		if (eq < 0) return;
		const c = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: url.hostname, hostOnly: true,
			path: defaultPath(url), expires: Infinity, httpOnly: false };
		if (!c.name) return;
		for (const a of attrs) {
			const i = a.indexOf("=");
			const k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase(), v = i < 0 ? "" : a.slice(i + 1).trim();
			if (k === "domain" && v) {
				const d = v.replace(/^\./, "").toLowerCase();
				if (!domainMatch(url.hostname, d)) return; // a cookie for another site
				c.domain = d;
				c.hostOnly = false;
			} else if (k === "path" && v.startsWith("/")) c.path = v;
			else if (k === "httponly" && !script) c.httpOnly = true;
			else if (k === "max-age" && /^-?\d+$/.test(v)) c.expires = Date.now() + Number(v) * 1000;
			else if (k === "expires" && c.expires === Infinity) {
				const t = Date.parse(v);
				if (!Number.isNaN(t)) c.expires = t;
			}
		}
		const old = this.list.find((o) => o.name === c.name && o.domain === c.domain && o.path === c.path);
		if (script && old?.httpOnly) return; // scripts can't overwrite HttpOnly cookies
		this.list = this.list.filter((o) => o !== old);
		if (c.expires > Date.now()) this.list.push(c);
		this.onChange();
	}

	/** The cookies a page at `url` sees in document.cookie: those for its host, not HttpOnly ({ name, value, path, expires }). */
	scriptList(url) {
		const now = Date.now();
		return this.list
			.filter((c) => !c.httpOnly && c.expires > now && (c.hostOnly ? c.domain === url.hostname : domainMatch(url.hostname, c.domain)))
			.map((c) => ({ name: c.name, value: c.value, path: c.path, expires: c.expires === Infinity ? null : c.expires }));
	}

	/** The Cookie header for a request to `url`, or "". */
	header(url) {
		const now = Date.now();
		this.list = this.list.filter((c) => c.expires > now);
		return this.list
			.filter((c) => (c.hostOnly ? c.domain === url.hostname : domainMatch(url.hostname, c.domain)) && pathMatch(url.pathname, c.path))
			.sort((a, b) => b.path.length - a.path.length)
			.map((c) => `${c.name}=${c.value}`)
			.join("; ");
	}
}

const domainMatch = (host, d) => host === d || (host.endsWith(`.${d}`) && !/^[\d.]+$/.test(host));
const pathMatch = (p, cp) => p === cp || (p.startsWith(cp) && (cp.endsWith("/") || p[cp.length] === "/"));
function defaultPath(url) {
	const p = url.pathname;
	const i = p.lastIndexOf("/");
	return i <= 0 ? "/" : p.slice(0, i);
}

/** A download's file name: Content-Disposition's filename* or filename, else the URL's last part. */
export function fileName(disposition, url) {
	const star = /filename\*\s*=\s*([\w-]+)'[^']*'([^;]+)/i.exec(disposition);
	if (star) {
		try {
			const v = star[2].trim();
			return clean(/^utf-8$/i.test(star[1]) ? decodeURIComponent(v) : unescape(v));
		} catch {}
	}
	const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(disposition);
	if (plain) return clean((plain[1] ?? plain[2]).replace(/\\(.)/g, "$1").trim());
	const last = decodeURIComponent(url.pathname.split("/").pop() || "") || url.hostname;
	return clean(last);
}

const clean = (n) => n.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 200) || "download";
