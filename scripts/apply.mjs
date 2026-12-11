// Headless check of Settings > Apply on a running range (main.js apply):
// only the boxes whose config changed restart, in the browser and on your
// computer (the helper's Docker), and restarting the whole range doesn't
// trip over its own Docker networks.
//
//   - the whole range restarted twice in a row (Settings > Networks >
//     "Restart the range now"): every box comes back, no "Pool overlaps";
//   - one box's env changes: only it restarts (the other containers and
//     in-browser boxes keep their ids and machines); names still resolve;
//   - a box added (a container and an in-browser box): the rest keep
//     running, everyone resolves the new names (hosts files updated in
//     place), the new boxes reach the old ones;
//   - a box removed: its container goes, the rest stay;
//   - a network's subnet changes: only the boxes on it restart;
//   - a network an earlier helper/page left behind with an overlapping
//     subnet is removed; one webrange didn't make gives a clear error;
//   - Settings says which boxes Apply restarts;
//   - closing the page removes every container and network.
//
// Needs Docker and the internet for images (IMAGE_PREFIX=mirror.gcr.io/library/
// and WEBRANGE_AGENT_IMAGE as for scripts/local.mjs). ENGINE=vm: the helper's VM.
//   node scripts/apply.mjs [site-root]
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const rnd = (base) => base + Math.floor(Math.random() * 1000);
const port = rnd(18000), helperPort = rnd(17000);
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
const helper = spawn(process.execPath, [fileURLToPath(new URL("../helper/webrange-helper.mjs", import.meta.url)), "--port", String(helperPort)],
	{ stdio: ["ignore", "pipe", "inherit"] });
