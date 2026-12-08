// Headless check of GUI apps: Wireshark (Qt, from Nix) in a box opens as a
// window on the page, captures traffic from the network, and takes input.
//
//   analyst (wireshark) ── lan ── target (xterm, X11)
//                            └──── gpu (Vulkan: vulkan-tools; target has the x86_64 ones)
//
// Checks that the box's wland relay is up, that `wireshark -i eth0 -k`
// opens a framed window in analyst's colour with Wireshark's title,
// that pings to target land in its capture (and the window repaints),
// that keys and clicks reach it (Ctrl+E stops the capture: the title
// changes), and that its dialogs open as windows of their own over it.
// Then an X11 app: xterm on target, through xwayland-satellite, opens as a
// window and takes typing. Then Vulkan on the page's WebGPU: vulkaninfo
// sees kwvk for aarch64 and for x86_64 under qemu-user, and vkcube from
// each opens a window whose frames come GPU to GPU (external buffers).
// Headless Chromium gets SwiftShader's WebGPU (the flags below); a real
// browser uses the GPU. NO_WEBGPU=1 runs it in a browser without WebGPU:
// everything draws on the CPU as before, and programs find no Vulkan
// device. Screenshots go to SHOT (default /tmp/webrange-shots/).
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

// x86_64-linux store paths (the pinned nixpkgs' vulkan-tools and wayland), run through qemu-user.
const X86 = {
	vulkanTools: "/nix/store/awmp4y0sjsb2n226cp6n862w9qasyr7z-vulkan-tools-1.4.363.0",
	wayland: "/nix/store/skpm4x2gspvmzphjpkga9cj5fmcya83f-wayland-1.26.0",
};

const spec = {
	v: 1,
	networks: [{ name: "lan", subnet: "10.10.0.0/24" }],
	boxes: [
		{ name: "analyst", distro: "alpine", color: "#2f9e44", memoryMiB: 1536, nics: [{ net: "lan", ip: "10.10.0.10" }], packages: ["wireshark"] },
		{ name: "target", distro: "alpine", color: "#1971c2", memoryMiB: 512, nics: [{ net: "lan", ip: "10.10.0.20" }], packages: ["xwayland-satellite", "xterm", "qemu-user", X86.vulkanTools, X86.wayland] },
		{ name: "gpu", distro: "alpine", color: "#9c36b5", memoryMiB: 768, nics: [{ net: "lan", ip: "10.10.0.30" }], packages: ["vulkan-tools"] },
	],
};

// WebGPU on SwiftShader in headless Chromium, with OffscreenCanvas images that keep their device (kwvk's external present).
const args = ["--enable-unsafe-webgpu", "--enable-features=Vulkan,WebGPUService", "--use-vulkan=swiftshader", "--use-angle=vulkan", "--enable-unsafe-swiftshader"];
const noGpu = !!process.env.NO_WEBGPU;
const opts = { executablePath: process.env.CHROME ?? "chromium", headless: true, args: noGpu ? ["--disable-features=WebGPU"] : args, viewport: { width: 1440, height: 900 } };
const ctx = process.env.PROFILE
	? await chromium.launchPersistentContext(process.env.PROFILE, opts)
	: await (await chromium.launch(opts)).newContext({ viewport: opts.viewport });
const page = ctx.pages()[0] ?? (await ctx.newPage());
if (process.env.WEBGL) await page.addInitScript((m) => { globalThis.WEBRANGE_WEBGL = m; }, process.env.WEBGL);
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
// Not just changing but drawn: most of a Wireshark window is light (a black window is the failure Ethan saw).
const lit = await page.evaluate(async (b64) => {
	const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
	const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext("2d");
	g.drawImage(bmp, 0, 0);
	const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
	let n = 0;
	for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 300) n++;
	return n / (d.length / 4);
}, after);
check("window shows Wireshark, not a black rectangle", lit > 0.3, `${Math.round(lit * 100)}% light pixels${process.env.WEBGL ? `, WebGL present ${process.env.WEBGL}` : ""}`);
await run("analyst", "pkill ping; true");

