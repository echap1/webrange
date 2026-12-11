// Headless check of boxes on your computer (src/local.js, helper/docker.mjs):
// the real helper runs a range's container image boxes in this machine's
// Docker while plain boxes stay in the browser, all on the range's networks.
//
//   - a pulled image (nginx) and a Dockerfile build (busybox httpd) run as
//     containers; plain boxes boot in the page;
//   - in-browser box -> container: HTTP, a 5 MiB download and a 5 MiB upload,
//     byte for byte (frames through the pump, segmented and checksummed);
//   - container -> in-browser box, and container -> container;
//   - a container with two NICs routes between the range's networks for an
//     in-browser box on the far side (routes set by the sidecar);
//   - `files:` (with an owner from the image) and `init:` land in the container;
//   - Nix `packages:` on top of images, built for the image's machine: the
//     store volume mounted read-only (nginx), or copied into an image with a
//     /nix/store of its own (the build), on PATH before the command starts;
//     a package added while the box runs; nmap from a container scans an
//     in-browser box;
//   - a terminal (docker exec on a pty) and a TCP connection from inside the
//     box (openTcp, what web browser windows use);
//   - the sidebar names the backend, Settings offers it;
//   - closing the page removes every container and network.
//
// HEAVY=1 adds the services that never answered in the browser's x86
// emulator (project sweep, 2026-12-10): Vulhub's flask/ssti (gunicorn) and
// log4j's Solr (a JVM), and times how soon each answers an in-browser box.
//
// ENGINE=vm runs the boxes in the helper's own VM (helper/vm.mjs) instead of
// this machine's Docker: set WEBRANGE_ENGINE_URL to a directory holding
// engine/build-guest.sh's output (or leave it unset to download the release),
// WEBRANGE_QEMU to a QEMU if the bundled one shouldn't be used, and
// WEBRANGE_HOME to keep the VM's downloads and disk somewhere of your own.
//
// Needs Docker (the helper finds it) and the internet for the images.
// IMAGE_PREFIX=mirror.gcr.io/library/ pulls through Google's mirror (Docker
// Hub rate-limits shared hosts); WEBRANGE_AGENT_IMAGE likewise for the
// agents' python image.
//   node scripts/local.mjs [site-root]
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
// HELPER_BIN: a one-file helper (scripts/helper-bin.mjs) instead of node helper/webrange-helper.mjs.
const helperCmd = process.env.HELPER_BIN ? [process.env.HELPER_BIN] : [process.execPath, fileURLToPath(new URL("../helper/webrange-helper.mjs", import.meta.url))];
const helper = spawn(helperCmd[0], [...helperCmd.slice(1), "--port", String(helperPort)],
	{ stdio: ["ignore", "pipe", "inherit"] });
const helperLog = [];
helper.stdout.on("data", (d) => { helperLog.push(String(d)); if (process.env.VERBOSE) process.stdout.write(`[helper] ${d}`); });
await new Promise((r) => helper.stdout.once("data", r));
process.on("exit", () => { server.kill(); helper.kill(); });

