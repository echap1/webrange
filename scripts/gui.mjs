// Headless check of GUI apps: Wireshark (Qt, from Nix) in a box opens as a
// window on the page, captures traffic from the network, and takes input.
//
//   analyst (wireshark) ── lan ── target (xterm, X11)
//
// Checks that the box's wland relay is up, that `wireshark -i eth0 -k`
// opens a framed window in analyst's colour with Wireshark's title,
// that pings to target land in its capture (and the window repaints),
// that keys and clicks reach it (Ctrl+E stops the capture: the title
// changes), and that its dialogs open as windows of their own over it.
// Then an X11 app: xterm on target, through xwayland-satellite, opens as a
// window and takes typing. Screenshots go to SHOT (default /tmp/webrange-shots/).
//
// Wireshark's closure is about 400 MB to download (1.7 GB unpacked), once
// per browser profile: PROFILE=dir keeps it in a persistent profile so a
// second run downloads nothing.
//
// Run inside `nix develop` (it sets CHROME and PLAYWRIGHT_CORE):
//   node scripts/gui.mjs [site-root]
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeRange } from "../src/range.js";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const spec = {
	v: 1,
	networks: [{ name: "lan", subnet: "10.10.0.0/24" }],
	boxes: [
		{ name: "analyst", distro: "alpine", color: "#2f9e44", memoryMiB: 1536, nics: [{ net: "lan", ip: "10.10.0.10" }], packages: ["wireshark"] },
		{ name: "target", distro: "alpine", color: "#1971c2", memoryMiB: 512, nics: [{ net: "lan", ip: "10.10.0.20" }], packages: ["xwayland-satellite", "xterm"] },
	],
};

const opts = { executablePath: process.env.CHROME ?? "chromium", headless: true, viewport: { width: 1440, height: 900 } };
const ctx = process.env.PROFILE
	? await chromium.launchPersistentContext(process.env.PROFILE, opts)
	: await (await chromium.launch(opts)).newContext({ viewport: opts.viewport });
