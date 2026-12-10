// Headless check of container image boxes. Serves the site (with its
// registry proxy at /_registry/), boots a range of three boxes from a link,
// and checks: an arm64 image (nginx:alpine) pulled from Docker Hub runs its
// own command as the box's service and serves HTTP to a plain box; a
// busybox image runs the range's `command` with its `env`; an
// amd64 image (alpine, platform amd64, arch arm64) runs through qemu-user; terminals
// open in the image; Nix packages land on the image's PATH; the sidebar
// shows the image; and a reload pulls nothing (layers and tags from OPFS).
//
// X86_IMAGES=1 adds a `platform: amd64` image box with no arch, which runs
// on the QEMU engine (box.js autoArch) from an ext2 disk (about 3 minutes
// more). IMAGE_PREFIX=mirror.gcr.io/library/ pulls the Docker
// Hub images through Google's mirror instead (Docker Hub rate-limits
// anonymous pulls per IP, which shared CI and cloud hosts often hit).
// Needs the internet (Docker Hub, cache.nixos.org). Behind an HTTPS proxy,
// run it with NODE_USE_ENV_PROXY=1 so the registry proxy uses it.
//   node scripts/images.mjs [site-root]
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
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
const X86 = !!process.env.X86_IMAGES;
const CONFIG = `v: 1
networks:
  - name: lan
    subnet: 10.30.0.0/24
boxes:
  - name: web
    image: ${P}nginx:alpine
    color: "#2f9e44"
    nics:
      - net: lan
        ip: 10.30.0.20
    packages:
      - hello
    init: echo '<h1>from webrange init</h1>' > /usr/share/nginx/html/init.html
  - name: x86
    image: ${P}alpine:3.21
    platform: amd64
    arch: arm64
    color: "#9c36b5"
    nics:
      - net: lan
        ip: 10.30.0.30
  - name: bb
    image: ${P}busybox
    command: httpd -f -p 8080 -h /etc
    env:
      GREETING: hello from env
    nics:
      - net: lan
        ip: 10.30.0.40
${X86 ? `  - name: qx86
    platform: amd64
    image: ${P}nginx:alpine
    memoryMiB: 512
    nics:
      - net: lan
        ip: 10.30.0.50
` : ""}  - name: client
    color: "#d9480f"
    nics:
      - net: lan
        ip: 10.30.0.10
`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
let pulls = { blobs: 0, manifests: 0 };
page.on("request", (r) => {
	if (/\/_registry\/.*\/blobs\//.test(r.url())) pulls.blobs++;
	if (/\/_registry\/.*\/manifests\//.test(r.url())) pulls.manifests++;
});
page.on("console", (m) => m.type() === "error" && !/401/.test(m.text()) && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const ready = () => page.waitForFunction(() => window.webrange?.ready, null, { timeout: 600_000 }).catch(async (e) => {
	console.log("not ready:", await page.evaluate(() => JSON.stringify([...window.webrange.boxes.values()].map((b) => [b.name, b.state, b.error]))));
	throw e;
});
/** A command in a box's Alpine host. */
const run = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("sh", ["-c", c], { user: "root" });
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);
/** A command inside an image box's image. */
const inImage = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).enterSh(c);
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);
const state = (box) => page.evaluate((b) => { const x = window.webrange.boxes.get(b); return { state: x.state, error: x.error }; }, box);
const shot = (name) => page.screenshot({ path: `${shots}${name}.png` });
const retry = async (fn, tries = 20) => {
	let r;
	for (let i = 0; i < tries; i++) {
		r = await fn();
		if (r.code === 0) return r;
		await page.waitForTimeout(500);
	}
	return r;
};

const t0 = Date.now();
await page.goto(`http://localhost:${port}/#c=${deflateRawSync(Buffer.from(CONFIG)).toString("base64url")}`);
await page.waitForSelector(".boxtab");
await page.waitForTimeout(1500);
await shot("img-1-pulling");
await ready();
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true, `${pulls.blobs} blobs, ${pulls.manifests} manifests`);
for (const b of ["web", "x86", "bb", "client", ...(X86 ? ["qx86"] : [])]) check(`${b} running`, (await state(b)).state === "running", JSON.stringify(await state(b)));