// Right-click in the packet list: Wireshark's own menu (a popup window), not the page's.
const w0 = await page.evaluate(() => document.querySelectorAll("canvas").length);
await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.3, { button: "right" });
const popup = await page.waitForFunction((n) => document.querySelectorAll("canvas").length > n, w0, { timeout: 60_000, polling: 500 }).then(() => true, () => false);
await shot("2b-rightclick");
check("right-click opens the app's menu, not the page's", popup && !(await page.locator("ul.menu").count()), `page menus: ${await page.locator("ul.menu").count()}`);
await page.keyboard.press("Escape");
await page.waitForTimeout(1000);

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
// As the box's own user (uid 1000), whom its terminals log in as: the session must be theirs.
const asUser = await run("target", "su -s /bin/sh user -c 'id -un; ls /run/wland/wayland-0 && cat /etc/webrange/fonts.conf >/dev/null && echo readable'; sudo -i sh -c 'id -un; echo $WAYLAND_DISPLAY' </dev/null");
check("the box's user can reach the session, and sudo -i gets it as root", /^user\n\/run\/wland\/wayland-0\nreadable\nroot\nwayland-0$/.test(asUser.out), asUser.out.replace(/\n/g, " | "));
await run("target", "su -s /bin/sh user -c '. /etc/profile.d/webrange-gui.sh; cd; setsid xterm -geometry 80x20 </dev/null >/tmp/xterm.log 2>&1 &'; sleep 0.2");
const xwin = page.locator(".win.gui[data-box=target]").first();
const xup = await xwin.waitFor({ timeout: 5 * 60_000 }).then(() => true, () => false);
await page.waitForTimeout(3000);
await shot("6-xterm");
check(`X11 app (xterm, as the box's user) opened in ${((Date.now() - t2) / 1000).toFixed(1)} s`, xup, String(await xwin.locator(".title").textContent().catch(() => null)));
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

const vkOn = (box) => run(box, ". /etc/profile.d/webrange-gui.sh; echo ${VK_DRIVER_FILES:-none}");
if (noGpu) {
	// No WebGPU: no guest Vulkan, and everything above drew on the CPU.
	check("without WebGPU, boxes get no Vulkan driver", (await vkOn("gpu")).out === "none" && (await page.evaluate(() => window.webrange.boxes.get("gpu").vm.vk)) === false);
	const none = await run("gpu", ". /etc/profile.d/webrange-gui.sh; unset DISPLAY; timeout 60 vulkaninfo --summary >/dev/null 2>&1; echo $?");
	check("without WebGPU, Vulkan programs find no device and exit (no hang)", none.out !== "124", `exit ${none.out}`);
} else {
	// Vulkan: kwvk on the page's WebGPU, for aarch64 programs and x86_64 ones under qemu-user.
	const vk = (cmd, box = "gpu") => run(box, `. /etc/profile.d/webrange-gui.sh; unset DISPLAY; ${cmd}`);
	const info = await vk("vulkaninfo --summary 2>&1 | grep -E 'deviceName|ERROR|WARNING'");
	check("aarch64 vulkaninfo sees kwvk (WebGPU)", /deviceName\s*=\s*kwvk \(WebGPU\)/.test(info.out) && !/ERROR|WARNING/.test(info.out), info.out.replace(/\n/g, " | "));
	const info86 = await vk(`qemu-x86_64 ${X86.vulkanTools}/bin/vulkaninfo --summary 2>&1 | grep -E 'deviceName|ERROR|WARNING'`, "target");
	check("x86_64 vulkaninfo (qemu-user) sees kwvk (WebGPU)", /deviceName\s*=\s*kwvk \(WebGPU\)/.test(info86.out) && !/ERROR|WARNING/.test(info86.out), info86.out.replace(/\n/g, " | "));

	const presents = (box) => page.evaluate((b) => window.webrange.boxes.get(b).vm.vkStatus().then((s) => s.stats.renderer?.externalPresents ?? 0), box);
	const cube = async (label, cmd, box) => {
		const t = Date.now();
		await vk(`cd /tmp; setsid ${cmd} </dev/null >/tmp/vkcube.log 2>&1 & sleep 0.5`, box);
		const w = page.locator(`.win.gui[data-box=${box}]`, { hasText: "vkcube" }).first();
		const up = await w.waitFor({ timeout: 5 * 60_000 }).then(() => true, () => false);
		await page.waitForTimeout(5000);
		const p0 = await presents(box), s0 = up && (await w.screenshot()).toString("base64");
		await page.waitForTimeout(3000);
		const p1 = await presents(box), s1 = up && (await w.screenshot()).toString("base64");
		await shot(`8-vkcube-${label}`);
		check(`${label} vkcube opens a window in ${((Date.now() - t) / 1000).toFixed(1)} s and spins`, up && p1 > p0 && s0 !== s1, `${p1 - p0} frames in 3 s, GPU to GPU`);
		if (!up) console.log((await vk("cat /tmp/vkcube.log", box)).out);
		await w.locator(".ctl.close").click().catch(() => {});
		await page.waitForFunction((b) => !document.querySelector(`.win.gui[data-box=${b}]`), box, { timeout: 60_000 }).catch(() => {});
		await vk("pkill vkcube; pkill -f qemu-x86_64; true", box);
	};
	await cube("aarch64", "vkcube --wsi wayland", "gpu");
	// vkcube dlopens libwayland-client by name; an x86_64 one for it under qemu-user.
	await cube("x86_64", `env QEMU_SET_ENV="$QEMU_SET_ENV,LD_LIBRARY_PATH=${X86.wayland}/lib" qemu-x86_64 ${X86.vulkanTools}/bin/vkcube --wsi wayland`, "target");
}

console.log(ok ? "PASS" : "FAILED");
await ctx.close();
process.exit(ok ? 0 : 1);
