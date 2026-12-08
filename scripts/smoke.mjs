// Headless check: open the page, wait for both boxes, then ping and fetch
// across the virtual switch through the SDK (window.webrange).
// Needs a local Chrome (CHROME=/path/to/chrome) and `npm run serve` running.
import { chromium } from "playwright-core";

const url = process.env.URL ?? "http://localhost:8080/";
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
const t0 = Date.now();
await page.goto(url);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 120_000 });
console.log(`status: ${await page.textContent("#status")} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);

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
await page.screenshot({ path: process.env.SHOT ?? "/tmp/webrange.png" });
await browser.close();
console.log(ok ? "\nPASS" : "\nFAIL");
process.exit(ok ? 0 : 1);
