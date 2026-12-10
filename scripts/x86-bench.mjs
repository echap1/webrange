// Times an x86-64 image run two ways, each in a fresh browser:
//   qemu-user  an arm64 (unkernel) box with `platform: amd64`: the box's
//              kernel is arm64 and every x86 program runs under qemu-user
//   amd64      an `arch: amd64` box: QEMU emulates a whole x86 PC
// and prints, for each: range up, the image's service answering HTTP from
// another box, request latency, and some work run inside the image.
//
//   IMAGE=vulhub/wordpress:6.9.4 PORT_PATH=:80/ WAYS=qemu-user,amd64 \
//   NODE_USE_ENV_PROXY=1 node scripts/x86-bench.mjs [site-root]
//
// IMAGE needs an amd64 build with a web service; MEM sets memoryMiB.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encodeRange } from "../src/range.js";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const IMAGE = process.env.IMAGE ?? "vulhub/wordpress:6.9.4";
const WAYS = (process.env.WAYS ?? "qemu-user,amd64").split(",");
const URL_PATH = process.env.PORT_PATH ?? ":80/";
const MEM = Number(process.env.MEM ?? 0) || undefined;
const REQUESTS = Number(process.env.REQUESTS ?? 10);

// Run inside the image (its own sh), timed one by one.
const WORK = {
	"sh loop, 20k iterations": "i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done",
	"start 100 processes": "for i in $(seq 100); do /bin/true; done",
	"gzip 16 MiB": "head -c 16777216 /dev/zero | gzip -c | wc -c",
	"list /usr (find)": "find /usr | wc -l",
	"php: sum 1..1e6": "command -v php >/dev/null && php -r 'echo array_sum(range(1, 1000000)), \"\\n\";' || echo no-php",
	"python3: sum 1..1e6": "command -v python3 >/dev/null && python3 -c 'print(sum(range(10**6)))' || echo no-python",
};

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const results = {};
for (const way of WAYS) {
	const port = 18000 + Math.floor(Math.random() * 1000);
	const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
		{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
	await new Promise((r) => server.stdout.once("data", r));
	const box = { name: "svc", image: IMAGE, nics: [{ net: "lan", ip: "10.40.0.10" }] };
	if (way === "amd64") box.arch = "amd64";
	else box.platform = "amd64";
	if (MEM) box.memoryMiB = MEM;
	const spec = {
		v: 1,
		networks: [{ name: "lan", subnet: "10.40.0.0/24" }],
		boxes: [box, { name: "client", packages: ["curl"], nics: [{ net: "lan", ip: "10.40.0.20" }] }],
	};
	const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	if (process.env.DEBUG) await page.addInitScript(() => { globalThis.WEBRANGE_DEBUG = 1; });
	page.on("console", (m) => (m.type() === "error" || process.env.DEBUG) && console.log(`[page ${way}]`, m.text().slice(0, 500)));
	page.on("pageerror", (e) => console.log("[pageerror]", e.message));
	const r = (results[way] = {});
	const state = () => page.evaluate(() => [...window.webrange.boxes.values()].map((b) => `${b.name}:${b.state}${b.error ? ` (${b.error})` : ""}`).join(" ")).catch(() => "?");
	const t0 = Date.now();
	await page.goto(`http://localhost:${port}/#${await encodeRange(spec)}`);
	const tick = setInterval(async () => console.log(`  ${way} ${secs(Date.now() - t0)}: ${await state()}`), 30000);
	await page.waitForFunction(() => window.webrange?.ready, null, { timeout: Number(process.env.TIMEOUT ?? 900_000) }).catch((e) => (r.error = e.message));
	r["range up"] = secs(Date.now() - t0);
	r.state = await state();
	console.log(`${way}: range up in ${r["range up"]} (${r.state})`);
	const svcOk = /svc:running/.test(r.state);
	if (svcOk) {
		const client = (cmd) => page.evaluate(async (c) => {
			const x = await window.webrange.boxes.get("client").vm.exec("sh", ["-c", c], { user: "root" });
			return (x.stdout + x.stderr).trim();
		}, cmd);
		// The service: first answer, then latency.
		const url = `http://10.40.0.10${URL_PATH}`;
		const tUp = Date.now();
		let code = "000";
		while (Date.now() - tUp < 600_000) {
			code = (await client(`curl -s -o /dev/null -m 30 -w '%{http_code}' ${url}`)).slice(-3);
			if (code !== "000") break;
			await new Promise((res) => setTimeout(res, 2000));
		}
		r["service answers HTTP (after range up)"] = `${secs(Date.now() - tUp)} (HTTP ${code})`;
		r["service answers HTTP (from page load)"] = secs(Date.now() - t0);
		console.log(`${way}: service answered HTTP ${code} ${r["service answers HTTP (after range up)"]} after range up`);
		const times = (await client(`for i in $(seq ${REQUESTS}); do curl -s -o /dev/null -m 60 -w '%{time_total} %{http_code}\\n' ${url}; done`))
			.split("\n").map((l) => l.split(" ")).filter((x) => x.length === 2);
		const ts = times.map(([t]) => Number(t)).sort((a, b) => a - b);
		if (ts.length) r[`${REQUESTS} requests to ${URL_PATH}`] = `median ${ts[ts.length >> 1].toFixed(2)} s, max ${ts.at(-1).toFixed(2)} s (HTTP ${[...new Set(times.map((x) => x[1]))].join(",")})`;
		const st = await client(`for i in $(seq ${REQUESTS}); do curl -s -o /dev/null -m 60 -w '%{time_total}\\n' http://10.40.0.10/readme.html; done | sort -n | awk '{a[NR]=$1} END {print a[int((NR+1)/2)]}'`);
		r[`${REQUESTS} requests to a static file`] = `median ${Number(st).toFixed(2)} s`;
		for (const [name, cmd] of Object.entries(WORK)) {
			const t = Date.now();
			const out = await page.evaluate(async (c) => {
				const x = await window.webrange.boxes.get("svc").enterSh(c);
				return { code: x.exitCode, out: (x.stdout + x.stderr).trim().slice(-200) };
			}, cmd);
			r[name] = /no-(php|python)/.test(out.out) ? "n/a" : `${secs(Date.now() - t)}${out.code ? ` (exit ${out.code}: ${out.out})` : ""}`;
			console.log(`${way}: ${name}: ${r[name]}`);
		}
	}
	clearInterval(tick);
	await browser.close();
	server.kill();
}
console.log(JSON.stringify(results, null, 2));
