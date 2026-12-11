// Headless check of the whole range through its UI. Serves the site, opens
// it in Chromium, and checks: no apk (Nix only), networking between boxes (ping, names, HTTP,
// 8 MiB of TCP), Nix packages from the shared store (nmap against target),
// the status sidebar, terminal windows and tabs (titles following the
// command, right-click menus, moving a tab, exit), Settings (add a
// package live; add a box and restart; reject a bad address), and that a
// reload rebuilds the range from the link with zero NAR downloads (OPFS).
//
// Run inside `nix develop` (it sets CHROME and PLAYWRIGHT_CORE):
//   node scripts/smoke.mjs [site-root]
// NO_OPFS=1 runs it as a browser that denies OPFS. SHOT=dir/ keeps screenshots.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
if (process.env.NO_OPFS) await page.addInitScript(() => { navigator.storage.getDirectory = () => Promise.reject(new DOMException("denied", "SecurityError")); });
let nars = 0;
page.on("request", (r) => /\/nar\//.test(r.url()) && nars++);
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const ready = () => page.waitForFunction(() => window.webrange?.ready, null, { timeout: 180_000 });
const run = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("sh", ["-c", c], { user: "root" });
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);
const shot = (name) => page.screenshot({ path: `${shots}${name}.png` });

const t0 = Date.now();
await page.goto(`http://localhost:${port}/`);
await page.waitForSelector(".boxtab");
await page.waitForTimeout(2500);
await shot("1-booting");
await ready();
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true, `${nars} NAR downloads`);

// Networking
check("names", (await run("attacker", "hostname")).out === "attacker" && (await run("target", "hostname")).out === "target");
// Nix is the only package manager: no apk, and an unknown command at an interactive prompt installs nothing.
check("no apk", (await run("attacker", "command -v apk || ls /etc/apk /sbin/apk 2>/dev/null")).out === "");
const nf = await run("attacker", "su - user -c 'sh -lic htop' 2>&1; ls /usr/local/bin/htop /usr/bin/htop 2>&1 | grep -c 'No such'");
check("unknown command is just not found", /htop: not found/.test(nf.out) && !/apk|install/i.test(nf.out) && nf.out.endsWith("2"), nf.out.replace(/\n/g, " | "));
check("ping attacker -> target", (await run("attacker", "ping -c 2 -W 2 target")).code === 0);
check("ping target -> attacker", (await run("target", "ping -c 2 -W 2 10.10.0.10")).code === 0);
check("HTTP across the bridge", (await run("attacker", "wget -qO- -T 5 http://target/")).out === "hello from target");
await run("target", "setsid sh -c 'nc -l -p 9000 | wc -c > /tmp/got' </dev/null >/dev/null 2>&1 & sleep 0.3");
await run("attacker", "dd if=/dev/zero bs=64k count=128 2>/dev/null | nc -w 3 target 9000");
check("8 MiB TCP", (await run("target", "sleep 1; cat /tmp/got")).out === "8388608");

// Nix packages from the shared store
const scan = await run("attacker", "nmap -sT -Pn -p 80,9000 target 2>/dev/null | grep /tcp");
check("nmap (from Nix) scans target", /80\/tcp\s+open/.test(scan.out), scan.out.replace(/\n/g, " | "));

// Status sidebar
await page.click(".boxtab:has-text('attacker')");
const detail = await page.textContent("#sidebar .detail");
check("sidebar shows attacker's packages ready", /nmap\s*ready/.test(detail) && /tcpdump\s*ready/.test(detail));
check("sidebar shows the store", /Nix store:/.test(await page.textContent(".storeline")), await page.textContent(".storeline"));

