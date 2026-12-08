// A tiny static file server with Range support (the distro image is read
// lazily with range requests). Any static host works the same way; this is
// only for local use: `node scripts/serve.mjs [root]` (default: this repo,
// whose vendor/ the Nix dev shell links), then open http://localhost:8080/.
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PORT ?? 8080);
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
	".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml" };

createServer((req, res) => {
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
		// Cross-origin isolation: SharedArrayBuffer, which amd64 (QEMU) boxes need.
		"cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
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
}).listen(port, () => console.log(`WebRange on http://localhost:${port}/`));