const P = process.env.IMAGE_PREFIX ?? "";
const CONFIG = `v: 1
helper: ws://127.0.0.1:${helperPort}
networks:
  - name: lan
    subnet: 10.40.0.0/24
  - name: back
    subnet: 10.41.0.0/24
boxes:
  - name: attacker
    nics:
      - net: lan
        ip: 10.40.0.10
    init: |
      printf '#!/bin/sh\\necho hello from the browser\\n' > /usr/local/bin/hi
      chmod +x /usr/local/bin/hi
      setsid nc -lk -p 8080 -e /usr/local/bin/hi </dev/null >/dev/null 2>&1 &
  - name: web
    image: ${P}nginx:alpine
    packages: [nmap, hello]
    nics:
      - net: lan
        ip: 10.40.0.20
    files:
      - path: /usr/share/nginx/html/hi.txt
        content: hi from a file
        owner: nginx
    init: head -c 5242880 /dev/urandom > /usr/share/nginx/html/big.bin
  - name: app
    build:
      dockerfile: |
        FROM ${P}busybox
        COPY page.html /www/index.html
        RUN echo built > /www/built.txt && mkdir -p /nix/store
        CMD ["sh", "-c", "hello > /www/hello.txt; exec httpd -f -p 8000 -h /www"]
      context:
        - path: page.html
          content: <h1>built app</h1>
    packages: [hello]
    nics:
      - net: lan
        ip: 10.40.0.30
      - net: back
        ip: 10.41.0.30
  - name: inner
    nics:
      - net: back
        ip: 10.41.0.40
${process.env.HEAVY ? `  - name: ssti
    image: vulhub/flask:1.1.1
    nics:
      - net: lan
        ip: 10.40.0.50
    files:
      - path: /app/app.py
        content: |
          from flask import Flask, request
          from jinja2 import Template
          app = Flask(__name__)
          @app.route("/")
          def index():
              return Template("Hello " + request.args.get("name", "guest")).render()
  - name: solr
    image: vulhub/solr:8.11.0
    nics:
      - net: lan
        ip: 10.40.0.60
` : ""}`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
const VM = process.env.ENGINE === "vm";
await page.addInitScript((vm) => {
	localStorage.setItem("webrange.backend", "local");
	localStorage.setItem("webrange.engine", vm ? "vm" : "docker");
}, VM);

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const run = (box, cmd) => page.evaluate(async ([b, c]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("sh", ["-c", c], { user: "root" });
	return { code: r.exitCode, out: (r.stdout + r.stderr).trim() };
}, [box, cmd]);
// The VM's Docker: its forwarded port (from the helper's log) and token (its config disk), for the docker CLI.
let dockerEnv = process.env;
const vmDocker = () => {
	const port = /127\.0\.0\.1:(\d+)-:2375/.exec(helperLog.join(""))?.[1];
	const home = process.env.WEBRANGE_HOME ?? join(process.env.XDG_DATA_HOME ?? join(process.env.HOME, ".local", "share"), "webrange");
	const token = /token=(\w+)/.exec(readFileSync(join(home, "vm", "config.img"), "latin1"))?.[1];
	const dir = mkdtempSync(join(tmpdir(), "wr-docker-"));
	writeFileSync(join(dir, "config.json"), JSON.stringify({ HttpHeaders: { "X-Webrange-Token": token } }));
	dockerEnv = { ...process.env, DOCKER_HOST: `tcp://127.0.0.1:${port}`, DOCKER_CONFIG: dir };
};
const containers = () => execFileSync("docker", ["ps", "-aq", "--filter", "label=dev.webrange.helper"], { env: dockerEnv }).toString().trim().split("\n").filter(Boolean);
const networks = () => execFileSync("docker", ["network", "ls", "-q", "--filter", "label=dev.webrange.helper"], { env: dockerEnv }).toString().trim().split("\n").filter(Boolean);

