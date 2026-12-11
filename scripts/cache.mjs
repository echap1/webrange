// Loading and storage: that the server's caching and compression work and
// that a reload downloads (almost) nothing, and that OPFS stays under its
// limit (src/opfs-usage.js). Serves the site, then checks:
//   - every response has an ETag; a revalidation is a 304
//   - a file with a .br sibling goes out as brotli, text is gzipped, a Range
//     request gets the plain bytes, and both decode to the file
//   - booting the default range, then reloading: the reload moves < 1 MB
//   - over the limit, the least recently used OPFS entries go, never the
//     running range's; a half-written entry goes once old
// Run inside `nix develop`: node scripts/cache.mjs [site-root]
// (the built site, `nix build .#site`, has the .br files; a working tree
// only gets them where vendor/ links a vendor build that has them).
import { spawn } from "node:child_process";
import { request } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), root],
	{ env: { ...process.env, PORT: String(port), VIEW_PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const base = `http://localhost:${port}`;

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};

// --- The server ---------------------------------------------------------------
// node:http, not fetch: fetch decodes bodies on its own.
const get = (path, headers = {}) => new Promise((resolve, reject) => {
	request(base + path, { headers }, (res) => {
		const chunks = [];
		res.on("data", (c) => chunks.push(c)).on("end", () => resolve({ status: res.statusCode, h: { get: (k) => res.headers[k] ?? null }, body: Buffer.concat(chunks) }));
	}).on("error", reject).end();
});
const file = (p) => readFileSync(join(root, p));
const wasm = "/vendor/unkernel/unkernel.wasm";
let r = await get("/src/main.js", { "accept-encoding": "gzip" });
const tag = r.h.get("etag");
check("text is gzipped, with an ETag", r.h.get("content-encoding") === "gzip" && /^"[^"]+"$/.test(tag ?? "") && gunzipSync(r.body).equals(file("src/main.js")), `${tag}`);
r = await get("/src/main.js", { "accept-encoding": "gzip", "if-none-match": tag });
check("revalidation is a 304", r.status === 304 && r.body.length === 0, String(r.status));
r = await get("/src/main.js", { "accept-encoding": "identity" });
check("identity when gzip isn't asked for", !r.h.get("content-encoding") && r.body.equals(file("src/main.js")));
r = await get(wasm, { "accept-encoding": "gzip, deflate, br, zstd" });
if (existsSync(join(root, `${wasm}.br`))) {
	check("unkernel.wasm goes out as its .br", r.h.get("content-encoding") === "br" && brotliDecompressSync(r.body).equals(file(wasm)),
		`${r.body.length} bytes for ${file(wasm).length}`);
} else console.log(`skip brotli: no ${wasm}.br under ${root} (build the site: nix build .#site)`);
r = await get(wasm, { "accept-encoding": "br", range: "bytes=100-199" });
check("a Range request gets plain bytes", r.status === 206 && !r.h.get("content-encoding") && r.body.equals(file(wasm).subarray(100, 200)));
r = await get(wasm, { "accept-encoding": "br", range: `bytes=${file(wasm).length + 5}-` });
check("an unsatisfiable Range is a 416", r.status === 416);
const wtag = r.h.get("etag");
r = await get(wasm, { range: "bytes=0-99", "if-none-match": wtag });
check("a Range revalidation is a 304", r.status === 304);
r = await get(wasm, { range: "bytes=0-99", "if-range": '"stale"' });
check("If-Range that no longer matches gets the whole file", r.status === 200 && r.body.length === file(wasm).length);

// --- The page: a reload moves almost nothing ------------------------------------
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
page.on("console", (m) => /\[storage\]/.test(m.text()) && console.log("[page]", m.text()));
// Bytes on the wire per response (pages and their workers): Playwright's request sizes.
let moved = 0, n304 = 0, nreq = 0;
const pending = [];
const big = [];
ctx.on("response", (resp) => {
	if (!resp.url().startsWith(base)) return;
	nreq++;
	if (resp.status() === 304) n304++;
	pending.push(resp.request().sizes().then((sz) => {
		moved += sz.responseBodySize + sz.responseHeadersSize;
		if (sz.responseBodySize > 100e3) big.push(`${resp.url().slice(base.length)} ${(sz.responseBodySize / 1e6).toFixed(1)} MB ${resp.headers()["content-encoding"] ?? ""}`);
	}).catch(() => {}));
});
const settled = async () => { await Promise.all(pending.splice(0)); };
const ready = () => page.waitForFunction(() => window.webrange?.ready, null, { timeout: 240_000 });

await page.goto(base + "/");
await ready();
await page.waitForTimeout(2000);
await settled();
check("first load", nreq > 20, `${(moved / 1e6).toFixed(1)} MB in ${nreq} responses; big: ${big.join("; ")}`);
moved = 0; n304 = 0; nreq = 0; big.length = 0;
await page.reload();
await ready();
await page.waitForTimeout(2000);
await settled();
check("a reload moves under 1 MB", nreq > 20 && moved < 1e6, `${(moved / 1e3).toFixed(0)} KB in ${nreq} responses, ${n304} revalidated (304); big: ${big.join("; ")}`);

// --- OPFS limit -----------------------------------------------------------------
const res = await page.evaluate(async () => {
	const { usage } = await import("/src/opfs-usage.js");
	const root = await navigator.storage.getDirectory();
	const store = await root.getDirectoryHandle("webrange-nix-store-v1");
	const layers = await (await (await root.getDirectoryHandle("webrange-oci-v1", { create: true })).getDirectoryHandle("layers", { create: true }));
	const write = async (dir, name, text) => {
		const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
		await w.write(text);
		await w.close();
	};
	// Old entries: a Nix path and a layer (big on paper: manifests say how big), and a half-written one.
	const old = await store.getDirectoryHandle("zzzz-old-path", { create: true });
	await write(old, "f0", "x");
	await write(old, "manifest.json", JSON.stringify({ v: 1, entries: [{ p: "", t: "f", s: 300e6, f: 0 }] }));
	const layer = await layers.getDirectoryHandle("ab".repeat(32), { create: true });
	await write(layer, "layer.tar", "y");
	await write(layer, "manifest.json", JSON.stringify({ v: 1, entries: [] }));
	const half = await store.getDirectoryHandle("zzzz-half-written", { create: true });
	await write(half, "f0", "z");
	await usage.settle();
	// Age the fakes in the ledger: last used a day ago.
	const ledgerFile = await root.getFileHandle("webrange-opfs-usage-v1.json");
	const ledger = JSON.parse(await (await ledgerFile.getFile()).text());
	const day = Date.now() - 86400e3;
	ledger.entries["nix/zzzz-old-path"].used = day;
	ledger.entries[`oci/${"ab".repeat(32)}`] = { size: 300e6, used: day - 1 };
	await write(root, "webrange-opfs-usage-v1.json", JSON.stringify(ledger));
	const before = await usage.summary();
	localStorage.setItem("webrange.storageLimitGB", "0.2");
	usage.orphanMs = 0;
	const evicted = await usage.settle();
	const after = await usage.summary();
	localStorage.removeItem("webrange.storageLimitGB");
	const has = async (d, n) => d.getDirectoryHandle(n).then(() => true, () => false);
	const own = [...usage.inUse].filter((k) => k.startsWith("nix/"));
	let ownLeft = 0;
	for (const k of own) if (await has(store, k.slice(4))) ownLeft++;
	return { before, after, evicted, own: own.length, ownLeft, old: await has(store, "zzzz-old-path"), layer: await has(layers, "ab".repeat(32)), half: await has(store, "zzzz-half-written") };
});
check("ledger sizes what's there", res.before.nix.count > 1 && res.before.nix.bytes > 300e6, `${res.before.nix.count} paths ${(res.before.nix.bytes / 1e6).toFixed(0)} MB, ${res.before.oci.count} layers`);
check("over the limit, the least recently used go", !res.old && !res.layer, res.evicted.join(", "));
check("the running range's paths stay", res.own > 0 && res.ownLeft === res.own, `${res.ownLeft}/${res.own}`);
check("a half-written entry goes", !res.half);
check("the range still works", (await page.evaluate(async () => (await window.webrange.boxes.get("attacker").vm.exec("sh", ["-c", "nmap --version | head -1"], { user: "root" })).exitCode)) === 0);

await browser.close();
console.log(ok ? "PASS" : "FAILED");
process.exit(ok ? 0 : 1);
