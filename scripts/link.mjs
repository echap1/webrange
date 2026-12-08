// Headless check of range links (config.js encodeConfig/decodeConfig):
// every config comes back from its link character for character, binary
// files ride as raw bytes (#z=) when that is shorter, and old #c= links
// still open. Prints link sizes for a real binary and big text files,
// before (base64 in the deflated YAML) and after. No downloads.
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
	const link = await encodeConfig(t);
	return { kind: link.slice(0, 2), length: link.length, same: (await decodeConfig("#" + link)) === t };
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
check("binaries go as z=", (await roundTrip(cases["block |- at 76 (the form's)"])).kind === "z=" && (await roundTrip(cases["two binaries and a text file"])).kind === "z=");

// Old c= links still open.
const old = cases["block |- at 76 (the form's)"];
const oldLink = "#c=" + deflateRawSync(Buffer.from(old)).toString("base64url");
check("old c= link with a binary still opens", (await page.evaluate(async (l) => (await import("/src/config.js")).decodeConfig(l), oldLink)) === old);

// Sizes: before is what the link was (c=: base64 in the deflated YAML).
const sizes = [
	["300 KB of an ELF binary", old],
	["README.md as text content", box(`      - path: /README.md\n        content: |\n${ind(readme, 10)}\n`)],
	["README.md uploaded as base64", box(`      - path: /README.md\n        base64: |-\n${ind(wrapped(Buffer.from(readme)), 10)}\n`)],
];
for (const [name, text] of sizes) {
	const before = "c=" + deflateRawSync(Buffer.from(text)).toString("base64url");
	const r = await roundTrip(text);
	console.log(`size ${name}: ${(before.length / 1024).toFixed(1)} KiB -> ${(r.length / 1024).toFixed(1)} KiB (${r.kind}, ${Math.round((1 - r.length / before.length) * 100)}% smaller)`);
	check(`size ${name}: not longer, round trips`, r.length <= before.length && r.same);
}

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
