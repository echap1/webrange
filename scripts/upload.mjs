// Headless check of uploads into a box (ui/upload.js, src/upload.js):
// files dropped on a terminal go into its shell's working directory,
// owned by the shell's user, after the overlay names the target and the
// sheet lists the files (with a "replaces" mark for one already there and
// +x for an ELF). Then the box's Upload button (file picker) into a
// container image box's terminal, and a Settings > files: entry with a big
// binary (the editor stays quick and hides its base64).
//
// LOCAL=1 runs the image box in local Docker through the helper instead
// (needs dockerd; as scripts/local.mjs). IMAGE_PREFIX as in images.mjs
// (mirror.gcr.io/library/ in the cloud). Behind an HTTPS proxy, run it
// with NODE_USE_ENV_PROXY=1.
//   node scripts/upload.mjs [site-root]
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const P = process.env.IMAGE_PREFIX ?? "";
const LOCAL = !!process.env.LOCAL;
const helperPort = 17000 + Math.floor(Math.random() * 1000);
if (LOCAL) {
	const helper = spawn(process.execPath, [fileURLToPath(new URL("../helper/webrange-helper.mjs", import.meta.url)), "--port", String(helperPort)],
		{ stdio: ["ignore", "pipe", "inherit"] });
	if (process.env.VERBOSE) helper.stdout.on("data", (d) => process.stdout.write(`[helper] ${d}`));
	await new Promise((r) => helper.stdout.once("data", r));
	process.on("exit", () => helper.kill());
}

const big = Buffer.alloc(300_000);
for (let i = 0, x = 777; i < big.length; i++) big[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60, 1)]);
const sha = (b) => createHash("sha256").update(b).digest("hex");

const README = "https://raw.githubusercontent.com/echap1/webrange/main/README.md";
const CONFIG = `v: 1
${LOCAL ? `helper: ws://127.0.0.1:${helperPort}\n` : ""}networks:
  - name: lan
    subnet: 10.41.0.0/24
boxes:
  - name: plain
    nics:
      - net: lan
        ip: 10.41.0.10
    files:
      - path: /opt/readme.md
        url: ${README}
        owner: user
  - name: bad
    files:
      - path: /opt/nope
        url: https://webrange.invalid/nope
  - name: img
    image: ${P}alpine:3.20
    command: sleep 100000
    files:
      - path: /opt/readme.md
        url: ${README}
    nics:
      - net: lan
        ip: 10.41.0.20
