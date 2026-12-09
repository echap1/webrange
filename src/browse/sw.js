// The service worker behind web browser windows (src/ui/browser-window.js).
//
// A browser window is an iframe on a URL under this worker's scope:
//
//   <view base>/src/browse/view/<app>/<win>/<box>/<http|https>/<host[:port]>/<path>?<query>
//
// <app> names the WebRange tab that runs the box, and <win> the window.
// The view base is its own origin where the site can give one (client.js:
// the "webrange-view-origin" meta tag), so a page in a range can't script
// the WebRange tab.
//
// Every request the framed page makes (the page itself, its CSS, scripts
// and images, form posts, fetch/XHR) reaches this worker, which hands it to
// that tab through the tab's bridge (bridge.html, a hidden frame on this
// origin; its URL names the app). The tab sends it over a TCP connection
// out of the box (Box.openTcp), so the request leaves from the box's own
// network stack, and streams the answer back here as the Response.
//
// Requests the page makes outside the view (an absolute path like
// "/style.css", or http://<box address>/...) are mapped onto the same box
// and target: a controlled page's requests all come here, whatever their
// URL. Redirects are rewritten to stay in the view. HTML pages get the view
// runtime (runtime.js) inserted first thing in <head>.

const VIEW = new URL("view/", self.location).href;
importScripts("rewrite.js"); // htmlRewriter, cssRewriter: absolute URLs into the view

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