// Terminal windows: tabs (open, type, title follows the command, close),
// a second window for the same box, right-click menus, moving a tab.
const win = page.locator(".win[data-box=attacker]").first();
const paneText = (w) => w.locator(".term:not(.hidden)").textContent();
await win.locator(".newtab").click();
await page.waitForTimeout(1200);
check("second terminal tab", (await win.locator(".tab").count()) === 2);
await page.keyboard.type("echo tab-two-$((6*7))\n");
await page.waitForFunction(() => document.querySelector(".win[data-box=attacker] .term:not(.hidden)")?.textContent.includes("tab-two-42"), null, { timeout: 10_000 }).catch(() => {});
check("typing in tab 2", (await paneText(win)).includes("tab-two-42"));
await page.keyboard.type("cd /etc; sleep 30\n");
await page.waitForFunction(() => /etc : sleep/.test(document.querySelector(".win[data-box=attacker] .tab.on")?.textContent), null, { timeout: 10_000 }).catch(() => {});
check("tab title follows the command", /etc : sleep/.test(await win.locator(".tab.on").textContent()), await win.locator(".tab.on").textContent());
check("window title follows the tab", /etc : sleep — attacker/.test(await win.locator(".titlebar .title").textContent()));
await page.keyboard.press("Control+c");
await page.waitForFunction(() => /etc : (sh|ash)/.test(document.querySelector(".win[data-box=attacker] .tab.on")?.textContent), null, { timeout: 10_000 }).catch(() => {});
check("title back to the shell after ^C", /etc : (sh|ash)/.test(await win.locator(".tab.on").textContent()), await win.locator(".tab.on").textContent());
await shot("2-two-tabs");
// Right-click in the terminal: our menu, not the browser's
await win.locator(".term:not(.hidden)").click({ button: "right" });
check("right-click menu in a terminal", await page.locator(".menu").isVisible() && /Copy[\s\S]*Paste[\s\S]*New Tab/.test(await page.locator(".menu").textContent()));
await shot("2b-context-menu");
await page.locator(".menu button:has-text('Move Tab to New Window')").click();
await page.waitForTimeout(500);
check("move tab to a new window", (await page.locator(".win[data-box=attacker]").count()) === 2 && (await win.locator(".tab").count()) === 1);
const second = page.locator(".win[data-box=attacker]").nth(1);
check("moved tab keeps its shell", (await paneText(second)).includes("tab-two-42"));
await second.locator(".tab.on .x").click();
check("closing a window's last tab closes it", (await page.locator(".win[data-box=attacker]").count()) === 1);
// Exiting the shell closes its tab, and the window with it
await win.locator(".term:not(.hidden)").click();
await page.keyboard.type("exit\n");
await page.waitForTimeout(1500);
check("exit closes the window", (await page.locator(".win[data-box=attacker]").count()) === 0);
// Desktop right-click: New Window ▸ attacker
await page.locator("#desktop").click({ button: "right", position: { x: 5, y: 5 } });
await page.locator(".menu button:has-text('New Window')").hover();
await page.locator(".menu .menu button:has-text('attacker')").click();
await page.waitForTimeout(800);
check("desktop menu opens a window", (await page.locator(".win[data-box=attacker] .tab").count()) === 1);
await page.click("#sidebar .detail button:has-text('New window')");
await page.waitForTimeout(800);
check("sidebar opens a second window", (await page.locator(".win[data-box=attacker]").count()) === 2);
await page.keyboard.press("Control+Shift+Q");
check("Ctrl+Shift+Q closes it", (await page.locator(".win[data-box=attacker]").count()) === 1);

