// Headless check of the phone layout (src/ui/mobile.js) with Playwright's
// phone emulation: one window at a time filling the page, the sidebar as a
// drawer that switches boxes and opens Settings and web browsers, the
// extra keys (Ctrl, arrows) reaching the shell, and the desktop layout
// coming back unchanged when the page is desktop-sized.
//
//   node scripts/mobile.mjs [site-root]      (SHOT=dir/ keeps screenshots)
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium, devices } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const ctx = await browser.newContext({ ...devices["Pixel 7"] });
const page = await ctx.newPage();
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const shot = (name) => page.screenshot({ path: `${shots}mobile-${name}.png` });
const front = () => page.evaluate(() => {
	const shown = [...document.querySelectorAll("#desktop .win")].filter((el) => getComputedStyle(el).visibility === "visible" && el.offsetWidth);
	const d = document.querySelector("#desktop").getBoundingClientRect();
	return shown.map((el) => {
		const r = el.getBoundingClientRect();
		return { box: el.dataset.box ?? null, cls: el.className, fills: Math.abs(r.width - d.width) < 2 && Math.abs(r.height - d.height) < 2 };
	});
});
const paneText = () => page.locator("#desktop .win.mfront .term:not(.hidden)").textContent();
const waitText = (re, ms = 15_000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector("#desktop .win.mfront .term:not(.hidden)")?.textContent ?? ""), re.source, { timeout: ms }).then(() => true, () => false);

await page.goto(`http://localhost:${port}/`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 180_000 });
await page.waitForTimeout(1500);
await shot("1-terminal");
check("phone layout on", await page.evaluate(() => document.documentElement.classList.contains("mobile")));
let f = await front();
check("one window shown, filling the page", f.length === 1 && f[0].fills, JSON.stringify(f));
check("the first box's terminal is in front", f[0]?.box === "attacker");
check("sidebar is a closed drawer", await page.evaluate(() => document.querySelector("#sidebar").getBoundingClientRect().right <= 0));
check("extra keys shown", await page.isVisible("#mkeys"));
check("top bar names the box", /attacker/i.test(await page.textContent("#mtitle")), await page.textContent("#mtitle"));

// Typing, then the extra keys: Ctrl+C interrupts, ↑ recalls the last command.
await page.locator("#desktop .win.mfront .term:not(.hidden)").tap();
await waitText(/\$ ?$/m, 20_000);
await page.keyboard.type("echo phone-$((6*7))");
await page.keyboard.press("Enter");
check("typed command runs", await waitText(/phone-42/));
await page.keyboard.type("sleep 100");
await page.keyboard.press("Enter");
await page.waitForTimeout(500);
await page.tap("#mkeys button[data-mod=ctrl]");
check("Ctrl latches", await page.evaluate(() => document.querySelector("#mkeys [data-mod=ctrl]").classList.contains("on")));
await page.keyboard.type("c");
check("Ctrl releases after one key", !(await page.evaluate(() => document.querySelector("#mkeys [data-mod=ctrl]").classList.contains("on"))));
await page.keyboard.type("echo rc=$?");
await page.keyboard.press("Enter");
check("Ctrl then c interrupts (rc=130)", await waitText(/rc=130/), (await paneText()).slice(-120));
await page.tap("#mkeys button[aria-label=Up]");
await page.waitForTimeout(300);
await page.keyboard.press("Enter");
check("↑ recalls the last command", await page.waitForFunction(() => ((document.querySelector("#desktop .win.mfront .term:not(.hidden)")?.textContent ?? "").match(/rc=0/g) ?? []).length >= 1, null, { timeout: 10_000 }).then(() => true, () => false));
await page.tap("#mkeys button:text-is('Tab')");
check("terminal kept focus through the extra keys", await page.evaluate(() => document.activeElement?.closest(".win.mfront") != null));
await shot("2-typed");

// The drawer: switch to the other box.
await page.tap("#mnavbtn");
await page.waitForTimeout(400);
check("drawer opens", await page.evaluate(() => document.querySelector("#sidebar").getBoundingClientRect().left >= 0));
check("drawer lists the open windows", (await page.locator(".mwins li .go").count()) === 2);
await shot("3-drawer");
await page.tap(".boxtab:has-text('target')");
await page.waitForTimeout(500);
f = await front();
check("box tab shows its terminal", f.length === 1 && f[0].box === "target" && f[0].fills, JSON.stringify(f));
check("drawer closes", await page.evaluate(() => document.querySelector("#sidebar").getBoundingClientRect().right <= 0));
check("the other terminal still lives", (await page.locator("#desktop .win.term-hidden, #desktop .win[data-box=attacker]").count()) === 1);

// Settings, fullscreen, closed from the top bar.
await page.tap("#mnavbtn");
await page.waitForTimeout(300);
await page.tap(".mactions button:text-is('Settings')");
await page.waitForTimeout(600);
f = await front();
check("Settings fills the page", f.length === 1 && /settings/.test(f[0].cls) && f[0].fills, JSON.stringify(f));
check("no keys row for Settings", !(await page.isVisible("#mkeys")));
await shot("4-settings");
await page.tap("#mclose");
await page.waitForTimeout(400);
f = await front();
check("closing Settings shows the terminal again", f.length === 1 && f[0].box === "target", JSON.stringify(f));

// A web browser window from the box's details.
await page.tap("#mnavbtn");
await page.waitForTimeout(300);
await page.tap("#sidebar .detail .actions button:text-is('Web browser')");
await page.waitForTimeout(1500);
f = await front();
check("web browser fills the page", f.length === 1 && /browser/.test(f[0].cls) && f[0].fills, JSON.stringify(f));
await shot("5-browser");
await page.tap("#mnavbtn");
await page.waitForTimeout(300);
check("drawer lists 3 windows", (await page.locator(".mwins li .go").count()) === 3);
await page.tap(".mwins li:has-text('attacker') .go");
await page.waitForTimeout(400);
f = await front();
check("window list switches", f.length === 1 && f[0].box === "attacker" && /win(?!.*browser)/.test(f[0].cls), JSON.stringify(f));

// Turned into a desktop-sized window: the window manager is back, as it was.
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(600);
check("phone layout off at desktop size", !(await page.evaluate(() => document.documentElement.classList.contains("mobile"))));
f = await front();
check("desktop windows back at their own sizes", f.length === 3 && f.every((w) => !w.fills), JSON.stringify(f));
check("phone-only controls hidden", !(await page.isVisible("#mnavbtn")) && !(await page.isVisible("#mkeys")));
await shot("6-desktop");
await ctx.close();

// A desktop browser never sees the phone layout.
const dpage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await dpage.goto(`http://localhost:${port}/`);
await dpage.waitForSelector(".win");
check("desktop: no phone layout", !(await dpage.evaluate(() => document.documentElement.classList.contains("mobile"))) && !(await dpage.isVisible("#mnavbtn")));

await browser.close();
console.log(ok ? "PASS" : "FAILED");
process.exit(ok ? 0 : 1);