// arm64 image: its own command is the box's service
const info = await page.evaluate(() => { const i = window.webrange.boxes.get("web").image; return { arch: i.platform.architecture, digest: i.digest, layers: i.layers.length }; });
check("nginx:alpine pulled for arm64", info.arch === "arm64" && /^sha256:/.test(info.digest), JSON.stringify(info));
const os = await inImage("web", "cat /etc/os-release; command -v nginx");
check("terminal-side exec runs in the image", /Alpine/.test(os.out) && /\/usr\/sbin\/nginx/.test(os.out), os.out.split("\n")[0]);
const page1 = await retry(() => run("client", "wget -qO- -T 3 http://web/"));
check("nginx (the image's CMD) serves the client", /Welcome to nginx/.test(page1.out), page1.out.slice(0, 80));
const page2 = await retry(() => run("client", "wget -qO- -T 3 http://web/init.html"));
check("range init ran inside the image", /from webrange init/.test(page2.out), page2.out);
check("nginx runs as the image's nginx user", /nginx/.test((await inImage("web", "ps -o user,args | grep 'worker process' | grep -v grep")).out));
check("Nix package on the image's PATH", (await inImage("web", "hello")).out === "Hello, world!");
check("names resolve inside the image", (await inImage("web", "ping -c 1 -W 2 client >/dev/null && echo up")).out === "up");
check("image's root is writable (overlay)", (await inImage("web", "echo hi > /etc/webrange-test && cat /etc/webrange-test")).out === "hi");

// command and env from the range config
check("command replaces the image's CMD", (await retry(() => run("client", "wget -qO- -T 3 http://bb:8080/hostname"))).out === "bb");
check("env reaches the image", (await inImage("bb", "echo $GREETING")).out === "hello from env");

// amd64 image through qemu-user
const x = await inImage("x86", "uname -m; apk --print-arch; od -An -tx1 -j18 -N1 /bin/busybox");
check("amd64 image runs through qemu-user", /x86_64[\s\S]*x86_64[\s\S]*3e/.test(x.out), x.out.replace(/\n/g, " | "));
check("emulated box reaches nginx", /Welcome to nginx/.test((await retry(() => inImage("x86", "wget -qO- -T 3 http://web/"))).out));

// amd64 image on the QEMU engine: the whole box is x86
if (X86) {
	check("client reaches nginx on the x86 box", /Welcome to nginx/.test((await retry(() => run("client", "wget -qO- -T 3 http://qx86/"), 40)).out));
	const q = await inImage("qx86", "uname -m; ps -o user,args | grep 'worker process' | grep -v grep");
	check("amd64 image box runs on the x86 engine, nginx as its user", /^x86_64/.test(q.out) && /^nginx /m.test(q.out), q.out.replace(/\n/g, " | "));
	check("platform: amd64 without arch picked the x86 engine", await page.evaluate(() => window.webrange.boxes.get("qx86").arch === "amd64"));
	const d = await inImage("qx86", "echo hi > /etc/t && ln /etc/t /etc/t2 && chown nginx /etc/t && stat -c '%h %U' /etc/t2 && df -m / | tail -1");
	check("x86 box's image disk: writes, hard links, owners, free space", /^2 nginx$/m.test(d.out) && /\/dev\/vda/.test(d.out), d.out.replace(/\n/g, " | "));
}

// Terminals open in the image
const win = page.locator(".win[data-box=web]").first();
await win.locator(".term:not(.hidden)").click();
await page.keyboard.type("echo in-$(cat /etc/alpine-release | cut -c1)-$(id -u) && ls /docker-entrypoint.d | wc -l\n");
await page.waitForFunction(() => /in-3-0/.test(document.querySelector(".win[data-box=web] .term:not(.hidden)")?.textContent), null, { timeout: 15_000 }).catch(() => {});
check("terminal opens in the image", /in-3-0/.test(await win.locator(".term:not(.hidden)").textContent()));
await page.click(".boxtab:has-text('web')");
const detail = await page.textContent("#sidebar .detail");
check("sidebar shows the image", /nginx:alpine/.test(detail) && /arm64/.test(detail), detail.replace(/\s+/g, " ").slice(0, 160));
await page.click(".boxtab:has-text('x86')");
check("sidebar says x86 is emulated", /amd64[\s\S]*emulated|qemu/i.test(await page.textContent("#sidebar .detail")));
await shot("img-2-running");

// Reload: everything from OPFS, nothing from the registry
if (!process.env.NO_OPFS) {
	pulls = { blobs: 0, manifests: 0 };
	await page.reload();
	await ready();
	check("reload pulls nothing", pulls.blobs === 0 && pulls.manifests === 0, JSON.stringify(pulls));
	check("nginx again after reload", /Welcome to nginx/.test((await retry(() => run("client", "wget -qO- -T 3 http://web/"))).out));
}

await browser.close();
console.log(ok ? "\nall image checks passed" : "\nSOME IMAGE CHECKS FAILED");
process.exit(ok ? 0 : 1);
