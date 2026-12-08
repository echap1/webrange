// Headless check of boxes on several subnets: four boxes on three networks,
// joined by two routers (eth1 on each comes from tapvsock):
//
//   a (dmz) ── r1 (dmz, core) ── r2 (core, far) ── c (far)
//
// Checks names, ping end to end both ways, TCP between routers over eth1,
// and bulk TCP end to end in both directions (through two routed hops).
//
// Run inside `nix develop` (it sets CHROME and PLAYWRIGHT_CORE):
//   node scripts/multinet.mjs [site-root]
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encodeRange } from "../src/range.js";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

const spec = {
	v: 1,
	networks: [
		{ name: "dmz", subnet: "10.1.0.0/24" },
		{ name: "core", subnet: "10.2.0.0/24" },
		{ name: "far", subnet: "10.3.0.0/24" },
	],
	boxes: [
		{ name: "a", distro: "alpine", color: "#d9480f", nics: [{ net: "dmz", ip: "10.1.0.10" }] },
		{ name: "r1", distro: "alpine", color: "#1971c2", nics: [{ net: "dmz", ip: "10.1.0.1" }, { net: "core", ip: "10.2.0.1" }] },
		{ name: "r2", distro: "alpine", color: "#2f9e44", nics: [{ net: "core", ip: "10.2.0.2" }, { net: "far", ip: "10.3.0.1" }] },
		{ name: "c", distro: "alpine", color: "#9c36b5", nics: [{ net: "far", ip: "10.3.0.10" }] },
	],
};

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const run = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("sh", ["-c", c], { user: "root" });
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);

const t0 = Date.now();
await page.goto(`http://localhost:${port}/#${await encodeRange(spec)}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 180_000 });
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true);

const addrs = await run("r1", "ip -4 -o addr show | awk '{print $2, $4}'");
check("r1 has eth0 and eth1", /eth0 10\.1\.0\.1\/24/.test(addrs.out) && /eth1 10\.2\.0\.1\/24/.test(addrs.out), addrs.out.replace(/\n/g, " | "));
check("r1 forwards", (await run("r1", "cat /proc/sys/net/ipv4/ip_forward")).out === "1");
const routes = await run("a", "ip route");
check("a routes far via r1", /10\.3\.0\.0\/24 via 10\.1\.0\.1/.test(routes.out), routes.out.replace(/\n/g, " | "));

check("ping r1 -> r2 over eth1", (await run("r1", "ping -c 2 -W 2 10.2.0.2")).code === 0);
check("ping a -> c (two hops)", (await run("a", "ping -c 2 -W 3 c")).code === 0);
check("ping c -> a (two hops)", (await run("c", "ping -c 2 -W 3 a")).code === 0);

async function tcp(from, to, toIp, mib) {
	await run(to, "rm -f /tmp/got; setsid sh -c 'nc -l -p 9000 | wc -c > /tmp/got' </dev/null >/dev/null 2>&1 & sleep 0.3");
	const t = Date.now();
	await run(from, `dd if=/dev/zero bs=64k count=${mib * 16} 2>/dev/null | nc -w 5 ${toIp} 9000`);
	const secs = (Date.now() - t) / 1000;
	const got = (await run(to, "for i in $(seq 30); do [ -s /tmp/got ] && break; sleep 0.2; done; cat /tmp/got")).out;
	check(`${mib} MiB TCP ${from} -> ${to}`, got === String(mib << 20), `${got} bytes in ${secs.toFixed(1)} s`);
	return secs;
}
await tcp("r1", "r2", "10.2.0.2", 4);
await tcp("r2", "r1", "10.2.0.1", 4);
await tcp("a", "c", "10.3.0.10", 4);
await tcp("c", "a", "10.1.0.10", 4);
await run("c", "setsid sh -c 'echo hi-from-c | nc -l -p 8080' </dev/null >/dev/null 2>&1 & sleep 0.3");
check("short TCP exchange a -> c by name", (await run("a", "nc -w 3 c 8080 </dev/null")).out === "hi-from-c");

// UI: the sidebar lists every card; Settings adds one and the range restarts with it
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
await page.click(".boxtab:has-text('r1')");
const detail = await page.textContent("#sidebar .detail");
check("sidebar lists r1's cards", /eth0\s*10\.1\.0\.1 on dmz/.test(detail) && /eth1\s*10\.2\.0\.1 on core/.test(detail), detail.slice(0, 120));
await page.screenshot({ path: `${shots}multinet-sidebar.png` });
await page.click("#settings");
await page.click("dialog .list button:has-text('r1')");
check("Settings shows r1's two cards", (await page.locator("dialog .nicrow").count()) === 2);
await page.screenshot({ path: `${shots}multinet-settings.png` });
await page.click("dialog .list button:has-text('c')");
await page.click("dialog .nicfoot button:has-text('Add network card')");
check("adding a card to c", (await page.locator("dialog .nicrow").count()) === 2);
await page.click("dialog footer .primary");
await page.waitForTimeout(500);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 180_000 });
const cAddrs = await run("c", "ip -4 -o addr show eth1 | awk '{print $4}'");
check("c has eth1 after restart", /^10\.1\.0\.\d+\/24$/.test(cAddrs.out), cAddrs.out);
check("c reaches a directly over its new card", (await run("c", "ping -c 2 -W 2 10.1.0.10")).code === 0);

const snmp = await run("r1", "awk '/^Tcp:/{print}' /proc/net/snmp | tail -1");
console.log("r1 Tcp counters:", snmp.out);

await browser.close();
console.log(ok ? "\nPASS" : "\nFAIL");
process.exit(ok ? 0 : 1);
