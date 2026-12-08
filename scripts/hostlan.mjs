// Headless check of host LAN and port forwards (src/hostnet.js) through the
// local helper (helper/webrange-helper.mjs), run on this machine:
//
//   - TCP from a box to a server on this machine's LAN address: a banner,
//     5 MiB each way, a refused port that refuses at once;
//   - UDP echo through the helper;
//   - hostLan per network (on), per box (on in a network without it, and
//     off in a network with it), and a network without it;
//   - a port forward: 127.0.0.1:<port> here reaches a box's service;
//   - the sidebar shows the helper.
//
// Run inside `nix develop` (it sets CHROME and PLAYWRIGHT_CORE):
//   node scripts/hostlan.mjs [site-root]
import { spawn } from "node:child_process";
import { createServer, connect } from "node:net";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const rnd = (base) => base + Math.floor(Math.random() * 1000);
const port = rnd(18000), helperPort = rnd(17000), fwdPort = rnd(16000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
const helper = spawn(process.execPath, [fileURLToPath(new URL("../helper/webrange-helper.mjs", import.meta.url)), "--port", String(helperPort)],
	{ stdio: ["ignore", "pipe", "inherit"] });
helper.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(`[helper] ${d}`));
await new Promise((r) => helper.stdout.once("data", r));
process.on("exit", () => { server.kill(); helper.kill(); });

// This machine's LAN address, which the helper allows by default.
const hostIp = Object.values(networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal)?.address;
if (!hostIp) throw new Error("no non-loopback IPv4 address to test with");

// Services on the host: a banner, a sink that counts, a source, a UDP echo, and a closed port.
const listen = (fn) => new Promise((r) => { const s = createServer(fn); s.listen(0, "0.0.0.0", () => r(s.address().port)); });
const banner = await listen((s) => s.end("hello from the host\n"));
let sunk = 0;
const sinkDone = { p: null };
const sink = await listen((s) => { let n = 0; sinkDone.p = new Promise((r) => s.on("end", () => { sunk = n; s.end(); r(); })); s.on("data", (d) => (n += d.length)); });
const source = await listen((s) => s.end(Buffer.alloc(5 << 20, 0x61)));
// A port nothing listens on: listen, then close.
const refused = await new Promise((r) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const udp = createSocket("udp4");
udp.on("message", (m, from) => udp.send(Buffer.concat([Buffer.from("echo:"), m]), from.port, from.address));
await new Promise((r) => udp.bind(0, "0.0.0.0", r));
const udpPort = udp.address().port;

const CONFIG = `v: 1
helper: ws://127.0.0.1:${helperPort}
networks:
  - name: lan
    subnet: 10.10.0.0/24
    hostLan: true
  - name: other
    subnet: 10.20.0.0/24
forwards:
  - port: ${fwdPort}
    box: a
    to: 8080
boxes:
  - name: a
    nics:
      - net: lan
        ip: 10.10.0.10
    init: |
      cat > /usr/local/bin/hi <<'END'
      #!/bin/sh
      echo "hello from box a"
      END
      chmod +x /usr/local/bin/hi
      setsid nc -lk -p 8080 -e /usr/local/bin/hi </dev/null >/dev/null 2>&1 &
  - name: off
    hostLan: false
    nics:
      - net: lan
        ip: 10.10.0.11
  - name: b
    nics:
      - net: other
        ip: 10.20.0.10
  - name: c
    hostLan: [${hostIp}/32]${process.env.X86 ? "\n    arch: amd64" : ""}
    nics:
      - net: other
        ip: 10.20.0.11
`;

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
const frag = await (async () => {
	const bytes = new TextEncoder().encode(CONFIG);
	const z = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
	return "c=" + Buffer.from(z).toString("base64url");
})();
await page.goto(`http://localhost:${port}/#${frag}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 180_000 });
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true);
await page.waitForFunction(() => window.webrange.hostNet?.link.up, null, { timeout: 10_000 }).catch(() => {});
check("page connected to the helper", await page.evaluate(() => window.webrange.hostNet?.link.up));
check("sidebar shows the helper", /Helper: connected/.test(await page.textContent(".hostline")), await page.textContent(".hostline"));

let r = await run("a", `nc -w 5 ${hostIp} ${banner}`);
check("a (network hostLan) reads a host banner", r.out === "hello from the host", r.out);

let t = Date.now();
r = await run("a", `nc -w 3 ${hostIp} ${refused} </dev/null; echo rc=$?`);
check("a: a closed host port refuses at once", /rc=1/.test(r.out) && Date.now() - t < 2500, `${r.out.replace(/\n/g, " | ")} in ${Date.now() - t} ms`);

t = Date.now();
r = await run("a", `nc -w 20 ${hostIp} ${source} | wc -c`);
check("a downloads 5 MiB from the host", r.out === String(5 << 20), `${r.out} bytes in ${((Date.now() - t) / 1000).toFixed(1)} s`);

t = Date.now();
r = await run("a", `dd if=/dev/zero bs=64k count=80 2>/dev/null | nc -w 5 ${hostIp} ${sink}; echo rc=$?`);
await Promise.race([sinkDone.p, new Promise((res) => setTimeout(res, 5000))]);
check("a uploads 5 MiB to the host", sunk === 5 << 20, `${sunk} bytes in ${((Date.now() - t) / 1000).toFixed(1)} s`);

r = await run("a", `echo ping | nc -u -w 2 ${hostIp} ${udpPort}`);
check("a: UDP echo through the helper", r.out === "echo:ping", r.out);

r = await run("off", `nc -w 3 ${hostIp} ${banner} </dev/null; echo rc=$?`);
check("off (hostLan: false) can't reach the host", !/hello/.test(r.out), r.out.replace(/\n/g, " | "));

r = await run("b", `nc -w 3 ${hostIp} ${banner} </dev/null; echo rc=$?`);
check("b (network without hostLan) can't reach the host", !/hello/.test(r.out), r.out.replace(/\n/g, " | "));

r = await run("c", `nc -w 5 ${hostIp} ${banner}`);
check("c (box hostLan list) reads the host banner", r.out === "hello from the host", r.out);

// The forward: localhost here -> a:8080.
const viaForward = await new Promise((res) => {
	const s = connect(fwdPort, "127.0.0.1");
	let got = "";
	s.on("data", (d) => (got += d));
	s.on("close", () => res(got));
	s.on("error", (e) => res(`error ${e.message}`));
	setTimeout(() => { s.destroy(); res(got || "timeout"); }, 10000);
});
check("forward 127.0.0.1:port reaches box a's service", viaForward.trim() === "hello from box a", viaForward.trim());

await page.click("#settings");
await page.click("dialog nav [data-section=networks]");
await page.waitForSelector("dialog .hoststatus p");
check("Settings > Networks shows the helper connected", /Helper connected/.test(await page.textContent("dialog .hoststatus")), await page.textContent("dialog .hoststatus"));
await page.screenshot({ path: "/tmp/webrange-shots/hostlan-settings.png" });

await browser.close();
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