// Settings is a window on the desktop, not a modal: the terminals stay usable beside it
await page.click("#settings");
const settingsBox = () => page.locator("dialog.settings").boundingBox();
const desk = await page.locator("#desktop").boundingBox();
const s0 = await settingsBox();
check("Settings opens as a window, not a modal", await page.evaluate(() => {
	const d = document.querySelector("dialog.settings");
	return d.open && !d.matches(":modal") && d.parentElement.id === "desktop";
}));
check("Settings is smaller than the desktop", s0.width < desk.width && s0.height < desk.height, `${s0.width}x${s0.height} in ${desk.width}x${desk.height}`);
await page.mouse.move(s0.x + 200, s0.y + 15);
await page.mouse.down();
await page.mouse.move(s0.x + 120, s0.y + 55, { steps: 5 });
await page.mouse.up();
const s1 = await settingsBox();
check("Settings moves by its title bar", Math.abs(s1.x - (s0.x - 80)) < 3 && Math.abs(s1.y - (s0.y + 40)) < 3, `${s0.x},${s0.y} -> ${s1.x},${s1.y}`);
// A visible (not covered) spot on an element, for clicking where windows overlap
const visibleSpot = (sel) => page.evaluate((sel) => {
	const el = document.querySelector(sel), r = el.getBoundingClientRect();
	for (let y = r.top + 4; y < r.bottom; y += 6) for (let x = r.left + 4; x < r.right; x += 6)
		if (el.contains(document.elementFromPoint(x, y)) && !document.elementFromPoint(x, y).closest("button")) return { x, y };
}, sel);
let spot = await visibleSpot(".win[data-box=attacker] .titlebar");
await page.mouse.click(spot.x, spot.y);
const z = () => page.evaluate(() => [document.querySelector("dialog.settings"), document.querySelector(".win[data-box=attacker]")].map((e) => +getComputedStyle(e).zIndex));
const [zs1, zt1] = await z();
check("clicking a terminal brings it above Settings", zt1 > zs1 && await page.locator(".win[data-box=attacker]").evaluate((e) => e.classList.contains("focused")), `${zt1} > ${zs1}`);
spot = await visibleSpot("dialog.settings .titlebar");
await page.mouse.click(spot.x, spot.y);
const [zs2, zt2] = await z();
check("clicking Settings brings it back to the front", zs2 > zt2 && await page.locator("dialog.settings").evaluate((e) => e.classList.contains("focused")));
await page.click("#settings");
check("Settings button again keeps the one window", (await page.locator("dialog.settings[open]").count()) === 1);

// Settings: add a package to target live
await page.click("dialog nav [data-section=boxes]");
await page.click("dialog .list button:has-text('target')");
await page.fill("dialog .pkgadd input", "hello");
await page.press("dialog .pkgadd input", "Enter");
await shot("3-settings");
check("package-only change applies live", (await page.textContent("dialog footer .primary")) === "Apply");
await page.click("dialog footer .primary");
await page.waitForFunction(() => window.webrange.boxes.get("target").packages.get("hello")?.state === "ready", null, { timeout: 120_000 });
check("hello installed live on target", (await run("target", "hello")).out === "Hello, world!");

// Settings: a bad address is refused; then add a box and restart
await page.click("#settings");
await page.click("dialog .list .add");
const ipInput = page.locator("dialog .form .inline input");
const auto = await ipInput.inputValue();
await ipInput.fill("10.99.0.5");
await ipInput.blur();
check("bad address blocks Apply", await page.locator("dialog footer .primary").isDisabled(), await page.textContent("dialog footer .problems"));
await ipInput.fill(auto);
await ipInput.blur();
check("adding a box starts it without restarting the others", (await page.textContent("dialog footer .primary")) === "Apply"
	&& /starts box3; the other boxes keep running/.test(await page.textContent("dialog footer")), await page.textContent("dialog footer"));
const bootedBefore = await page.evaluate(() => [...window.webrange.boxes.values()].map((b) => b.bootedAt));
await page.click("dialog footer .primary");
await page.waitForTimeout(500);
await ready();
check("three boxes after Apply", (await page.locator(".boxtab").count()) === 3);
check("the first two kept running", JSON.stringify(await page.evaluate(() => [...window.webrange.boxes.values()].slice(0, 2).map((b) => b.bootedAt))) === JSON.stringify(bootedBefore));
check(`new box3 at ${auto} reachable`, (await run("attacker", "ping -c 2 -W 2 box3")).code === 0);
check("target kept hello across restart", (await run("target", "hello")).out === "Hello, world!");
await shot("4-three-boxes");

