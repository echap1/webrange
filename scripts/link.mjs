// Headless check of range links (config.js encodeConfig/decodeConfig):
// every config comes back from its link character for character, binary
// files ride as raw bytes, big configs go LZMA (#x=) and short ones stay
// deflate (#c=), and old #c= and #z= links still open. Prints link sizes
// for a real binary and big text files: base64 in the deflated YAML (#c=),
// raw bytes deflated (#z=), and what the page uses now. No downloads.
//
//   node scripts/link.mjs [site-root]      (inside `nix develop`)
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 19000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const page = await browser.newPage();
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(`http://localhost:${port}/src/config.js`);

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const roundTrip = (text) => page.evaluate(async (t) => {
	const { encodeConfig, decodeConfig } = await import("/src/config.js");
	const t0 = performance.now();
	const link = await encodeConfig(t);
	const t1 = performance.now();
	const same = (await decodeConfig("#" + link)) === t;
	return { kind: link.slice(0, 2), length: link.length, same, ms: [Math.round(t1 - t0), Math.round(performance.now() - t1)] };
}, text);

const ind = (s, n) => s.split("\n").map((l) => (l ? " ".repeat(n) + l : l)).join("\n");
const wrapped = (b, w = 76) => b.toString("base64").replace(new RegExp(`.{1,${w}}`, "g"), "$&\n").trimEnd();
const box = (files) => `v: 1\n# a comment\nboxes:\n  - name: a\n    files:\n${files}    init: echo hi\n`;

// A real binary (the test browser's own ELF, or this node), and big text files from the repo.
const elf = readFileSync(process.execPath).subarray(0, 300_000);
const small = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

// Layouts of base64 values: each must come back exactly.
const cases = {
	"plain one-line base64": box(`      - path: /a\n        base64: ${small.toString("base64")}\n`),
	"block |- at 76 (the form's)": box(`      - path: /a\n        base64: |-\n${ind(wrapped(elf), 10)}\n`),
	"block | with a trailing newline": box(`      - path: /a\n        base64: |\n${ind(wrapped(small, 60), 10)}\n`),
	"block at the end of the file": `v: 1\nboxes:\n  - name: a\n    files:\n      - path: /a\n        base64: |-\n${ind(wrapped(small), 10)}`,
	"two binaries and a text file": box(`      - path: /a\n        base64: |-\n${ind(wrapped(elf.subarray(0, 20000)), 10)}\n      - path: /t\n        content: |\n${ind("hello\nworld", 10)}\n      - path: /b\n        mode: "755"\n        base64: ${elf.subarray(50000, 60000).toString("base64")}   # trailing comment\n`),
	"odd layout (kept inline)": box(`      - path: /a\n        base64: "${small.toString("base64")}"\n      - path: /b\n        base64: |2-\n${ind(wrapped(small), 10)}\n`),
	"non-canonical base64 (kept inline)": box(`      - path: /a\n        base64: |-\n          AAEC\n          /w==\n          AA==\n`),
	"private-use character already in text": box(`      - path: /a\n        content: ""\n      - path: /b\n        base64: ${small.toString("base64")}\n`),
	"no files": "v: 1\nboxes:\n  - name: a\n",
};
for (const [name, text] of Object.entries(cases)) {
	const r = await roundTrip(text);
	check(`round trip: ${name}`, r.same, `${r.kind} ${r.length} chars`);
}
check("plain configs keep their c= link", (await roundTrip(cases["no files"])).kind === "c=");
check("binaries go as x=", (await roundTrip(cases["block |- at 76 (the form's)"])).kind === "x=" && (await roundTrip(cases["two binaries and a text file"])).kind === "x=");
const def = await page.evaluate(async () => { const { DEFAULT_CONFIG, encodeConfig } = await import("/src/config.js"); return (await encodeConfig(DEFAULT_CONFIG)).slice(0, 2); });
check("the default config stays c= (deflate is shorter for short configs)", def === "c=", def);

// Old c= and z= links still open.
const containerLink = (text) => {
	// z= as PR 20 wrote it: the YAML with base64 blocks as U+E000, how to write them back, their bytes.
	const re = /base64: \|-\n((?: {10}[A-Za-z0-9+/=]+\n?)+)/g;
	const hows = [], blobs = [];
	const rest = text.replace(re, (all, body) => {
		const lines = body.replace(/\n$/, "").split("\n");
		hows.push(["|-", 10, lines[0].length - 10, body.endsWith("\n") ? 1 : 0]);
		blobs.push(Buffer.from(lines.join(""), "base64"));
		return "base64: \uE000";
	});
	const parts = [Buffer.from(rest), Buffer.from(JSON.stringify(hows)), ...blobs];
	const varint = (n) => { const o = []; for (; n >= 128; n = Math.floor(n / 128)) o.push((n & 127) | 128); o.push(n); return Buffer.from(o); };
	return "#z=" + deflateRawSync(Buffer.concat([Buffer.of(1), ...parts.flatMap((p) => [varint(p.length), p])])).toString("base64url");
};
const old = cases["block |- at 76 (the form's)"];
const oldLink = "#c=" + deflateRawSync(Buffer.from(old)).toString("base64url");
check("old c= link with a binary still opens", (await page.evaluate(async (l) => (await import("/src/config.js")).decodeConfig(l), oldLink)) === old);
check("old z= link still opens", (await page.evaluate(async (l) => (await import("/src/config.js")).decodeConfig(l), containerLink(old))) === old);

// Sizes: before is what the link was (c=: base64 in the deflated YAML).
const sizes = [
	["300 KB of an ELF binary", old],
	["README.md as text content", box(`      - path: /README.md\n        content: |\n${ind(readme, 10)}\n`)],
	["README.md uploaded as base64", box(`      - path: /README.md\n        base64: |-\n${ind(wrapped(Buffer.from(readme)), 10)}\n`)],
];
const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;
for (const [name, text] of sizes) {
	const before = "c=" + deflateRawSync(Buffer.from(text)).toString("base64url");
	const z = containerLink(text).length - 1;
	const r = await roundTrip(text);
	console.log(`size ${name}: c= ${kib(before.length)}, z= ${kib(Math.min(z, before.length))}, now ${kib(r.length)} (${r.kind}, ${Math.round((1 - r.length / before.length) * 100)}% smaller than c=; encode ${r.ms[0]} ms, decode ${r.ms[1]} ms)`);
	check(`size ${name}: not longer, round trips`, r.length <= before.length && r.same);
}

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
