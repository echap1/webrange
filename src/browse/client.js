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

import { request } from "./http.js";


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
		/** window id -> BrowserWindow */
		this.windows = new Map();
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

	jar(boxName) {
		let j = this.jars.get(boxName);
		if (!j) this.jars.set(boxName, (j = new CookieJar()));
		return j;
	}

	/** One request from the worker: send it from the box, stream the answer back on `port`. */
	async serve(m, port) {
		let cancelled = false, conn = null;
		port.onmessage = ({ data }) => {
			if (data.t === "cancel") {
				cancelled = true;
				conn?.close();
			}
		};
		try {
			const box = this.app.boxes.get(m.box);
			if (!box) throw new Error(`There is no box named ${m.box} in this range.`);
			const url = new URL(m.url);
			const jar = this.jar(m.box);
			const headers = m.headers.filter(([k]) => !/^(origin|referer|cookie)$/i.test(k));
			const cookie = jar.header(url);
			if (cookie) headers.push(["Cookie", cookie]);
			if (m.referrer) headers.push(["Referer", m.referrer]);
			if (m.referrer && !["GET", "HEAD"].includes(m.method)) headers.push(["Origin", new URL(m.referrer).origin]);
			try {
				conn = await box.openTcp(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || 80));
			} catch (e) {
				throw new Error(`${m.box} couldn't connect to ${url.host}: ${e.message}`);
			}
			const res = await request(conn, { method: m.method, url, headers, body: m.body ? new Uint8Array(m.body) : null });
			for (const [k, v] of res.headers) if (k.toLowerCase() === "set-cookie") jar.set(url, v);
			port.postMessage({ t: "head", status: res.status, statusText: res.statusText, headers: res.headers });
			// A page without the runtime (not HTML) can't say where its window is: say it here.
			const type = res.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
			if (m.navigate && !(res.status >= 300 && res.status < 400) && !/^\s*(text\/html|application\/xhtml\+xml)/i.test(type))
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
			conn?.close();
			if (!cancelled) port.postMessage({ t: "error", message: e?.message ?? String(e) });
		}
	}
}

/** RFC 6265 cookies, enough for a box's sites: domain and path matching, expiry, host-only cookies. */
export class CookieJar {
	constructor() {
		this.list = [];
	}

	set(url, header) {
		const [pair, ...attrs] = header.split(";");
		const eq = pair.indexOf("=");
		if (eq < 0) return;
		const c = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: url.hostname, hostOnly: true,
			path: defaultPath(url), expires: Infinity };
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
			else if (k === "max-age" && /^-?\d+$/.test(v)) c.expires = Date.now() + Number(v) * 1000;
			else if (k === "expires" && c.expires === Infinity) {
				const t = Date.parse(v);
				if (!Number.isNaN(t)) c.expires = t;
			}
		}
		this.list = this.list.filter((o) => !(o.name === c.name && o.domain === c.domain && o.path === c.path));
		if (c.expires > Date.now()) this.list.push(c);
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
