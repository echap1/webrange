// Headless check of box files (`files:`): a range from a link whose boxes
// carry files, booted, then checked inside each box: text and binary
// (base64) contents byte for byte, a big binary file (sent in chunks),
// mode and owner, missing directories made, files there before `init`
// runs, and in a container image box, files inside the image before its
// command starts (busybox httpd serves one) with the owner from the
// image's own passwd.
//
// X86=1 adds an amd64 (QEMU) box (about 3 minutes more). IMAGE_PREFIX as
// in images.mjs (mirror.gcr.io/library/ in the cloud); NO_IMAGE=1 skips
// the image box. Needs cache.nixos.org and a registry. Behind an HTTPS
// proxy, run it with NODE_USE_ENV_PROXY=1.
//   node scripts/files.mjs [site-root]
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
const X86 = !!process.env.X86;
const IMAGE = !process.env.NO_IMAGE;

// A small binary with every byte value, and a big one (pseudo-random, so it doesn't compress) to go in chunks.
const small = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const big = Buffer.alloc(150_000);
for (let i = 0, x = 12345; i < big.length; i++) big[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const wrap = (b) => b.toString("base64").replace(/.{1,76}/g, "$&\n").trimEnd().split("\n").map((l) => `          ${l}`).join("\n");

const plainFiles = (user) => `    files:
      - path: /etc/motd
        content: |
          Authorised users only.
          second line
      - path: /opt/deep/er/hello
        mode: "755"
        owner: ${user}
        content: |
          #!/bin/sh
          echo "hello from $(hostname)"
      - path: /opt/small.bin
        base64: ${small.toString("base64")}
      - path: /opt/big.bin
        mode: "600"
        base64: |
${wrap(big)}
      - path: /opt/empty
      - path: /var/run/check.txt
        content: through a symlinked dir
    init: /opt/deep/er/hello > /tmp/init-saw.txt; ls -l /opt/big.bin >> /tmp/init-saw.txt`;

const CONFIG = `v: 1
networks:
  - name: lan
    subnet: 10.40.0.0/24
boxes:
  - name: plain
    nics:
      - net: lan
        ip: 10.40.0.10
${plainFiles("user")}
${IMAGE ? `  - name: img
    image: ${P}busybox
    command: httpd -f -p 8080 -h /www
    nics:
      - net: lan
        ip: 10.40.0.20
    files:
      - path: /www/index.html
        owner: nobody
        content: |
          <h1>served from a range file</h1>
` : ""}${X86 ? `  - name: pc
    arch: amd64
    nics:
      - net: lan
        ip: 10.40.0.30
${plainFiles("nobody")}
` : ""}`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (m) => (m.type() === "error" || /writing .* exited/.test(m.text())) && !/401/.test(m.text()) && console.log("[page]", m.text()));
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
const inImage = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).enterSh(c);
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);

const t0 = Date.now();
const link = `http://localhost:${port}/#c=${deflateRawSync(Buffer.from(CONFIG)).toString("base64url")}`;
console.log(`link: ${(link.length / 1024).toFixed(0)} KiB`);
await page.goto(link);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 900_000 }).catch(async (e) => {
	console.log("not ready:", await page.evaluate(() => JSON.stringify([...window.webrange.boxes.values()].map((b) => [b.name, b.state, b.error]))));
	throw e;
});
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true);

for (const box of ["plain", ...(X86 ? ["pc"] : [])]) {
	const user = box === "pc" ? "nobody" : "user";
	check(`${box}: text file`, (await run(box, "cat /etc/motd")).out === "Authorised users only.\nsecond line");
	const st = (await run(box, "stat -c '%a %U %G' /opt/deep/er/hello /opt/small.bin /opt/big.bin /opt/empty")).out.split("\n");
	const grp = (await run(box, `id -gn ${user}`)).out;
	check(`${box}: modes and owners`, st[0] === `755 ${user} ${grp}` && st[1] === "644 root root" && st[2] === "600 root root" && st[3] === "644 root root", st.join(" | "));
	check(`${box}: missing directories made, script runs`, (await run(box, "/opt/deep/er/hello")).out === `hello from ${box}`);
	check(`${box}: binary file byte for byte`, (await run(box, "sha256sum /opt/small.bin")).out.startsWith(sha(small)));
	check(`${box}: big binary file (chunked) byte for byte`, (await run(box, "sha256sum /opt/big.bin")).out.startsWith(sha(big)));
	check(`${box}: empty file`, (await run(box, "wc -c < /opt/empty")).out === "0");
	let saw = "";
	for (let i = 0; i < 20 && !/big\.bin/.test(saw); i++) saw = (await run(box, "cat /tmp/init-saw.txt 2>/dev/null")).out, await page.waitForTimeout(250);
	check(`${box}: init saw the files`, saw.startsWith(`hello from ${box}`) && /150000/.test(saw), saw.replace(/\n/g, " | "));
	const vr = await run(box, "readlink /var/run; cat /run/check.txt");
	check(`${box}: symlinked parent (/var/run -> /run) followed`, /run\nthrough a symlinked dir$/.test(vr.out), vr.out.replace(/\n/g, " | "));
	check(`${box}: no temp file left`, (await run(box, "ls /tmp/.webrange-file.b64 2>&1")).code !== 0);
}

if (IMAGE) {
	check("img: file inside the image, owner from its passwd", (await inImage("img", "cat /www/index.html; stat -c '%U' /www/index.html")).out === "<h1>served from a range file</h1>\nnobody");
	check("img: not in the box's own root", (await run("img", "ls /www 2>&1")).code !== 0);
	let r;
	for (let i = 0; i < 20; i++) {
		r = await run("plain", "wget -qO- -T 3 http://img:8080/");
		if (!r.code) break;
		await page.waitForTimeout(500);
	}
	check("img: the image's command serves it", /served from a range file/.test(r.out), r.out);
}
await page.screenshot({ path: `${shots}files.png` });

// The page rewrites its link with the binaries carried raw (#x=, LZMA); that link boots the same files.
const hash = await page.evaluate(() => location.hash);
check("the range link carries binaries raw (#x=), shorter", hash.startsWith("#x=") && hash.length < link.length, `${(link.length / 1024).toFixed(0)} -> ${(hash.length / 1024).toFixed(0)} KiB`);
await page.reload();
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 900_000 });
check("the #x= link boots the same files", (await run("plain", "sha256sum /opt/big.bin /opt/small.bin")).out.split("\n").map((l) => l.split(" ")[0]).join() === [sha(big), sha(small)].join());
check("its config text is the original", (await page.evaluate(() => window.webrange.config)) === CONFIG);

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
