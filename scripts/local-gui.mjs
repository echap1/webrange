// Headless check of GUI apps on boxes on your computer (src/local.js,
// helper/docker.mjs, agent.py): the real helper runs two amd64 image boxes
// in this machine's Docker, and their apps open as windows on the page,
// like a box's in the browser.
//
//   desk  (debian, root):          xterm (X11, through xwayland-satellite), Wireshark (Qt, Wayland)
//   user  (debian, built, USER app): xterm as the image's own user
//
// Checks that each box's wland relay is up in the container and owned by
// the image's user, that xterm opens a framed window in the box's colour
// and takes typing (a file appears in the container), that the second box's
// app runs as its image's user, that Wireshark opens with its title, draws
// (not a black window) and captures pings from an in-browser box, and that
// closing a window ends the app.
//
// ENGINE=vm runs them in the helper's own VM instead (WEBRANGE_ENGINE_URL,
// WEBRANGE_QEMU as for scripts/local.mjs).
//
// Wireshark's x86_64 closure is about 400 MB of NARs: NO_WIRESHARK=1 skips it.
// Needs Docker and the internet (images, cache.nixos.org). IMAGE_PREFIX and
// WEBRANGE_AGENT_IMAGE as for scripts/local.mjs. Screenshots go to SHOT.
//   node scripts/local-gui.mjs [site-root]
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const rnd = (base) => base + Math.floor(Math.random() * 1000);
const port = rnd(18000), helperPort = rnd(17000);
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
const helper = spawn(process.execPath, [fileURLToPath(new URL("../helper/webrange-helper.mjs", import.meta.url)), "--port", String(helperPort)],
	{ stdio: ["ignore", "pipe", "inherit"] });
const helperLog = [];
helper.stdout.on("data", (d) => { helperLog.push(String(d)); if (process.env.VERBOSE) process.stdout.write(`[helper] ${d}`); });
await new Promise((r) => helper.stdout.once("data", r));
process.on("exit", () => { server.kill(); helper.kill(); });

