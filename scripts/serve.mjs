// A tiny static file server with Range support (the distro image is read
// lazily with range requests). Any static host works the same way; this is
// only for local use: `node scripts/serve.mjs [root]` (default: this repo,
// whose vendor/ the Nix dev shell links), then open http://localhost:8080/.
// It also relays container registries at /_registry/ (registry-proxy.mjs),
// which index.html names, so image boxes work locally out of the box, and
// gives Dockerfile builds their internet at /_egress (egress.mjs).
// The same site is served one port up as well (VIEW_PORT to change, 0 for
// none): web browser windows show pages from there, their own origin
// (index.html's webrange-view-origin, "port+1"), so a page in a range
// can't script the WebRange tab.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { proxyRegistry } from "./registry-proxy.mjs";
import { EGRESS_PATH, egressUpgrade } from "./egress.mjs";

const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PORT ?? 8080);
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
	".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml" };

const REGISTRY_PREFIX = "/_registry/";
const extraHosts = (process.env.WEBRANGE_REGISTRY_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

async function relay(req, res) {
	const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers });
	try {
		const r = await proxyRegistry(request, req.url.slice(REGISTRY_PREFIX.length), { extraHosts });
		res.writeHead(r.status, Object.fromEntries(r.headers));
		if (r.body) Readable.fromWeb(r.body).on("error", () => res.destroy()).pipe(res);
		else res.end();
	} catch (e) {
		res.writeHead(502, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end(`registry proxy: ${e.cause?.message ?? e.message}\n`);
	}
}

const handler = (req, res) => {
	if (req.url.startsWith(REGISTRY_PREFIX)) return void relay(req, res);
	const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
	let file = join(root, path);
	// The built site has the isolation shim beside index.html; a working tree has it in vendor/.
	if (path === "/coi-serviceworker.js") try { statSync(file); } catch { file = join(root, "vendor", path); }
	let st;
	try {
		st = statSync(file);
		if (st.isDirectory()) st = statSync((file = join(file, "index.html")));
	} catch {
		res.writeHead(404).end("not found");
		return;
	}
	const headers = { "content-type": types[extname(file)] ?? "application/octet-stream", "accept-ranges": "bytes", "cache-control": "no-cache",
		// Cross-origin isolation: SharedArrayBuffer, which amd64 (QEMU) boxes need. CORP: the
		// WebRange page frames the view port's pages (another origin, the same site).
		"cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "same-site" };
	const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
	if (m) {
		const start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
		const end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
		res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${st.size}`, "content-length": end - start + 1 });
		if (req.method === "HEAD") return res.end();
		createReadStream(file, { start, end }).pipe(res);
		return;
	}
	res.writeHead(200, { ...headers, "content-length": st.size });
	if (req.method === "HEAD") return res.end();
	createReadStream(file).pipe(res);
};

const upgrade = (req, sock) => {
	if (new URL(req.url, "http://x").pathname === EGRESS_PATH) egressUpgrade(req, sock);
	else sock.destroy();
};
createServer(handler).on("upgrade", upgrade).listen(port, () => console.log(`WebRange on http://localhost:${port}/`));
const viewPort = Number(process.env.VIEW_PORT ?? port + 1);
if (viewPort) createServer(handler).on("error", (e) => console.error(`view port ${viewPort}: ${e.message} (web browser windows will share WebRange's origin)`)).listen(viewPort);
