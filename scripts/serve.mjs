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
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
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

// Caching: every response carries a strong ETag (a hash of the file's
// bytes, so it survives a rebuild that leaves the file unchanged) and
// "no-cache", so a reload costs one 304 per file rather than the bytes;
// Range requests get 304s and If-Range too (Chrome's cache revalidates a
// stored file that way, and drops it on a 206).
// Compression: a precompressed sibling (file.br, which the Nix site build
// writes) is sent when the browser takes br; otherwise text is gzipped on
// the fly. Range requests always get the plain bytes.
const etags = new Map(); // path -> { key, tag }
async function etagOf(file, st) {
	const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
	const hit = etags.get(file);
	if (hit?.key === key) return hit.tag;
	const h = createHash("sha256");
	for await (const chunk of createReadStream(file)) h.update(chunk);
	const tag = `"${h.digest("base64url").slice(0, 27)}"`;
	etags.set(file, { key, tag });
	return tag;
}
const TEXT = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".md", ".yaml", ".yml"]);
const accepts = (req, enc) => (req.headers["accept-encoding"] ?? "").split(",").some((part) => {
	const [name, ...params] = part.trim().split(";");
	const q = params.map((p) => /^\s*q=([\d.]+)/.exec(p)).find(Boolean);
	return name.trim().toLowerCase() === enc && (!q || Number(q[1]) > 0);
});
const matches = (req, tag) => (req.headers["if-none-match"] ?? "").split(",").some((t) => t.trim().replace(/^W\//, "") === tag);
const statOr = (f) => { try { const s = statSync(f); return s.isFile() ? s : null; } catch { return null; } };

const handler = async (req, res) => {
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
	const ext = extname(file);
	const headers = { "content-type": types[ext] ?? "application/octet-stream", "accept-ranges": "bytes", "cache-control": "no-cache",
		// Cross-origin isolation: SharedArrayBuffer, which amd64 (QEMU) boxes need. CORP: the
		// WebRange page frames the view port's pages (another origin, the same site).
		"cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "same-site" };
	let m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
	let tag;
	try {
		tag = await etagOf(file, st);
	} catch {
		res.writeHead(500).end("read error");
		return;
	}
	headers.etag = tag;
	const brFile = statOr(`${file}.br`);
	if (TEXT.has(ext) || brFile) headers.vary = "accept-encoding";
	if (m && req.headers["if-range"] && req.headers["if-range"] !== tag) m = null; // changed since: the whole file
	if (matches(req, tag)) {
		res.writeHead(304, headers).end();
		return;
	}
	if (m) {
		const start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
		const end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
		if (start < 0 || start > end) {
			res.writeHead(416, { ...headers, "content-range": `bytes */${st.size}` }).end();
			return;
		}
		res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${st.size}`, "content-length": end - start + 1 });
		if (req.method === "HEAD") return res.end();
		createReadStream(file, { start, end }).pipe(res);
		return;
	}
	const br = brFile && accepts(req, "br") ? brFile : null;
	const gzip = !br && TEXT.has(ext) && st.size > 1024 && accepts(req, "gzip");
	const enc = br ? "br" : gzip ? "gzip" : null;
	// One ETag for every encoding: unkernel's lazy disk image checks that its
	// ranges and its whole-file prefetch carry the same validator.
	if (enc) headers["content-encoding"] = enc;
	if (!gzip) headers["content-length"] = br ? br.size : st.size;
	res.writeHead(200, headers);
	if (req.method === "HEAD") return res.end();
	const body = createReadStream(br ? `${file}.br` : file).on("error", () => res.destroy());
	if (gzip) body.pipe(createGzip({ level: 6 })).pipe(res);
	else body.pipe(res);
};

const upgrade = (req, sock) => {
	if (new URL(req.url, "http://x").pathname === EGRESS_PATH) egressUpgrade(req, sock);
	else sock.destroy();
};
createServer(handler).on("upgrade", upgrade).listen(port, () => console.log(`WebRange on http://localhost:${port}/`));
const viewPort = Number(process.env.VIEW_PORT ?? port + 1);
if (viewPort) createServer(handler).on("error", (e) => console.error(`view port ${viewPort}: ${e.message} (web browser windows will share WebRange's origin)`)).listen(viewPort);