const t0 = Date.now();
const frag = await (async () => {
	const bytes = new TextEncoder().encode(CONFIG);
	const z = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
	return "c=" + Buffer.from(z).toString("base64url");
})();
await page.goto(`http://localhost:${port}/#${frag}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 300_000 });
const states = await page.evaluate(() => Object.fromEntries([...window.webrange.boxes].map(([n, b]) => [n, `${b.state}${b.local ? " local" : ""}${b.error ? ` (${b.error})` : ""}`])));
if (VM) vmDocker();
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, Object.values(states).every((s) => s.startsWith("running")), JSON.stringify(states));
check("image and build boxes run on this computer, plain ones in the browser", /local/.test(states.web) && /local/.test(states.app) && !/local/.test(states.attacker) && !/local/.test(states.inner));
check(VM ? "the helper's VM runs them" : "Docker runs them", containers().length >= (process.env.HEAVY ? 9 : 5) && networks().length === 2, `${containers().length} containers, ${networks().length} networks`);

let r = await run("attacker", "wget -qO- -T 10 http://web/hi.txt");
check("browser box -> container: HTTP by name", r.out === "hi from a file", r.out);

let t = Date.now();
const sum = (await run("web", "md5sum /usr/share/nginx/html/big.bin")).out.split(" ")[0];
r = await run("attacker", "wget -qO- -T 30 http://web/big.bin | md5sum");
check("browser box downloads 5 MiB from a container", sum && r.out.split(" ")[0] === sum, `${((Date.now() - t) / 1000).toFixed(1)} s`);

t = Date.now();
await run("web", "rm -f /tmp/up.bin; (nc -l -p 9000 > /tmp/up.bin) >/dev/null 2>&1 &");
await new Promise((res) => setTimeout(res, 500));
r = await run("attacker", "head -c 5242880 /dev/urandom > /tmp/up.bin; md5sum < /tmp/up.bin; nc -w 5 web 9000 < /tmp/up.bin");
const upSum = r.out.split(" ")[0];
await new Promise((res) => setTimeout(res, 1500));
const got = (await run("web", "md5sum < /tmp/up.bin; wc -c < /tmp/up.bin")).out;
check("browser box uploads 5 MiB to a container", got.split(" ")[0] === upSum, `${got.replace(/\s+/g, " ")} in ${((Date.now() - t) / 1000).toFixed(1)} s`);

r = await run("web", "nc -w 5 attacker 8080 </dev/null");
check("container -> browser box", /hello from the browser/.test(r.out), r.out);

r = await run("web", "wget -qO- -T 10 http://app:8000/built.txt");
check("container -> container (a Dockerfile build's RUN output)", r.out === "built", r.out);

r = await run("web", "nmap --version | head -1; hello; readlink /usr/local/bin/nmap; touch /nix/store/x 2>&1; grep ' /nix/store ' /proc/mounts");
check("Nix packages on an image (x86_64 for amd64), store volume mounted read-only", /Nmap version/.test(r.out) && /Hello, world!/.test(r.out) && /Read-only/i.test(r.out) && /\/nix\/store ext4|\/nix\/store \S+ ro/.test(r.out), r.out.replace(/\n/g, " | "));
r = await run("web", "nmap -Pn -n -p 8080,8081 10.40.0.10 | grep -E '^80'");
check("nmap in a container scans an in-browser box", /8080\/tcp\s+open/.test(r.out) && /8081\/tcp\s+closed/.test(r.out), r.out.replace(/\n/g, " | "));
r = await run("app", "cat /www/hello.txt; ls /nix/store | wc -l; grep -c ' /nix/store ' /proc/mounts");
check("an image with its own /nix/store gets the paths copied in, before its command runs", /Hello, world!/.test(r.out) && r.out.split("\n")[2] === "0", r.out.replace(/\n/g, " | "));
const pk = await page.evaluate(() => Object.fromEntries(["web", "app"].map((n) => [n, Object.fromEntries([...window.webrange.boxes.get(n).packages].map(([p, s]) => [p, s.state + (s.error ? ` ${s.error}` : "")]))])));
check("package states", Object.values(pk).every((b) => Object.values(b).every((s) => s === "ready")), JSON.stringify(pk));
t = Date.now();
await page.evaluate(() => window.webrange.boxes.get("web").addPackage("socat"));
r = await run("web", "socat -V | head -2");
check("a package added while the box runs", /socat version/.test(r.out), `${r.out.split("\n")[1] ?? r.out} in ${((Date.now() - t) / 1000).toFixed(1)} s`);

if (process.env.HEAVY) {
	const until = async (box, cmd, re, secs) => {
		const t1 = Date.now();
		let out = "";
		while (Date.now() - t1 < secs * 1000) {
			out = (await run(box, cmd)).out;
			if (re.test(out)) return { ok: true, out, secs: (Date.now() - t0) / 1000 };
			await new Promise((res) => setTimeout(res, 1000));
		}
		return { ok: false, out, secs: (Date.now() - t0) / 1000 };
	};
	let h = await until("attacker", "wget -qO- -T 5 'http://ssti:8000/?name={{7*7}}'", /Hello 49/, 120);
	check("Vulhub flask/ssti (gunicorn) answers an in-browser box, and the SSTI works", h.ok, `${h.out} at ${h.secs.toFixed(0)} s from page load`);
	h = await until("attacker", "wget -qO- -T 5 'http://solr:8983/solr/admin/cores?action=STATUS'", /responseHeader/, 180);
	check("Vulhub log4j Solr (JVM) answers an in-browser box", h.ok, `${h.out.slice(0, 60)} at ${h.secs.toFixed(0)} s from page load`);
}

r = await run("inner", "wget -qO- -T 10 http://10.40.0.20/hi.txt");
if (process.env.HOLD) { console.log("holding", r.out); await new Promise((res) => setTimeout(res, Number(process.env.HOLD) * 1000)); }
check("browser box on another network reaches a container through a container router", r.out === "hi from a file", r.out);

r = await run("web", "ls -ln /usr/share/nginx/html/hi.txt | awk '{print $3}'; id -u nginx; cat /etc/hostname; ip route | head -3");
check("files: owner from the image's passwd; hostname; routes", r.out.split("\n")[0] === r.out.split("\n")[1] && /web/.test(r.out) && /default via 10\.40\.0\.254/.test(r.out), r.out.replace(/\n/g, " | "));

const term = await page.evaluate(async () => {
	const box = window.webrange.boxes.get("web");
	const pty = await box.spawnShell({ cols: 100, rows: 30 });
	let out = "";
	const reader = pty.output.getReader();
	const dec = new TextDecoder();
	pty.write("echo hi-$((40+2)); stty size; exit\n");
	const end = Date.now() + 10000;
	while (Date.now() < end) {
		const { value, done } = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 500))]);
		if (value) out += dec.decode(value);
		if (done) break;
	}
	return out;
});
check("terminal: a shell on a pty in the container", /hi-42/.test(term) && /30 100/.test(term), JSON.stringify(term.slice(-80)));

const http = await page.evaluate(async () => {
	const conn = await window.webrange.boxes.get("web").openTcp("localhost", 80);
	conn.write(new TextEncoder().encode("GET /hi.txt HTTP/1.0\r\n\r\n"));
	let out = "";
	const reader = conn.readable.getReader();
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		out += new TextDecoder().decode(value);
	}
	return out;
});
check("openTcp from inside the box (browser windows)", /^HTTP\/1\.1 200/.test(http) && /hi from a file/.test(http), http.split("\r\n")[0]);
const refused = await page.evaluate(() => window.webrange.boxes.get("web").openTcp("localhost", 81).then(() => "connected", (e) => e.code));
check("openTcp to a closed port is refused", refused === "ECONNREFUSED", refused);

await page.click(".boxtab:has-text('web')");
const side = await page.textContent("#sidebar");
check("sidebar names the backend", VM ? /Your computer \(the helper's VM/.test(side) && /Helper: connected · VM/.test(side) : /Your computer \(Docker/.test(side) && /Helper: connected · Docker/.test(side));
await page.screenshot({ path: `${shots}local-range.png` });

await page.click("#settings");
await page.click("dialog nav [data-section=networks]");
await page.waitForSelector("dialog .hoststatus p");
const st = await page.textContent("dialog .hostsec");
check("Settings offers the backend and the engines and shows the one in use", /Container boxes run/.test(st) && /On your computer/.test(st) && /The helper's VM/.test(st) && /Your Docker/.test(st)
	&& (VM ? /Boxes on your computer: the helper's VM \(.*Docker \d/ : /Boxes on your computer: your Docker \d/).test(st), (await page.textContent("dialog .hoststatus")).trim());
await page.screenshot({ path: `${shots}local-settings.png` });

await page.close();
let left = [];
const tc = Date.now();
for (let i = 0; i < 60; i++) {
	await new Promise((res) => setTimeout(res, 500));
	left = [...containers(), ...networks()];
	if (!left.length) break;
}
check("closing the page removes its containers and networks", !left.length, left.length ? left.join(" ") : `in ${((Date.now() - tc) / 1000).toFixed(1)} s`);

await browser.close();
if (!ok) console.log(helperLog.join(""));
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