const page = ctx.pages()[0] ?? (await ctx.newPage());
let nars = 0;
page.on("request", (r) => /\/nar\//.test(r.url()) && nars++);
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
const shot = (name) => page.screenshot({ path: `${shots}gui-${name}.png` });
const guiTitle = () => page.evaluate(() => document.querySelector(".win.gui[data-box=analyst] .titlebar .title")?.textContent ?? null);

const t0 = Date.now();
await page.goto(`http://localhost:${port}/#${await encodeRange(spec)}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 40 * 60_000, polling: 1000 });
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true, `${nars} NAR downloads`);
const pkg = await page.evaluate(() => JSON.stringify([...window.webrange.boxes.get("analyst").packages]));
check("wireshark installed", /"ready"/.test(pkg), pkg);

const relay = await run("analyst", "pgrep -f wlandr >/dev/null && ls /run/wland; cat /var/log/wland.log");
check("wland relay listening", /wayland-0/.test(relay.out), relay.out.replace(/\n/g, " | "));

const t1 = Date.now();
await run("analyst", ". /etc/profile.d/webrange-gui.sh; cd /root; setsid wireshark -i eth0 -k </dev/null >/tmp/wireshark.log 2>&1 & sleep 0.2");
const appeared = await page.waitForFunction(() => {
	const t = document.querySelector(".win.gui[data-box=analyst] .titlebar .title")?.textContent ?? "";
	return /eth0|Wireshark/i.test(t);
}, null, { timeout: 10 * 60_000, polling: 1000 }).then(() => true, () => false);
await shot("1-window");
check(`Wireshark window opened in ${((Date.now() - t1) / 1000).toFixed(1)} s`, appeared, String(await guiTitle()));
if (!appeared) console.log((await run("analyst", "cat /tmp/wireshark.log; cat /var/log/wland.log")).out);

const frame = page.locator(".win.gui[data-box=analyst]").first();
const box = await frame.boundingBox();
check("window has a size", box && box.width > 300 && box.height > 200, JSON.stringify(box));
check("framed in the box's colour", (await frame.evaluate((el) => getComputedStyle(el).getPropertyValue("--vm"))).trim() === "#2f9e44");

// Traffic: pings to target land in the capture file and the packet list
// grows (the window repaints). dumpcap takes a few seconds to start
// capturing under emulation, so ping until ICMP shows up in its file.
const pixels = () => frame.screenshot().then((b) => b.toString("base64"));
const before = await pixels();
await run("analyst", "setsid ping -i 0.5 -w 90 target </dev/null >/dev/null 2>&1 &");
let icmp = 0;
for (let i = 0; i < 30 && !icmp; i++) {
	await page.waitForTimeout(3000);
	icmp = Number((await run("analyst", "tshark -r \"$(ls -t /tmp/wireshark_*.pcapng | head -1)\" -Y icmp 2>/dev/null | wc -l")).out) || 0;
}
await page.waitForTimeout(3000);
const after = await pixels();
await shot("2-capturing");
check("Wireshark captures the pings", icmp > 0, `${icmp} ICMP packets in its capture file`);
check("window repaints as packets arrive", before !== after);
await run("analyst", "pkill ping; true");

// Input: a click into the window, then Ctrl+E (Capture > Stop): the title drops "Capturing".
const title0 = await guiTitle();
await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(500);
await page.keyboard.press("Control+e");
const stopped = await page.waitForFunction((t0) => {
	const t = document.querySelector(".win.gui[data-box=analyst] .titlebar .title")?.textContent ?? "";
	return t && t !== t0;
}, title0, { timeout: 120_000, polling: 1000 }).then(() => true, () => false);
await shot("3-stopped");
check("keys reach the app (Ctrl+E stops the capture)", stopped, `${title0} -> ${await guiTitle()}`);

// The close button asks the app to close; Wireshark asks about the unsaved
// capture in a dialog (a second window, over the first), whose "Quit
// without Saving" (Alt+W) ends it.
await frame.locator(".ctl.close").click();
const dialog = page.locator(".win.gui[data-box=analyst]", { hasText: "Unsaved" });
const asked = await dialog.waitFor({ timeout: 120_000 }).then(() => true, () => false);
await shot("4-dialog");
const wins = await page.locator(".win.gui[data-box=analyst]").count();
check("the app's dialog opens as its own window", asked && wins === 2, `${wins} windows`);
if (asked) {
	const [d, m] = [await dialog.boundingBox(), await frame.boundingBox()];
	const inside = d.x >= m.x && d.y >= m.y && d.x + d.width <= m.x + m.width && d.y + d.height <= m.y + m.height;
	check("the dialog sits over its main window", inside, JSON.stringify({ d, m }));
}
// Keys go to the focused window: the new dialog has the keyboard.
await page.waitForTimeout(1500);
const focus = await page.evaluate(() => window.webrange.boxes.get("analyst").gui.wl.windows().find((w) => w.focused)?.title);
check("the dialog has the keyboard", /Unsaved/.test(focus ?? ""), focus);
await page.keyboard.press("Alt+w");
const closed = await page.waitForFunction(() => !document.querySelector(".win.gui[data-box=analyst]"), null, { timeout: 120_000, polling: 1000 }).then(() => true, () => false);
await shot("5-closed");
check("quitting closes every window of the app", closed);
check("Wireshark exited", (await run("analyst", "sleep 1; pgrep -x wireshark || echo gone")).out === "gone");

// X11: xterm through xwayland-satellite (started by the relay on the first X client).
const t2 = Date.now();
await run("target", ". /etc/profile.d/webrange-gui.sh; setsid xterm -geometry 80x20 </dev/null >/tmp/xterm.log 2>&1 & sleep 0.2");
const xwin = page.locator(".win.gui[data-box=target]").first();
const xup = await xwin.waitFor({ timeout: 5 * 60_000 }).then(() => true, () => false);
await page.waitForTimeout(3000);
await shot("6-xterm");
check(`X11 app (xterm) opened in ${((Date.now() - t2) / 1000).toFixed(1)} s`, xup, String(await xwin.locator(".title").textContent().catch(() => null)));
if (!xup) console.log((await run("target", "cat /tmp/xterm.log /var/log/wland.log")).out);
else {
	const xb = await xwin.boundingBox();
	await page.mouse.click(xb.x + xb.width / 2, xb.y + xb.height / 2);
	const x0 = await xwin.screenshot().then((b) => b.toString("base64"));
	await page.keyboard.type("echo typed-in-xterm > /tmp/xt\n");
	const typed = await page.waitForFunction(() => true, null).then(async () => {
		for (let i = 0; i < 20; i++) {
			if ((await run("target", "cat /tmp/xt 2>/dev/null")).out === "typed-in-xterm") return true;
			await page.waitForTimeout(1000);
		}
		return false;
	});
	await shot("7-xterm-typed");
	check("typing reaches the X11 app", typed && x0 !== (await xwin.screenshot().then((b) => b.toString("base64"))));
	await xwin.locator(".ctl.close").click();
	const xgone = await page.waitForFunction(() => !document.querySelector(".win.gui[data-box=target]"), null, { timeout: 60_000, polling: 1000 }).then(() => true, () => false);
	check("closing the X11 window ends xterm", xgone && (await run("target", "sleep 1; pgrep -x xterm || echo gone")).out === "gone");
}

console.log(ok ? "PASS" : "FAILED");
await ctx.close();
process.exit(ok ? 0 : 1);
