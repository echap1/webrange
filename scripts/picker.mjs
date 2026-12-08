// Headless check of the Settings package picker, with nixmultiverse.com
// answered by a small fake index (so it runs offline): search as you
// type, pinned names first, keyboard add, a version list with an
// unbuilt version struck out, attr@version chips, and the fallback to
// pinned names when the index can't be reached.
//
//   node scripts/picker.mjs [site-root]      (inside `nix develop`)
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 19000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const D = (c) => c.repeat(32);
const index = {
	"names.json": { attrs: { wireshark: 3, "wireshark-cli": 2, "wireshark-qt": 1, python3: 40, python311: 12, tshark: 1, nmap: 25 } },
	"versions/wi.json": { attrs: { wireshark: { "4.4.1": 0, "4.2.0": 1, "3.6.0": 2 }, "wireshark-cli": { "4.4.1": 0, "4.2.0": 1 } } },
	"meta-aarch64-linux/wi.json": { attrs: {
		wireshark: { "4.4.1": { d: D("a"), cs: 312e6 }, "4.2.0": { d: D("b"), cs: 290e6 } },
		"wireshark-cli": { "4.4.1": { d: D("c"), cs: 80e6 } },
	} },
};
let indexUp = true;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.route("https://nixmultiverse.com/**", (route) => {
	const key = new URL(route.request().url()).pathname.slice(1);
	if (!indexUp) return route.abort();
	const body = index[key];
	return body ? route.fulfill({ json: body, headers: { "access-control-allow-origin": "*" } }) : route.fulfill({ status: 404, body: "" });
});

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const input = "dialog .pkgsearch input";
const rows = () => page.$$eval("dialog .pkgrow .name", (els) => els.map((e) => e.textContent));
const chips = () => page.$$eval("dialog .chip", (els) => els.map((e) => e.firstChild.textContent));

await page.goto(`http://localhost:${port}/`);
await page.waitForSelector(".boxtab");
await page.click("#settings");
await page.waitForSelector(input);
const before = await chips();

// Clicks near the chips or on a result must not press a chip's ×
// (a <label> around the field used to forward them to the first one).
const colour = await page.$eval("dialog .form", (f) => f.style.getPropertyValue("--vm"));
await page.click("dialog .pkgfield .chips", { position: { x: 300, y: 10 } });
await page.click("dialog .field:has(.pkgfield) > small");
await page.click("dialog .field:has(.swatches) > span");
check("clicking near the chips removes nothing", (await chips()).join() === before.join(), (await chips()).join());
check("clicking the Colour heading changes nothing", (await page.$eval("dialog .form", (f) => f.style.getPropertyValue("--vm"))) === colour);
await page.fill(input, "nma");
await page.waitForSelector("dialog .pkgrow");
await page.fill(input, "tshark");
await page.waitForFunction(() => document.querySelector("dialog .pkgrow .name")?.textContent === "tshark");
await page.click("dialog .pkgrow .name");
check("clicking a result adds it and keeps the rest", (await chips()).join() === [...before, "tshark"].join(), (await chips()).join());
await page.click("dialog .chip:has-text('tshark') button");
check("× removes only its own chip", (await chips()).join() === before.join(), (await chips()).join());

await page.fill(input, "wiresh");
await page.waitForFunction(() => document.querySelectorAll("dialog .pkgrow").length === 3);
check("search as you type", (await rows()).join() === "wireshark,wireshark-cli,wireshark-qt", (await rows()).join());

await page.fill(input, "py");
await page.waitForFunction(() => document.querySelector("dialog .pkgrow .name")?.textContent === "python3");
const py = await page.$$eval("dialog .pkgrow", (els) => els.map((e) => e.textContent));
check("pinned name first, marked pinned", py[0].includes("pinned"), py[0]);
await page.screenshot({ path: `${shots}picker-1-search.png` });

await page.fill(input, "wireshark");
await page.waitForFunction(() => document.querySelector("dialog .pkgrow .name")?.textContent === "wireshark");
await page.press(input, "ArrowDown");
await page.press(input, "Enter");
check("arrow + Enter adds the highlighted package", (await chips()).includes("wireshark"));
check("query survives the add", (await page.inputValue(input)) === "wireshark" && (await page.$("dialog .pkgrow.added")) !== null);

await page.click("dialog .pkgrow:nth-child(2) .vers");
await page.waitForSelector("dialog .pill");
const pills = await page.$$eval("dialog .pill", (els) => els.map((e) => ({ t: e.textContent, off: e.disabled })));
check("versions listed newest first", pills.map((p) => p.t).join("|") === "newest4.4.1|4.4.180.0 MB|4.2.0no build", JSON.stringify(pills));
await page.click("dialog .vhead button");
await page.click("dialog .pkgrow:nth-child(1) .vers");
await page.waitForSelector("dialog .pill");
const wp = await page.$$eval("dialog .pill", (els) => els.map((e) => ({ t: e.textContent, off: e.disabled })));
check("unbuilt version struck out", wp.find((p) => p.t.startsWith("3.6.0"))?.off === true, JSON.stringify(wp));
await page.click("dialog .pill:has-text('4.2.0')");
check("pill adds attr@version", (await chips()).includes("wireshark@4.2.0"));
await page.screenshot({ path: `${shots}picker-2-versions.png` });

await page.fill(input, "wireshark-qt");
await page.press(input, "Enter");
await page.waitForSelector("dialog .chip.bad");
check("package with no aarch64 build is flagged", (await page.$eval("dialog .chip.bad", (e) => e.title)).includes("no aarch64"));

await page.press(input, "Escape");
check("Esc closes results, not Settings", await page.$eval("dialog.settings", (d) => d.open) && await page.$eval("dialog .pkgresults", (e) => e.hidden));

// The index unreachable: pinned names still come up, with a note.
page.once("dialog", (d) => d.accept());
await page.click("dialog header .ctl");
await page.reload();
indexUp = false;
await page.waitForSelector(".boxtab");
await page.click("#settings");
await page.fill(input, "cur");
await page.waitForSelector("dialog .pkgresults .warn");
check("index down: pinned names and a note", (await rows()).includes("curl"));
await page.screenshot({ path: `${shots}picker-3-offline.png` });
check("chips before", before.length > 0, before.join());

await browser.close();
process.exit(ok ? 0 : 1);