const helperLog = [];
helper.stdout.on("data", (d) => { helperLog.push(String(d)); if (process.env.VERBOSE) process.stdout.write(`[helper] ${d}`); });
await new Promise((r) => helper.stdout.once("data", r));
const docker = (...a) => execFileSync("docker", a, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const dockerOk = (...a) => { try { return docker(...a); } catch { return null; } };
process.on("exit", () => {
	server.kill();
	helper.kill();
	dockerOk("rm", "-f", "wr-test-leftover");
	dockerOk("network", "rm", "wr-test-foreign", "webrange-dead00-lan2");
});

const P = process.env.IMAGE_PREFIX ?? "";
const CONFIG = `v: 1
helper: ws://127.0.0.1:${helperPort}
networks:
  - name: lan
    subnet: 10.10.0.0/24
  - name: back
    subnet: 10.11.0.0/24
boxes:
  - name: attacker
    nics:
      - net: lan
        ip: 10.10.0.10
  - name: web
    image: ${P}nginx:alpine
    nics:
      - net: lan
        ip: 10.10.0.20
    files:
      - path: /usr/share/nginx/html/hi.txt
        content: hi from web
  - name: db
    image: ${P}busybox
    command: ["sh", "-c", "echo db-$MODE > /tmp/i; exec httpd -f -p 8000 -h /tmp"]
    env:
      MODE: one
    nics:
      - net: lan
        ip: 10.10.0.30
  - name: inner
    nics:
      - net: back
        ip: 10.11.0.40
`;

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
const states = () => page.evaluate(() => Object.fromEntries([...window.webrange.boxes].map(([n, b]) => [n, `${b.state}${b.local ? " local" : ""}${b.error ? ` (${b.error})` : ""}`])));
/** Each box's running instance: its container id (on this computer) or a tag on its in-browser machine. */
const ids = () => page.evaluate(() => Object.fromEntries([...window.webrange.boxes].map(([n, b]) => {
	if (b.vm && !b.vm.testTag) b.vm.testTag = Math.random().toString(36).slice(2, 8);
	return [n, b.local ? b.vm?.container?.slice(0, 12) : b.vm?.testTag];
})));
const settle = () => page.waitForFunction(() => [...window.webrange.boxes.values()].every((b) => ["running", "failed", "stopped"].includes(b.state)), null, { timeout: 300_000 });
/** Apply a change to the running range like Settings' Apply: fn(draft) edits a copy of the spec. */
const apply = async (fn) => {
	const t = Date.now();
	await page.evaluate(async (src) => {
		const draft = structuredClone(window.webrange.spec);
		new Function("draft", src)(draft);
		window.lastPlan = window.webrange.planApply(draft);
		await window.webrange.apply(draft);
	}, fn);
	await settle();
	return ((Date.now() - t) / 1000).toFixed(1);
};
const same = (a, b, names) => names.every((n) => a[n] && a[n] === b[n]);
const webNets = () => docker("network", "ls", "-q", "--filter", "label=dev.webrange.helper").split("\n").filter(Boolean);

const frag = await (async () => {
	const bytes = new TextEncoder().encode(CONFIG);
	const z = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
	return "c=" + Buffer.from(z).toString("base64url");
})();
const t0 = Date.now();
await page.goto(`http://localhost:${port}/#${frag}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 300_000 });
let st = await states();
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, Object.values(st).every((s) => s.startsWith("running")) && /local/.test(st.web) && /local/.test(st.db), JSON.stringify(st));

// The reported bug: the whole range restarted made its networks again before the old ones were gone.
for (let i = 1; i <= 2; i++) {
	const t = Date.now();
	await page.evaluate(() => window.webrange.reboot());
	await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 300_000 });
	st = await states();
	check(`whole range restart ${i}: every box back in ${((Date.now() - t) / 1000).toFixed(1)} s`, Object.values(st).every((s) => s.startsWith("running")), JSON.stringify(st));
}
check("one set of Docker networks after the restarts, each old one removed in its turn", webNets().length === 1 && !/active endpoints|left behind/.test(helperLog.join("")), `${webNets().length} networks`);

let a = await ids();
let s = await apply(`draft.boxes.find((b) => b.name === "db").env.MODE = "two";`);
let b = await ids();
let plan = await page.evaluate(() => ({ restart: [...window.lastPlan.restart], added: window.lastPlan.added, removed: window.lastPlan.removed, full: window.lastPlan.full }));
check(`env change restarts only db (${s} s)`, plan.restart.join() === "db" && !plan.full && a.db !== b.db && same(a, b, ["attacker", "web", "inner"]), `${JSON.stringify(plan)} ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
let r = await run("attacker", "wget -qO- -T 10 http://db:8000/i");
check("the restarted box runs its new config, reachable by name", r.out === "db-two", r.out);
r = await run("web", "wget -qO- -T 10 http://db:8000/i");
check("container -> restarted container", r.out === "db-two", r.out);

a = b;
s = await apply(`draft.boxes.push({ name: "extra", image: ${JSON.stringify(`${P}busybox`)}, command: ["sh", "-c", "echo extra > /tmp/i; exec httpd -f -p 8000 -h /tmp"], nics: [{ net: "lan", ip: "10.10.0.40" }] },
	{ name: "probe", nics: [{ net: "lan", ip: "10.10.0.50" }] });`);
b = await ids();
st = await states();
check(`two boxes added (${s} s), the others keep running`, same(a, b, ["attacker", "web", "db", "inner"]) && /running local/.test(st.extra) && /^running$/.test(st.probe), `${JSON.stringify(st)}`);
r = await run("attacker", "wget -qO- -T 10 http://extra:8000/i; grep -c probe /etc/hosts");
check("a running in-browser box reaches the new container by name (hosts file updated)", r.out === "extra\n1", r.out);
r = await run("web", "grep -E 'extra|probe' /etc/hosts | wc -l; wget -qO- -T 10 http://extra:8000/i");
check("a running container knows the new names", r.out === "2\nextra", r.out);
r = await run("probe", "wget -qO- -T 10 http://web/hi.txt; echo; wget -qO- -T 10 http://db:8000/i");
check("the new in-browser box reaches the old containers", r.out === "hi from web\ndb-two", r.out);

a = b;
const extraId = a.extra;
s = await apply(`draft.boxes = draft.boxes.filter((b) => b.name !== "extra");`);
b = await ids();
await new Promise((res) => setTimeout(res, 1000));
const gone = !dockerOk("inspect", extraId);
check(`a box removed (${s} s): its container goes, the rest stay`, gone && !("extra" in b) && same(a, b, ["attacker", "web", "db", "inner", "probe"]), JSON.stringify(b));
r = await run("attacker", "grep -c extra /etc/hosts");
check("its name leaves the hosts files", r.out === "0", r.out);

a = b;
s = await apply(`draft.networks.find((n) => n.name === "back").subnet = "10.12.0.0/24"; draft.boxes.find((b) => b.name === "inner").nics[0].ip = "10.12.0.40";`);
b = await ids();
r = await run("inner", "ip -4 addr show eth0 | grep -o '10\\.12\\.0\\.40'");
check(`a subnet change restarts only the boxes on it (${s} s)`, a.inner !== b.inner && r.out === "10.12.0.40" && same(a, b, ["attacker", "web", "db", "probe"]), r.out);

// What an earlier helper or page left behind: a webrange network (with a container) on the subnet a new network wants.
docker("network", "create", "--subnet", "10.50.0.0/24", "--label", "dev.webrange.helper=1", "--label", "dev.webrange.session=dead00", "webrange-dead00-lan2");
docker("run", "-d", "--name", "wr-test-leftover", "--network", "webrange-dead00-lan2", "--label", "dev.webrange.helper=1", "--label", "dev.webrange.session=dead00", `${P}busybox`, "sleep", "3600");
a = b;
s = await apply(`draft.networks.push({ name: "lan2", subnet: "10.50.0.0/24" }); draft.boxes.push({ name: "side", image: ${JSON.stringify(`${P}busybox`)}, command: ["sleep", "3600"], nics: [{ net: "lan2", ip: "10.50.0.10" }] });`);
st = await states();
b = await ids();
check(`a network left behind with an overlapping subnet is cleared (${s} s)`, /running local/.test(st.side) && !dockerOk("inspect", "wr-test-leftover") && same(a, b, ["attacker", "web", "db", "inner", "probe"]), JSON.stringify(st.side));

docker("network", "create", "--subnet", "10.60.0.0/24", "wr-test-foreign");
s = await apply(`draft.networks.push({ name: "lan3", subnet: "10.60.0.0/24" }); draft.boxes.push({ name: "side3", image: ${JSON.stringify(`${P}busybox`)}, command: ["sleep", "3600"], nics: [{ net: "lan3", ip: "10.60.0.10" }] });`);
st = await states();
check("a network webrange didn't make: a clear error, and it stays", /failed/.test(st.side3) && /wr-test-foreign.*wasn't made by webrange/.test(st.side3) && dockerOk("network", "inspect", "wr-test-foreign"), st.side3);

// Settings says what Apply will do.
await page.click("#settings");
const note = await page.evaluate(() => {
	const app = window.webrange;
	const d = structuredClone(app.spec);
	d.boxes.find((b) => b.name === "web").env = { X: "1" };
	d.boxes.find((b) => b.name === "attacker").packages = ["curl"];
	const p = app.planApply(d);
	return JSON.stringify({ restart: [...p.restart], full: p.full });
});
check("planApply: a package change restarts nothing, an env change restarts its box", note === JSON.stringify({ restart: ["web"], full: null }), note);
await page.click("dialog nav [data-section=boxes]").catch(() => {});
await page.evaluate(() => {
	const s = window.webrange.settings;
	s.draft.boxes.find((b) => b.name === "web").env = { X: "1" };
	s.syncYaml?.();
	s.render();
});
const foot = await page.textContent("dialog .settings-foot, dialog footer").catch(() => "");
check("Settings names the box Apply restarts", /restarts web; the other boxes keep running/.test(foot) && /Apply and restart changed boxes/.test(foot), foot.trim());
await page.screenshot({ path: `${shots}apply-settings.png` });
a = await ids();
await page.click("dialog footer button.primary");
await page.waitForTimeout(500);
await settle();
b = await ids();
st = await states();
check("Settings' Apply restarts only that box", /^running/.test(st.web) && a.web !== b.web && same(a, b, ["attacker", "db", "inner", "probe", "side"]), `${st.web} ${JSON.stringify(b)}`);

await page.close();
let left = [];
for (let i = 0; i < 60; i++) {
	await new Promise((res) => setTimeout(res, 500));
	left = [...docker("ps", "-aq", "--filter", "label=dev.webrange.helper").split("\n").filter(Boolean), ...webNets()];
	if (!left.length) break;
}
check("closing the page removes its containers and networks", !left.length, left.join(" "));

await browser.close();
if (!ok) console.log(helperLog.join(""));
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