/** A view URL's parts, or null: { app, win, box, target: URL, prefix }. */
function parseView(href) {
	if (!href?.startsWith(VIEW)) return null;
	const m = /^([^/]+)\/([^/]+)\/([^/]+)\/(https?)\/([^/?#]+)(.*)$/.exec(href.slice(VIEW.length));
	if (!m) return null;
	try {
		return {
			app: decodeURIComponent(m[1]), win: decodeURIComponent(m[2]), box: decodeURIComponent(m[3]),
			target: new URL(`${m[4]}://${m[5]}${m[6].startsWith("/") ? m[6] : `/${m[6]}`}`),
			prefix: `${VIEW}${m[1]}/${m[2]}/${m[3]}/`,
		};
	} catch {
		return null;
	}
}

/** The view URL for a target URL in the same app, window and box. */
const viewOf = (v, target) => `${v.prefix}${target.protocol.slice(0, -1)}/${target.host}${target.pathname}${target.search}${target.hash}`;

// --- the tab's bridge --------------------------------------------------

const bridges = new Map(); // app -> client id
async function bridgeOf(app) {
	const id = bridges.get(app);
	const known = id && (await self.clients.get(id));
	if (known) return known;
	for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
		const u = new URL(c.url);
		if (u.pathname.endsWith("/bridge.html") && u.searchParams.get("app") === app) {
			bridges.set(app, c.id);
			return c;
		}
	}
	return null;
}

// --- the runtime ---------------------------------------------------------

let runtime = null; // { text, hash }
async function getRuntime() {
	if (runtime) return runtime;
	const text = await (await fetch(new URL("runtime.js", self.location), { cache: "no-cache" })).text();
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return (runtime = { text, hash: `'sha256-${btoa(String.fromCharCode(...digest))}'` });
}

// --- requests ------------------------------------------------------------

self.addEventListener("fetch", (e) => {
	const view = parseView(e.request.url);
	if (view) return e.respondWith(guarded(e, view));
	if (e.request.url.startsWith(VIEW)) return e.respondWith(new Response("not a view address", { status: 404 }));
	// Not a view URL: only requests from a framed page are ours to map.
	if (!e.clientId) return;
	e.respondWith((async () => {
		const client = await self.clients.get(e.clientId);
		const from = client && parseView(client.url);
		const url = new URL(e.request.url);
		if (!from) return fetch(e.request);
		let target = null;
		if (url.origin === self.location.origin) target = new URL(url.pathname + url.search, from.target);
		else if (url.protocol === "http:" || url.protocol === "https:") target = url;
		if (!target) return fetch(e.request);
		return proxy(e, { ...from, target });
	})());
});

/** A page in one box's view may load only from that box's view (else a page could use any box of the range). */
async function guarded(e, view) {
	const client = e.clientId && (await self.clients.get(e.clientId));
	const from = parseView(client?.url) ?? (e.request.mode === "navigate" ? parseView(e.request.referrer) : null);
	if (from && (from.box !== view.box || from.app !== view.app))
		return errorPage(view, `A page shown from ${from.box} can't load addresses as ${view.box} sees them.`, "", 403);
	return proxy(e, view);
}

/** Hop the request to the app's tab, which sends it from the box; stream the answer back. */
async function proxy(e, view) {
	const { request } = e;
	const { app, win, box, target } = view;
	const bridge = await bridgeOf(app);
	if (!bridge) return errorPage(view, "The WebRange tab running this box is gone.", "Open the browser window again from that tab.");
	const appOrigin = new URL(bridge.url).searchParams.get("parent") ?? self.location.origin;
	const hasBody = !["GET", "HEAD"].includes(request.method);
	const body = hasBody ? await request.arrayBuffer() : null;
	const referrer = parseView(request.referrer)?.target.href ?? null;
	const ch = new MessageChannel();
	const answer = new Promise((resolve) => {
		let ctl = null;
		ch.port1.onmessage = ({ data: m }) => {
			if (m.t === "head") {
				const stream = new ReadableStream({ start: (c) => (ctl = c), cancel: () => ch.port1.postMessage({ t: "cancel" }) });
				resolve({ head: m, stream });
			} else if (m.t === "data") ctl?.enqueue(new Uint8Array(m.data));
			else if (m.t === "end") { try { ctl?.close(); } catch {} ch.port1.close(); }
			else if (m.t === "error") {
				if (ctl) { try { ctl.error(new Error(m.message)); } catch {} }
				else resolve({ error: m.message });
				ch.port1.close();
			}
		};
	});
	bridge.postMessage({
		t: "webrange-browse", win, box, url: target.href, method: request.method,
		headers: [...request.headers], body, referrer, navigate: request.mode === "navigate",
		// (A download, <a download> or the like, is a navigation to nowhere: no destination.)
		download: request.mode === "navigate" && request.destination === "",
	}, [ch.port2, ...(body ? [body] : [])]);
	const a = await answer;
	if (a.error) return errorPage(view, a.error, `The request went out from ${box}.`, 502, appOrigin);
	const { status, statusText, headers: list } = a.head;
	const headers = new Headers();
	const csp = [];
	for (const [k, v] of list) {
		const key = k.toLowerCase();
		// The frame must load in the WebRange page, and Set-Cookie is the tab's (client.js keeps the box's cookies).
		if (key === "x-frame-options" || key === "set-cookie" || key === "set-cookie2") continue;
		if (key === "content-security-policy") {
			const kept = v.split(";").filter((d) => !/^\s*frame-ancestors\b/i.test(d)).join(";");
			if (kept.trim()) csp.push([k, kept]);
			continue;
		}
		if (key === "location") {
			try {
				const to = new URL(v, target);
				headers.set("location", to.protocol === "http:" || to.protocol === "https:" ? viewOf(view, to) : v);
			} catch {
				headers.set("location", v);
			}
			continue;
		}
		try { headers.append(k, v); } catch {}
	}
	// The WebRange page is cross-origin isolated (COEP require-corp): frames in it must be too.
	headers.set("cross-origin-embedder-policy", "require-corp");
	headers.set("cross-origin-resource-policy", "cross-origin");
	const nullBody = [101, 103, 204, 205, 304].includes(status) || request.method === "HEAD";
	if (nullBody) a.stream.cancel().catch(() => {});
	const ok = status >= 200 && status <= 599;
	let out = nullBody ? null : a.stream;
	const type = headers.get("content-type") ?? "";
	const html = /^\s*(text\/html|application\/xhtml\+xml)/i.test(type);
	const attachment = /^\s*attachment/i.test(headers.get("content-disposition") ?? "") || (request.mode === "navigate" && request.destination === "");
	const rt = html && out && request.mode === "navigate" && !attachment ? await getRuntime() : null;
	// Absolute URLs in pages and style sheets become view URLs (rewrite.js: mixed content on HTTPS sites).
	const toView = (abs) => {
		try {
			const u = new URL(abs);
			return u.protocol === "http:" || u.protocol === "https:" ? viewOf(view, u) : null;
		} catch {
			return null;
		}
	};
	if (rt) {
		out = out.pipeThrough(htmlRewriter(toView)).pipeThrough(injector(scriptTag(rt, view, appOrigin, a.head.cookies)));
		headers.delete("content-length");
	} else if (out && !attachment && /^\s*text\/css/i.test(type)) {
		out = out.pipeThrough(cssRewriter(toView));
		headers.delete("content-length");
	}
	for (const [k, v] of csp) headers.append(k, rt ? allowRuntime(v, rt.hash) : v);
	return new Response(out, { status: ok ? status : 502, statusText: ok ? statusText : `upstream status ${status}`, headers });
}

function scriptTag(rt, view, appOrigin, cookies = []) {
	const cfg = JSON.stringify({ prefix: view.prefix, appOrigin, cookies })
		.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
		.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
	return `<script data-webrange="${cfg}">${rt.text}</script>`;
}

/** A CSP that would block the inline runtime, with the runtime's hash added where scripts are listed. */
function allowRuntime(policy, hash) {
	const dirs = policy.split(";").map((d) => d.trim()).filter(Boolean);
	const name = (d) => d.split(/\s+/)[0].toLowerCase();
	let i = dirs.findIndex((d) => name(d) === "script-src-elem");
	if (i < 0) i = dirs.findIndex((d) => name(d) === "script-src");
	if (i < 0) i = dirs.findIndex((d) => name(d) === "default-src");
	if (i < 0) return policy;
	const parts = dirs[i].split(/\s+/);
	const vals = parts.slice(1).map((v) => v.toLowerCase());
	// 'unsafe-inline' already allows it, unless a hash or nonce (which turn it off) is listed.
	if (vals.includes("'unsafe-inline'") && !vals.some((v) => /^'(sha\d+|nonce)-/.test(v))) return policy;
	dirs[i] = [parts[0], ...parts.slice(1).filter((v) => v.toLowerCase() !== "'none'"), hash].join(" ");
	return dirs.join("; ");
}

/** Insert `tag` after the page's <head> (or <html>, or its doctype, or at the start). */
function injector(tag) {
	const bytes = new TextEncoder().encode(tag);
	let head = new Uint8Array(0);
	let done = false;
	const place = (buf, final) => {
		const s = latin1(buf);
		let m = /<head(\s[^>]*)?>/i.exec(s);
		if (!m && !final && s.length < 8192 && !/<(body|script|link|meta|style|title)\b/i.test(s)) return -1; // wait for more
		if (!m) m = /<html(\s[^>]*)?>/i.exec(s);
		if (!m) m = /<!doctype[^>]*>/i.exec(s);
		// A byte-order mark stays first.
		return m ? m.index + m[0].length : s.startsWith("\xef\xbb\xbf") ? 3 : 0;
	};
	const emit = (ctl, buf, at) => {
		ctl.enqueue(buf.slice(0, at));
		ctl.enqueue(bytes);
		ctl.enqueue(buf.slice(at));
		done = true;
	};
	return new TransformStream({
		transform(chunk, ctl) {
			if (done) return ctl.enqueue(chunk);
			const buf = head.length ? concat(head, chunk) : chunk;
			const at = place(buf, false);
			if (at < 0) head = buf;
			else emit(ctl, buf, at);
		},
		flush(ctl) {
			if (!done) emit(ctl, head, place(head, true));
		},
	});
}

const latin1 = (b) => {
	let s = "";
	for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
	return s;
};

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

async function errorPage(view, message, hint = "", status = 502, appOrigin = null) {
	const { target } = view;
	const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
	let rt = "";
	if (appOrigin) try { rt = scriptTag(await getRuntime(), view, appOrigin); } catch {}
	const html = `<!doctype html><html><head>${rt}<meta charset="utf-8"><title>Can't load ${esc(target.host)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;color:#31363b;background:#fcfcfc;margin:0;padding:48px 32px}
h1{font-size:18px;font-weight:600;margin:0 0 8px}code{font:13px ui-monospace,monospace;background:#eff0f1;padding:1px 5px;border-radius:3px}
p{margin:6px 0;max-width:60ch}.muted{color:#7f8c8d}</style></head>
<h1>Can't load <code>${esc(target.href)}</code></h1><p>${esc(message)}</p>${hint ? `<p class="muted">${esc(hint)}</p>` : ""}`;
	return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8",
		"cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "cross-origin", "x-webrange-error": "1" } });
}