// Config file: the YAML is in the link, edits in it and in the form stay in step, comments are kept
check("link carries the YAML config", /^#c=/.test(await page.evaluate(() => location.hash)));
const editorText = () => page.evaluate(() => window.webrange.settings.editor.text);
await page.click("#settings");
await page.click("dialog nav [data-section=config]");
await page.waitForSelector("dialog .cm-content");
let yaml = await editorText();
check("config file shows the range, comments kept", yaml.includes("# quote colours") && yaml.includes("name: box3") && yaml.includes("- hello"));
await page.click("dialog .cm-content");
await page.keyboard.press("Control+Home");
await page.keyboard.type("# smoke-note: kept in the link\n");
await page.waitForTimeout(500);
check("comment-only edit enables Apply", !(await page.locator("dialog footer .primary").isDisabled()));
await page.click("dialog nav [data-section=boxes]");
await page.click("dialog .list button:has-text('target')");
await page.selectOption("dialog .form label:has-text('Memory') select", "512");
await page.click("dialog nav [data-section=config]");
yaml = await editorText();
check("form edit lands in the YAML beside the comment", /name: target[\s\S]*memoryMiB: 512/.test(yaml) && yaml.includes("# smoke-note"));
await page.click("dialog .cm-content");
await page.keyboard.press("Control+End");
await page.keyboard.type("\nnetworks: [");
await page.waitForTimeout(800);
check("broken YAML blocks Apply", await page.locator("dialog footer .primary").isDisabled(), (await page.textContent("dialog footer")).slice(0, 120));
check("broken YAML is marked in the editor", (await page.locator("dialog .cm-lint-marker-error").count()) > 0);
await page.click("dialog nav [data-section=boxes]");
check("form waits for the YAML to be fixed", (await page.locator("dialog .blocked").count()) === 1);
await page.click("dialog .blocked button");
await page.click("dialog .cm-content");
await page.keyboard.press("Control+End");
for (let i = 0; i < 13; i++) await page.keyboard.press("Backspace"); // "\nnetworks: []" (CodeMirror closed the bracket)
await page.waitForTimeout(800);
const typo = await page.textContent("dialog footer");
check("YAML fixed: Apply again", !(await page.locator("dialog footer .primary").isDisabled()), typo.slice(0, 120));
await page.click("dialog .cm-content");
await page.keyboard.press("Control+End");
await page.keyboard.type("colr: x\n");
await page.waitForTimeout(800);
check("unknown key warns, doesn't block", /did you mean color|unknown setting/.test(await page.textContent("dialog footer")) || /warning/.test(await page.textContent("dialog footer")));
for (let i = 0; i < 8; i++) await page.keyboard.press("Backspace");
await page.waitForTimeout(500);
await shot("5-config-file");
await page.click("dialog footer .primary");
await page.waitForTimeout(500);
await ready();
check("target restarted with 512 MiB", (await page.evaluate(() => window.webrange.spec.boxes.find((b) => b.name === "target").memoryMiB)) === 512);

// Reload: the link rebuilds the same range; the store comes from OPFS
if (!process.env.NO_OPFS) {
	nars = 0;
	await page.reload();
	await ready();
	check("reload rebuilds 3 boxes from the link", (await page.locator(".boxtab").count()) === 3);
	check("reload: zero NAR downloads", nars === 0, `${nars}`);
	check("reload keeps the config's comments", (await page.evaluate(() => window.webrange.config)).includes("# smoke-note: kept in the link"));
}

// Older JSON links (#r=) still open, as YAML
const legacy = await page.evaluate(async () => {
	const { encodeRange, DEFAULT_RANGE } = await import("/src/range.js");
	const { decodeConfig, parseConfig } = await import("/src/config.js");
	const text = await decodeConfig("#" + (await encodeRange(DEFAULT_RANGE)));
	return parseConfig(text).spec?.boxes.map((b) => b.name).join(",");
});
check("older #r= links convert to YAML", legacy === "attacker,target", legacy);

await browser.close();
console.log(ok ? "\nPASS" : "\nFAIL");
process.exit(ok ? 0 : 1);
