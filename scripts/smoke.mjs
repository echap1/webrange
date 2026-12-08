// Headless check: serve the site, open it, wait for both boxes, then ping
// and fetch across the virtual switch (window.webrange) and type into the
// terminal windows. Run inside `nix develop` (it sets CHROME and
// PLAYWRIGHT_CORE): `node scripts/smoke.mjs [site-root]`.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

const url = `http://localhost:${port}/`;
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
// NO_OPFS=1: act like a browser that denies OPFS to the page (private window).
if (process.env.NO_OPFS) await page.addInitScript(() => { navigator.storage.getDirectory = () => Promise.reject(new DOMException("denied", "SecurityError")); });
let narCount = 0;
page.on("request", (r) => /\/nar\//.test(r.url()) && narCount++);
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
const t0 = Date.now();
await page.goto(url);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 120_000 });
console.log(`${narCount} NAR downloads. status: ${await page.textContent("#status")} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);

const run = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("sh", ["-c", c]);
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);

const checks = [
	["attacker", "hostname; ip -4 -o addr show eth0"],
	["target", "hostname; ip -4 -o addr show eth0"],
	["attacker", "ping -c 3 -W 2 10.10.0.20"],
	["target", "ping -c 3 -W 2 10.10.0.10"],
	["attacker", "wget -qO- -T 5 http://10.10.0.20/"],
	["target", "ping -c 1 -W 2 attacker"],
	// Bulk TCP: 8 MiB across the bridge (kwnet sends 64 KiB TSO segments).
	["target", "setsid sh -c 'nc -l -p 9000 | wc -c > /tmp/got' </dev/null >/dev/null 2>&1 & sleep 0.3; echo listening"],
	["attacker", "time sh -c 'dd if=/dev/zero bs=64k count=128 2>/dev/null | nc -w 3 target 9000'"],
	["target", "sleep 1; cat /tmp/got; test $(cat /tmp/got) = 8388608"],
	// Nix packages from the shared store, used across the bridge.
	["attacker", "ls -l /usr/local/bin | grep -c /nix/store; tcpdump --version 2>&1 | head -1"],
	["attacker", "nmap -sT -Pn -p 22,80,9000 target"],
];
let ok = true;
for (const [box, cmd] of checks) {
	const r = await run(box, cmd);
	console.log(`\n${box}$ ${cmd}\n${r.out}\n(exit ${r.code})`);
	ok &&= r.code === 0;
}
// The same through the UI: type into the attacker's terminal window.
await page.click(".win:first-of-type .term");
await page.keyboard.type("ping -c 2 target\n");
await page.waitForTimeout(3500);
await page.click(".win:nth-of-type(2) .term");
await page.keyboard.type("ip -4 -o addr show eth0; wget -qO- http://target/\n");
await page.waitForTimeout(2500);
// Reload: the store is in OPFS now, so no NAR is downloaded again.
if (!process.env.NO_OPFS) {
	let nars = 0;
	page.on("request", (r) => /\/nar\//.test(r.url()) && nars++);
	await page.reload();
	await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 120_000 });
	const r = await run("attacker", "nmap --version | head -1");
	console.log(`\nafter reload: ${r.out} (${nars} NAR downloads; status: ${await page.textContent("#status")})`);
	ok &&= r.code === 0 && nars === 0;
}

await page.screenshot({ path: process.env.SHOT ?? "/tmp/webrange.png" });
await browser.close();
console.log(ok ? "\nPASS" : "\nFAIL");
process.exit(ok ? 0 : 1);
