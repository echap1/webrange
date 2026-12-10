// Headless check that NAR downloads which come back bad are fetched again:
// garbage bytes (the "invalid zstd data" Ethan saw), a short body, an HTML
// page with status 200, and a 503 each fail the first try and succeed on a
// later one made with cache: "reload"; a 404 fails at once with no retry; a
// NAR that stays bad fails with a message that says what the bytes were.
// A download that stalls is dropped and tried again. A NAR bigger than
// 256 MiB (openjdk 21, 407 MB, which fzstd's one-shot decoder garbled)
// installs, with byte progress while it downloads. Downloads real NARs
// from cache.nixos.org (pinned curl's closure, and openjdk's).
//
//   node scripts/nar-retry.mjs [site-root]      (NODE_USE_ENV_PROXY=1 in the cloud)
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage();
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(`http://localhost:${port}/vendor/pins.json`);

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};

// Each scenario: a fresh in-memory store whose first `bad` NAR fetches of
// every path return `fault`, then the real thing.
const scenario = (fault, bad) => page.evaluate(async ([fault, bad]) => {
	const { NixStore } = await import("/src/nix-store.js");
	const pins = await (await fetch("/vendor/pins.json")).json();
	const logs = [];
	const store = new NixStore((m) => logs.push(m));
	store.stallMs = 2000;
	const tries = new Map();
	const reloads = [];
	store.narFetch = async (url, init = {}) => {
		const n = (tries.get(url) ?? 0) + 1;
		tries.set(url, n);
		if (n > 1) reloads.push(init.cache === "reload");
		if (n > bad) return fetch(url, init);
		switch (fault) {
			case "garbage": return new Response(crypto.getRandomValues(new Uint8Array(4096)));
			case "flipped": {
				const b = new Uint8Array(await (await fetch(url, init)).arrayBuffer());
				b[Math.floor(b.length / 2)] ^= 0xff;
				return new Response(b);
			}
			case "short": {
				const b = new Uint8Array(await (await fetch(url, init)).arrayBuffer());
				return new Response(b.subarray(0, b.length >> 1));
			}
			case "html": return new Response("<!DOCTYPE html><title>captive portal</title>", { headers: { "content-type": "text/html" } });
			case "503": return new Response("busy", { status: 503 });
			case "404": return new Response("gone", { status: 404 });
			case "stall": return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd])); } }));
		}
	};
	try {
		const paths = await store.install([pins.packages.curl]);
		return { ok: true, paths: paths.length, kept: store.memory.size, maxTries: Math.max(...tries.values()), reloads, logs };
	} catch (e) {
		return { ok: false, error: e.message, maxTries: Math.max(...tries.values()), reloads, logs };
	}
}, [fault, bad]);

for (const fault of ["garbage", "flipped", "short", "html", "503", "stall"]) {
	const r = await scenario(fault, 1);
	check(`${fault} once: installs on a retry`, r.ok && r.kept === r.paths && r.maxTries === 2 && r.reloads.every(Boolean), r.error ?? `${r.paths} paths, ${r.reloads.length} retries`);
}
const two = await scenario("garbage", 2);
check("garbage twice: installs on the third try", two.ok && two.maxTries === 3, two.error ?? "");
check("retries are logged", two.logs.some((l) => /fetching it again/.test(l)) && two.logs.some((l) => /fetched on try 3/.test(l)));
const always = await scenario("html", 99);
check("always bad: fails after 4 tries", !always.ok && always.maxTries === 4, always.error);
check("error says what came back", /(not zstd data|was 44 bytes).*DOCTYPE/.test(always.error ?? ""), always.error);
const gone = await scenario("404", 99);
check("404: fails at once, no retry", !gone.ok && gone.maxTries === 1 && /HTTP 404/.test(gone.error ?? ""), gone.error);
const clean = await scenario("garbage", 0);
check("clean: one fetch per path, no retries", clean.ok && clean.maxTries === 1 && clean.logs.length === 0, clean.error ?? "");

// openjdk 21 for aarch64-linux, from the flake's nixpkgs on 2026-12-10: its
// NAR is 407 MB of zstd, past the 256 MiB where fzstd's one-shot decoder fails.
const JDK = "/nix/store/2d26jnpmf0x5jrvmyxd98jaa52cj2bdy-openjdk-21.0.13.1+2";
const big = await page.evaluate(async (jdk) => {
	const { NixStore } = await import("/src/nix-store.js");
	const logs = [];
	const store = new NixStore((m) => logs.push(m));
	const ticks = [];
	const t = performance.now();
	try {
		const paths = await store.install([jdk], (p) => p.phase === "fetch" && ticks.push([p.done, p.bytes]));
		return { ok: true, paths: paths.length, secs: (performance.now() - t) / 1000, ticks, logs };
	} catch (e) {
		return { ok: false, error: e.message, ticks, logs };
	}
}, JDK);
check("openjdk 21 (407 MB NAR) installs, no retries", big.ok && big.logs.length === 0, big.error ?? `${big.paths} paths in ${big.secs?.toFixed(0)} s ${big.logs.join("; ")}`);
const last = big.ticks.at(-1) ?? [0, 0];
const midway = big.ticks.filter(([done, b]) => done === last[0] - 1 && b > 0 && b < last[1]).length;
check("progress moves while the big NAR downloads", midway >= 3, `${midway} updates before it finished`);

await browser.close();
console.log(ok ? "PASS" : "FAILED");
process.exit(ok ? 0 : 1);
