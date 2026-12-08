// Headless check of amd64 (x86-64, QEMU) boxes beside arm64 (unkernel) ones:
//
//   arm (arm64, lan) ── x86 (amd64, lan + back; routes) ── far (arm64, back)
//
// Checks each box's CPU, ping and names both ways across engines, bulk TCP
// both ways (unkernel's TSO frames and partial checksums into QEMU's card),
// routing through the x86 box to a second network, an x86_64 Nix package
// (nmap) scanning an arm64 box, and a terminal on the x86 box.
//
// Run inside `nix develop` (it sets CHROME and PLAYWRIGHT_CORE):
//   node scripts/x86.mjs [site-root]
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
		{ name: "lan", subnet: "10.10.0.0/24" },
		{ name: "back", subnet: "10.20.0.0/24" },
	],
	boxes: [
		{ name: "arm", distro: "alpine", color: "#d9480f", nics: [{ net: "lan", ip: "10.10.0.10" }] },
		{ name: "x86", distro: "alpine", arch: "amd64", color: "#1971c2", memoryMiB: 384,
			nics: [{ net: "lan", ip: "10.10.0.20" }, { net: "back", ip: "10.20.0.1" }], packages: ["nmap"] },
		{ name: "far", distro: "alpine", color: "#2f9e44", nics: [{ net: "back", ip: "10.20.0.10" }] },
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
check("page is cross-origin isolated", await page.evaluate(() => self.crossOriginIsolated));
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 400_000 });
const states = await page.evaluate(() => [...window.webrange.boxes.values()].map((b) => `${b.name}:${b.state}${b.error ? ` (${b.error})` : ""}`));
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, states.every((s) => s.endsWith(":running")), states.join(" "));

check("arm is aarch64", (await run("arm", "uname -m")).out === "aarch64");
check("x86 is x86_64", (await run("x86", "uname -m")).out === "x86_64");
check("x86 has no apk (Nix only)", (await run("x86", "command -v apk || ls /etc/apk /sbin/apk 2>/dev/null")).out === "");
const addrs = await run("x86", "ip -4 -o addr show | awk '{print $2, $4}'");
check("x86 has eth0 and eth1", /eth0 10\.10\.0\.20\/24/.test(addrs.out) && /eth1 10\.20\.0\.1\/24/.test(addrs.out), addrs.out.replace(/\n/g, " | "));
check("ping arm -> x86", (await run("arm", "ping -c 2 -W 3 x86")).code === 0);
check("ping x86 -> arm", (await run("x86", "ping -c 2 -W 3 arm")).code === 0);
check("ping arm -> far through x86", (await run("arm", "ping -c 2 -W 5 far")).code === 0);

async function tcp(from, to, toIp, mib) {
	await run(to, "rm -f /tmp/got; setsid sh -c 'nc -l -p 9000 | wc -c > /tmp/got' </dev/null >/dev/null 2>&1 & sleep 0.5");
	const t = Date.now();
	await run(from, `dd if=/dev/zero bs=64k count=${mib * 16} 2>/dev/null | nc -w 5 ${toIp} 9000`);
	const secs = (Date.now() - t) / 1000;
	const got = (await run(to, "for i in $(seq 50); do [ -s /tmp/got ] && break; sleep 0.2; done; cat /tmp/got")).out;
	check(`${mib} MiB TCP ${from} -> ${to}`, got === String(mib << 20), `${got} bytes in ${secs.toFixed(1)} s`);
}
await tcp("arm", "x86", "10.10.0.20", 4);
await tcp("x86", "arm", "10.10.0.10", 4);
await tcp("arm", "far", "10.20.0.10", 2);
await tcp("far", "arm", "10.10.0.10", 2);

// An x86_64 Nix package on the x86 box, against a service on an arm64 box.
await run("arm", "setsid sh -c 'nc -lk -p 8080 -e echo hi' </dev/null >/dev/null 2>&1 & sleep 0.3");
const pkg = await page.evaluate(() => window.webrange.boxes.get("x86").packages.get("nmap"));
check("nmap installed on x86", pkg?.state === "ready", JSON.stringify(pkg));
// ELF e_machine 0x3e: x86-64.
const machine = await run("x86", "od -An -tx1 -j18 -N2 $(readlink -f $(command -v nmap))");
check("x86's nmap is an x86-64 build", machine.out.trim() === "3e 00", machine.out);
const scan = await run("x86", "nmap -Pn -n -p 8080,8081 10.10.0.10");
check("nmap from x86 finds arm's open port", /8080\/tcp\s+open/.test(scan.out), scan.out.replace(/\n/g, " | ").slice(0, 600));

// A terminal window on the x86 box.
const win = page.locator(".win[data-box=x86]");
if (!(await win.count())) {
	await page.click("#sidebar .tab:has-text('x86')").catch(() => {});
	await page.click("#sidebar .detail button:has-text('New window')").catch(() => {});
}
await win.first().locator(".term:not(.hidden)").click();
await page.keyboard.type("echo x86-$((6*7)) $(uname -m)\n");
await page.waitForFunction(() => document.querySelector(".win[data-box=x86] .term:not(.hidden)")?.textContent.includes("x86-42 x86_64"), null, { timeout: 30_000 }).catch(() => {});
check("typing in the x86 terminal", (await win.first().locator(".term:not(.hidden)").textContent()).includes("x86-42 x86_64"));
if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/x86-range.png` });

await browser.close();
console.log(ok ? "x86: all checks passed" : "x86: FAILED");
process.exit(ok ? 0 : 1);