`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
if (LOCAL) await ctx.addInitScript(() => localStorage.setItem("webrange.backend", "local"));
const page = await ctx.newPage();
page.on("console", (m) => m.type() === "error" && !/401/.test(m.text()) && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const run = (box, cmd) => page.evaluate(async ([b, c]) => {
	const x = window.webrange.boxes.get(b);
	const r = x.local ? await x.vm.exec("/bin/sh", ["-c", c], { user: "root" }) : x.isImage ? await x.enterSh(c) : await x.vm.exec("sh", ["-c", c], { user: "root" });
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);

const t0 = Date.now();
await page.goto(`http://localhost:${port}/#c=${deflateRawSync(Buffer.from(CONFIG)).toString("base64url")}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 900_000 }).catch(async (e) => {
	console.log("not ready:", await page.evaluate(() => JSON.stringify([...window.webrange.boxes.values()].map((b) => [b.name, b.state, b.error]))));
	throw e;
});
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s${LOCAL ? " (img in local Docker)" : ""}`, true);
check("img runs where asked", (await page.evaluate(() => !!window.webrange.boxes.get("img").local)) === LOCAL);

// url: files, downloaded by the page at boot
for (const b of ["plain", "img"]) {
	const r = (await run(b, "head -n 1 /opt/readme.md; stat -c %U /opt/readme.md")).out;
	check(`${b}: url: file downloaded at boot`, /^# WebRange\n(user|root)$/i.test(r), r);
}
const bad = await page.evaluate(() => { const b = window.webrange.boxes.get("bad"); return `${b.state}: ${b.error}`; });
check("a url: file that can't be downloaded fails its box, saying why", /^failed: .*files: can't download https:\/\/webrange\.invalid\/nope/.test(bad), bad);

// --- drop on the plain box's terminal --------------------------------
const win = (box) => `.win[data-box=${box}]:not(.browser)`;
if (!(await page.$(win("plain")))) await page.evaluate(() => window.webrange.newWindow(window.webrange.boxes.get("plain")));
await page.waitForFunction(() => document.querySelector(".win[data-box=plain] .tab .tlabel")?.textContent.includes(":"), null, { timeout: 60_000 });
await page.click(`${win("plain")} .term`);
await page.keyboard.type("mkdir -p ~/dl/sub && cd ~/dl/sub && echo old > a.txt\n");
await page.waitForFunction(() => document.querySelector(".win[data-box=plain] .tab.on .tlabel")?.textContent.startsWith("sub"), null, { timeout: 20_000 });

// Drag events with a DataTransfer made in the page (Chromium gives page-made items no entries, so the files list is used).
await page.evaluate(([bigB64, elfB64]) => {
	const bytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
	const dt = new DataTransfer();
	dt.items.add(new File(["new text\n"], "a.txt", { type: "text/plain" }));
	dt.items.add(new File([bytes(elfB64)], "tool"));
	dt.items.add(new File([bytes(bigB64)], "big.bin"));
	window.__dt = dt;
	const el = document.querySelector(".win[data-box=plain]:not(.browser) .term");
	el.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
	el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
}, [big.toString("base64"), elf.toString("base64")]);
await page.waitForFunction(() => /owned by/.test(document.querySelector(".win[data-box=plain] .dropzone small")?.textContent ?? ""), null, { timeout: 20_000 });
const over = await page.evaluate(() => {
	const z = document.querySelector(".win[data-box=plain] .dropzone");
	return { shown: !z.hidden, dest: z.querySelector(".dest").textContent, what: z.querySelector("small").textContent };
});
check("drag overlay names box, directory and user", over.shown && over.dest === "plain/home/user/dl/sub" && /3 items · owned by user/.test(over.what), JSON.stringify(over));
await page.screenshot({ path: `${shots}upload-drag.png` });
await page.evaluate(() => {
	const el = document.querySelector(".win[data-box=plain]:not(.browser) .term");
	el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__dt }));
});
await page.waitForFunction(() => !document.querySelector(".win[data-box=plain] .upsheet footer .primary")?.disabled, null, { timeout: 20_000 });
const sheet = await page.evaluate(() => {
	const s = document.querySelector(".win[data-box=plain] .upsheet");
	return {
		dir: s.querySelector(".destrow input").value,
		rows: [...s.querySelectorAll(".upfiles li")].map((li) => li.textContent),
		note: s.querySelector(".note").textContent,
		overlay: !document.querySelector(".win[data-box=plain] .dropzone").hidden,
	};
});
check("sheet: destination is the shell's directory", sheet.dir === "/home/user/dl/sub", sheet.dir);
check("sheet: a.txt replaces, tool is +x, sizes shown", /a\.txtreplaces/.test(sheet.rows[0]) && /tool\+x/.test(sheet.rows[1]) && /big\.bin300 KB/.test(sheet.rows[2]), sheet.rows.join(" | "));
check("sheet: owner and size summary", /3 files, 300 KB · owned by user/.test(sheet.note) && !sheet.overlay, sheet.note);
await page.screenshot({ path: `${shots}upload-sheet.png` });
const t1 = Date.now();
await page.click(`${win("plain")} .upsheet footer .primary`);
await page.waitForFunction(() => /Uploaded 3 files/.test(document.querySelector(".win[data-box=plain] .upsheet .note")?.textContent ?? ""), null, { timeout: 120_000 });
check(`uploaded in ${((Date.now() - t1) / 1000).toFixed(1)} s`, true);
await page.screenshot({ path: `${shots}upload-done.png` });
const st = (await run("plain", "cd /home/user/dl/sub && cat a.txt && stat -c '%a %U %G %n' a.txt tool big.bin && sha256sum big.bin && ls -a")).out;
check("a.txt replaced", st.startsWith("new text\n"), st);
check("owned by user, tool executable", /644 user \S+ a\.txt/.test(st) && /755 user \S+ tool/.test(st) && /644 user \S+ big\.bin/.test(st), st);
check("big.bin byte for byte", st.includes(sha(big)));
check("no partial files left", !/webrange-part/.test(st) && !(await run("plain", "ls /tmp/.webrange-upload* 2>/dev/null")).out);
await page.mouse.move(5, 5);
await page.waitForFunction(() => !document.querySelector(".win[data-box=plain] .upsheet"), null, { timeout: 10_000 });
check("sheet closes by itself", true);

// --- the img box's Upload button (file picker) -----------------------
const upFile = "/tmp/webrange-upload-test.txt";
writeFileSync(upFile, "picked\n");
await page.evaluate(() => window.webrange.sidebar.select(window.webrange.boxes.get("img")));
const sidebarBtns = await page.$$eval("#sidebar .actions button", (bs) => bs.map((b) => b.textContent));
check("toolbar: Upload… next to New window and Web browser, no New tab", sidebarBtns.join() === "New window,Web browser,Upload…,Configure…", sidebarBtns.join());
const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#sidebar .actions button:has-text('Upload…')")]);
await chooser.setFiles(upFile);
await page.waitForFunction(() => !document.querySelector(".win[data-box=img] .upsheet footer .primary")?.disabled, null, { timeout: 30_000 }).catch(async (e) => { console.log(await page.evaluate(() => document.querySelector(".win[data-box=img] .upsheet")?.innerText)); await page.screenshot({ path: "/tmp/webrange-shots/upload-fail.png" }); throw e; });
const idir = await page.$eval(`${win("img")} .upsheet .destrow input`, (i) => i.value);
const inote = await page.$eval(`${win("img")} .upsheet .note`, (n) => n.textContent);
check("img: sheet opens in a new terminal, at the image user's directory", idir === "/root" || idir === "/", `${idir} · ${inote}`);
await page.fill(`${win("img")} .upsheet .destrow input`, "/srv/new dir");
await page.waitForFunction(() => /directory will be made/.test(document.querySelector(".win[data-box=img] .upsheet .note")?.textContent ?? ""), null, { timeout: 10_000 });
check("img: a new destination is noted", true);
await page.keyboard.press("Enter");
await page.waitForFunction(() => /Uploaded 1 file/.test(document.querySelector(".win[data-box=img] .upsheet .note")?.textContent ?? ""), null, { timeout: 60_000 });
const ir = (await run("img", "cat '/srv/new dir/webrange-upload-test.txt'; stat -c '%a %U' '/srv/new dir/webrange-upload-test.txt'")).out;
check("img: file inside the image", ir === "picked\n644 root", ir);
if (!LOCAL) check("img: not in the box's own root", (await page.evaluate(async () => (await window.webrange.boxes.get("img").sh("ls '/srv/new dir' 2>&1")).exitCode)) !== 0);
await page.screenshot({ path: `${shots}upload-img.png` });

// Local boxes' terminals know their shell's pid now: their titles follow the shell too.
if (LOCAL) {
	await page.click(`${win("img")} .term`);
	await page.keyboard.type("cd /srv\n");
	await page.waitForFunction(() => document.querySelector(".win[data-box=img] .tab.on .tlabel")?.textContent.startsWith("srv"), null, { timeout: 20_000 }).then(() => check("local terminal title follows its shell", true), () => check("local terminal title follows its shell", false));
}

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
