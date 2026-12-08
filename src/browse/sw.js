// The service worker behind web browser windows (src/ui/browser-window.js).
//
// A browser window is an iframe on a URL under this worker's scope:
//
//   <site>/src/browse/view/<app>/<box>/http/<host[:port]>/<path>?<query>
//
// where <app> is the id of the WebRange tab that runs the box. Every
// request the framed page makes (the page itself, its CSS, scripts and
// images, form posts, fetch/XHR) reaches this worker, which hands it to
// that tab (src/browse/client.js). The tab sends it over a TCP connection
// out of the box (Box.openTcp), so the request leaves from the box's own
// network stack, and streams the answer back here as the Response.
//
// Requests the page makes outside the view (an absolute path like
// "/style.css", or http://<box address>/...) are mapped onto the same box
// and target: a controlled page's requests all come here, whatever their
// URL. Redirects are rewritten to stay in the view.

/** Where views live: the worker's scope (client.js registers it there). */
const VIEW = new URL("view/", self.location).href;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("message", (e) => {
	// A tab asks for its own client id, which its browser windows' URLs carry.
	if (e.data?.t === "whoami") e.ports[0]?.postMessage({ id: e.source?.id ?? null });
});

/** A view URL's parts, or null: { app, box, target: URL }. */
function parseView(href) {
	if (!href?.startsWith(VIEW)) return null;
	const m = /^([^/]+)\/([^/]+)\/(https?)\/([^/?#]+)(.*)$/.exec(href.slice(VIEW.length));
	if (!m) return null;
	try {
		return { app: decodeURIComponent(m[1]), box: decodeURIComponent(m[2]), target: new URL(`${m[3]}://${m[4]}${m[5].startsWith("/") ? m[5] : `/${m[5]}`}`) };
	} catch {
		return null;
	}
}

/** The view URL for a target URL in the same app and box. */
const viewOf = (app, box, target) => `${VIEW}${encodeURIComponent(app)}/${encodeURIComponent(box)}/${target.protocol.slice(0, -1)}/${target.host}${target.pathname}${target.search}${target.hash}`;

self.addEventListener("fetch", (e) => {
	const view = parseView(e.request.url);
	if (view) return e.respondWith(proxy(e.request, view));
	// Not a view URL: only requests from a framed page are ours to map.
	if (!e.clientId) return;
	e.respondWith((async () => {
		const client = await self.clients.get(e.clientId);
		const from = client && parseView(client.url);
		const url = new URL(e.request.url);
		if (!from) return fetch(e.request);
		let target = null;
		if (url.origin === self.location.origin) target = new URL(url.pathname + url.search, from.target);
		else if (url.protocol === "http:") target = url;
		if (!target) return fetch(e.request);
		return proxy(e.request, { app: from.app, box: from.box, target });
	})());
});

/** Hop the request to the app's tab, which sends it from the box; stream the answer back. */
async function proxy(request, { app, box, target }) {
	const tab = await self.clients.get(app);
	if (!tab) return errorPage(target, "The WebRange tab running this box is gone.", "Open the browser window again from that tab.");
	if (target.protocol !== "http:") return errorPage(target, "HTTPS isn't supported yet.", "Web browser windows speak plain HTTP to the range. Try http:// instead.");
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
	tab.postMessage({
		t: "webrange-browse", box, url: target.href, method: request.method,
		headers: [...request.headers], body, referrer,
	}, [ch.port2, ...(body ? [body] : [])]);
	const a = await answer;
	if (a.error) return errorPage(target, a.error, `The request went out from ${box}.`);
	const { status, statusText, headers: list } = a.head;
	const headers = new Headers();
	for (const [k, v] of list) {
		const key = k.toLowerCase();
		// The frame must load in the WebRange page, and Set-Cookie is the tab's (client.js keeps the box's cookies).
		if (key === "x-frame-options" || key === "set-cookie" || key === "set-cookie2") continue;
		if (key === "content-security-policy") {
			const kept = v.split(";").filter((d) => !/^\s*frame-ancestors\b/i.test(d)).join(";");
			if (kept.trim()) headers.append(k, kept);
			continue;
		}
		if (key === "location") {
			try {
				const to = new URL(v, target);
				headers.set("location", to.protocol === "http:" || to.protocol === "https:" ? viewOf(app, box, to) : v);
			} catch {
				headers.set("location", v);
			}
			continue;
		}
		try { headers.append(k, v); } catch {}
	}
	// The WebRange page is cross-origin isolated (COEP require-corp): frames in it must be too.
	headers.set("cross-origin-embedder-policy", "require-corp");
	headers.set("cross-origin-resource-policy", "same-origin");
	const nullBody = [101, 103, 204, 205, 304].includes(status) || request.method === "HEAD";
	if (nullBody) a.stream.cancel().catch(() => {});
	const ok = status >= 200 && status <= 599;
	return new Response(nullBody ? null : a.stream, { status: ok ? status : 502, statusText: ok ? statusText : `upstream status ${status}`, headers });
}

function errorPage(target, message, hint = "") {
	const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
	const html = `<!doctype html><meta charset="utf-8"><title>Can't load ${esc(target.host)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;color:#31363b;background:#fcfcfc;margin:0;padding:48px 32px}
h1{font-size:18px;font-weight:600;margin:0 0 8px}code{font:13px ui-monospace,monospace;background:#eff0f1;padding:1px 5px;border-radius:3px}
p{margin:6px 0;max-width:60ch}.muted{color:#7f8c8d}</style>
<h1>Can't load <code>${esc(target.href)}</code></h1><p>${esc(message)}</p>${hint ? `<p class="muted">${esc(hint)}</p>` : ""}`;
	return new Response(html, { status: 502, headers: { "content-type": "text/html; charset=utf-8",
		"cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "same-origin", "x-webrange-error": "1" } });
}
