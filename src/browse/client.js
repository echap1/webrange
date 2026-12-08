// The page side of web browser windows: registers the view service worker
// (sw.js) and answers its requests by sending them from the named box
// (Box.openTcp + http.js). Each box keeps its own cookies, as a browser on
// that box would: the service worker can't hand Set-Cookie to the frame,
// so the jar is here and its cookies go out with the box's requests.

import { request } from "./http.js";

const SW_URL = new URL("./sw.js", import.meta.url);
const VIEW = new URL("./view/", import.meta.url).href;

export class BrowseService {
	/** @param {{ boxes: Map<string, import("../box.js").Box> }} app */
	constructor(app) {
		this.app = app;
		/** box name -> cookie jar */
		this.jars = new Map();
		this.readyP = null;
	}

	/** Register the worker (once), and learn this tab's client id; resolves when views can load. */
	ready() {
		return (this.readyP ??= this.start().catch((e) => {
			this.readyP = null;
			throw e;
		}));
	}

	async start() {
		if (!("serviceWorker" in navigator)) throw new Error("this browser has no service workers (a private window, or not a secure context)");
		navigator.serviceWorker.addEventListener("message", (e) => {
			if (e.data?.t === "webrange-browse") void this.serve(e.data, e.ports[0]);
		});
		navigator.serviceWorker.startMessages();
		const reg = await navigator.serviceWorker.register(SW_URL, { scope: VIEW });
		const sw = reg.active ?? (await activated(reg.installing ?? reg.waiting));
		const ch = new MessageChannel();
		const id = await new Promise((resolve) => {
			ch.port1.onmessage = ({ data }) => resolve(data.id);
			sw.postMessage({ t: "whoami" }, [ch.port2]);
		});
		if (!id) throw new Error("the view service worker didn't answer");
		this.clientId = id;
	}

	/** The iframe URL that shows `target` (http://host[:port]/path) as `box` sees it. */
	viewUrl(boxName, target) {
		const u = new URL(target);
		return `${VIEW}${encodeURIComponent(this.clientId)}/${encodeURIComponent(boxName)}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}${u.hash}`;
	}

	/** A view URL's box and target URL, or null. */
	parseView(href) {
		if (!href?.startsWith(VIEW)) return null;
		const m = /^[^/]+\/([^/]+)\/(https?)\/([^/?#]+)(.*)$/.exec(href.slice(VIEW.length));
		if (!m) return null;
		try {
			return { box: decodeURIComponent(m[1]), target: new URL(`${m[2]}://${m[3]}${m[4].startsWith("/") ? m[4] : `/${m[4]}`}`) };
		} catch {
			return null;
		}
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

function activated(sw) {
	return new Promise((resolve, reject) => {
		if (!sw) return reject(new Error("the view service worker didn't install"));
		if (sw.state === "activated") return resolve(sw);
		sw.addEventListener("statechange", () => {
			if (sw.state === "activated") resolve(sw);
			else if (sw.state === "redundant") reject(new Error("the view service worker failed to install"));
		});
	});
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