const P = process.env.IMAGE_PREFIX ?? "";
const wireshark = !process.env.NO_WIRESHARK;
const CONFIG = `v: 1
helper: ws://127.0.0.1:${helperPort}
networks:
  - name: lan
    subnet: 10.50.0.0/24
boxes:
  - name: pinger
    nics:
      - net: lan
        ip: 10.50.0.10
  - name: desk
    color: "#2f9e44"
    image: ${P}debian:bookworm-slim
    platform: amd64
    packages: [xterm, xwayland-satellite${wireshark ? ", wireshark" : ""}]
    nics:
      - net: lan
        ip: 10.50.0.20
  - name: user
    color: "#1971c2"
    platform: amd64
    build:
      dockerfile: |
        FROM ${P}debian:bookworm-slim
        RUN useradd -m -u 1234 app
        USER app
        WORKDIR /home/app
    packages: [xterm, xwayland-satellite]
    nics:
      - net: lan
        ip: 10.50.0.30
`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const VM = process.env.ENGINE === "vm";
await page.addInitScript((vm) => {
	try {
		localStorage.setItem("webrange.backend", "local");
		localStorage.setItem("webrange.engine", vm ? "vm" : "docker");
	} catch {}
}, VM);
// The VM's Docker for the docker CLI: its forwarded port (the helper's log) and token (its config disk), as in local.mjs.
let dockerEnv = process.env;
const vmDocker = () => {
	const p = /127\.0\.0\.1:(\d+)-:2375/.exec(helperLog.join(""))?.[1];
	const home = process.env.WEBRANGE_HOME ?? join(process.env.XDG_DATA_HOME ?? join(process.env.HOME, ".local", "share"), "webrange");
	const token = /token=(\w+)/.exec(readFileSync(join(home, "vm", "config.img"), "latin1"))?.[1];
	const dir = mkdtempSync(join(tmpdir(), "wr-docker-"));
	writeFileSync(join(dir, "config.json"), JSON.stringify({ HttpHeaders: { "X-Webrange-Token": token } }));
	dockerEnv = { ...process.env, DOCKER_HOST: `tcp://127.0.0.1:${p}`, DOCKER_CONFIG: dir };
};
/** A docker CLI listing, or null when that Docker doesn't answer (the helper's VM may stop once the page goes). */
const docker = (...args) => {
	try {
		return execFileSync("docker", args, { env: dockerEnv, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split("\n").filter(Boolean);
	} catch {
		return null;
	}
};
page.on("console", (m) => (m.type() === "error" || m.type() === "warning") && console.log(`[page ${m.type()}]`, m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
/** A command in a box: as root, or (user: null) as the image's own user. */
const run = (box, cmd, user = "root") => page.evaluate(async ([b, c, u]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("/bin/sh", ["-c", c], u ? { user: u } : {});
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd, user]);
const shot = (name) => page.screenshot({ path: `${shots}local-gui-${name}.png` });
const windows = (box) => page.locator(`.win.gui[data-box=${box}]`);
const lit = (png) => page.evaluate(async (b64) => {
	const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
	const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext("2d");
	g.drawImage(bmp, 0, 0);
	const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
	let n = 0;
	for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 300) n++;
	return n / (d.length / 4);
}, png.toString("base64"));

const t0 = Date.now();
const frag = await (async () => {
	const bytes = new TextEncoder().encode(CONFIG);
	const z = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
	return "c=" + Buffer.from(z).toString("base64url");
})();
await page.goto(`http://localhost:${port}/#${frag}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 40 * 60_000, polling: 1000 });
if (VM) vmDocker();
const states = await page.evaluate(() => Object.fromEntries([...window.webrange.boxes].map(([n, b]) => [n, `${b.state}${b.local ? " local" : ""}${b.error ? ` (${b.error})` : ""}`])));
check(`range up in ${((Date.now() - t0) / 1000).toFixed(0)} s`, states.desk === "running local" && states.user === "running local", JSON.stringify(states));
const pk = await page.evaluate(() => Object.fromEntries(["desk", "user"].map((n) => [n, Object.fromEntries([...window.webrange.boxes.get(n).packages].map(([p, s]) => [p, s.state + (s.error ? ` ${s.error}` : "")]))])));
check("packages ready", Object.values(pk).every((b) => Object.values(b).every((s) => s === "ready")), JSON.stringify(pk));

// The relay: listening in each container, its session owned by the image's user.
let r = await run("desk", "ls -l /run/wland; cat /var/log/wland.log; echo DISPLAY=$DISPLAY WAYLAND_DISPLAY=$WAYLAND_DISPLAY");
check("desk: relay listening on wayland-0 (root)", /wayland-0/.test(r.out) && /DISPLAY=:0/.test(r.out), r.out.replace(/\n/g, " | "));
r = await run("user", "id -un; stat -c '%U %a' /run/wland; ls /run/wland", null);
check("user: relay's session is the image user's", /^app\napp 700\n[\s\S]*wayland-0/.test(r.out), r.out.replace(/\n/g, " | "));

// xterm on desk (X11 through xwayland-satellite): a window in the box's colour that takes typing.
let t1 = Date.now();
await run("desk", "cd /root; setsid xterm -title deskterm </dev/null >/tmp/xterm.log 2>&1 & sleep 0.2", null);
let up = await page.waitForFunction(() => document.querySelector(".win.gui[data-box=desk]"), null, { timeout: 120_000, polling: 500 }).then(() => true, () => false);
await page.waitForTimeout(1500);
await shot("1-xterm");
check(`desk: xterm window opened in ${((Date.now() - t1) / 1000).toFixed(1)} s`, up, up ? "" : (await run("desk", "cat /tmp/xterm.log /var/log/wland.log")).out);
if (up) {
	const frame = windows("desk").first();
	check("framed in the box's colour", (await frame.evaluate((el) => getComputedStyle(el).getPropertyValue("--vm"))).trim() === "#2f9e44");
	const b = await frame.boundingBox();
	check("window has a size", b && b.width > 200 && b.height > 100, JSON.stringify(b));
	await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
	await page.waitForTimeout(300);
	await page.keyboard.type("echo typed-in-xterm > /tmp/typed\n", { delay: 30 });
	let typed = "";
	for (let i = 0; i < 20 && !/typed-in-xterm/.test(typed); i++) {
		await page.waitForTimeout(500);
		typed = (await run("desk", "cat /tmp/typed 2>/dev/null")).out;
	}
	check("typing reaches xterm (its shell wrote the file)", /typed-in-xterm/.test(typed), typed);
	await shot("2-typed");
	// Close from our title bar: the app goes.
	await frame.locator("button.close").click();
	const gone = await page.waitForFunction(() => !document.querySelector(".win.gui[data-box=desk]"), null, { timeout: 30_000, polling: 500 }).then(() => true, () => false);
	await page.waitForTimeout(500);
	const ps = (await run("desk", "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -c '^xterm' || true")).out;
	check("closing the window ends xterm", gone && ps.trim() === "0", `window gone ${gone}, xterm processes ${ps}`);
}

// The image's own user (USER app): xterm runs as app.
t1 = Date.now();
await run("user", "setsid xterm -title userterm -e sh -c 'id -un > /tmp/whoami; sleep 600' </dev/null >/tmp/xterm.log 2>&1 & sleep 0.2", null);
up = await page.waitForFunction(() => document.querySelector(".win.gui[data-box=user]"), null, { timeout: 120_000, polling: 500 }).then(() => true, () => false);
r = await run("user", "cat /tmp/whoami 2>/dev/null; cat /tmp/xterm.log /var/log/wland.log 2>/dev/null | tail -5", null);
check(`user: xterm window opened in ${((Date.now() - t1) / 1000).toFixed(1)} s, as the image's user`, up && /^app/.test(r.out), r.out.replace(/\n/g, " | "));
await shot("3-user");

if (wireshark) {
	t1 = Date.now();
	await run("desk", "cd /root; setsid wireshark -i eth0 -k </dev/null >/tmp/wireshark.log 2>&1 & sleep 0.2");
	const appeared = await page.waitForFunction(() => [...document.querySelectorAll(".win.gui[data-box=desk] .titlebar .title")].some((t) => /eth0|Wireshark/i.test(t.textContent)), null, { timeout: 5 * 60_000, polling: 1000 }).then(() => true, () => false);
	await page.waitForTimeout(3000);
	check(`desk: Wireshark window opened in ${((Date.now() - t1) / 1000).toFixed(1)} s`, appeared, appeared ? "" : (await run("desk", "tail -20 /tmp/wireshark.log; tail -5 /var/log/wland.log")).out);
	if (appeared) {
		const frame = windows("desk").last();
		// Pings from the in-browser box show up in its capture, and the window repaints.
		const before = await frame.screenshot();
		await run("pinger", "setsid ping -i 0.3 -w 30 10.50.0.20 </dev/null >/dev/null 2>&1 &");
		let icmp = 0;
		for (let i = 0; i < 15 && !icmp; i++) {
			await page.waitForTimeout(2000);
			icmp = Number((await run("desk", "tshark -r \"$(ls -t /tmp/wireshark_*.pcapng | head -1)\" -Y icmp 2>/dev/null | wc -l")).out) || 0;
		}
		await page.waitForTimeout(2000);
		const after = await frame.screenshot();
		await shot("4-wireshark");
		check("Wireshark captures pings from the browser's box", icmp > 0, `${icmp} ICMP packets`);
		check("Wireshark's window repaints", !before.equals(after));
		const l = await lit(after);
		check("window shows Wireshark, not a black rectangle", l > 0.3, `${Math.round(l * 100)}% light pixels`);
	}
}

// Leaving the page removes the containers (and the GUI volumes with them).
const vols0 = docker("volume", "ls", "-q")?.length ?? 0;
await page.goto("about:blank");
let left = 1;
for (let i = 0; i < 30 && left; i++) {
	await new Promise((r) => setTimeout(r, 500));
	left = docker("ps", "-aq", "--filter", "label=dev.webrange.helper")?.length ?? 0;
}
const vols1 = docker("volume", "ls", "-q")?.length ?? 0;
check("closing the page removes the containers and their GUI volumes", !left && vols1 <= vols0 - 2, `${left} containers left, volumes ${vols0} -> ${vols1}`);
await browser.close();
if (!ok) console.log(helperLog.join("").split("\n").slice(-30).join("\n"));
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
