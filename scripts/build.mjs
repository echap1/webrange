// Headless check of Dockerfile builds (a box's `build:`, src/build/): a
// range whose box builds a two-stage image, booted from a link, then
// checked inside the running box:
//
//   - ARG (a build arg and a default), ENV, RUN, USER, WORKDIR, CMD
//   - COPY from the context (a file, a directory, a glob, --chown and
//     --chmod), COPY --from an earlier stage, COPY <<heredoc, ADD of a
//     tar.gz from the context (unpacked)
//   - a deleted file (Docker's whiteout) stays deleted
//   - RUN reaches the internet through the site's egress (serve.mjs
//     /_egress): it downloads from a web server this script runs, by address
//     and by name (the builder's DNS answers with a placeholder address and
//     the egress connects by name)
//   - an amd64 stage (FROM --platform=linux/amd64) runs RUN through qemu-user
//   - the built image runs: its CMD as its USER, terminals inside it
// Then the cache: a reload boots the box with no builder at all; a changed
// late step reruns from there only (the steps before are CACHED); and the
// built layers stay in OPFS like pulled ones.
//
// Needs a registry (IMAGE_PREFIX as in images.mjs; mirror.gcr.io/library/
// in the cloud). Behind an HTTPS proxy, run it with NODE_USE_ENV_PROXY=1.
//   node scripts/build.mjs [site-root]
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const P = process.env.IMAGE_PREFIX ?? "";
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

// A web server for RUN steps to download from, on this machine's own address.
const hostIp = Object.values(networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal)?.address;
if (!hostIp) throw new Error("no IPv4 address to serve the download from");
const web = createServer((req, res) => res.end(`downloaded ${req.url} via ${req.headers.host}\n`));
await new Promise((r) => web.listen(0, "0.0.0.0", r));
const webPort = web.address().port;
const webName = "downloads.webrange.test";

const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)], {
	env: {
		...process.env, PORT: String(port),
		// The test's web server is on a private address, and its name only resolves here.
		WEBRANGE_EGRESS_ALLOW_PRIVATE: "1",
		WEBRANGE_EGRESS_HOSTS: `${webName}=${hostIp}`,
		NO_PROXY: `${process.env.NO_PROXY ?? ""},${hostIp},${webName}`,
		no_proxy: `${process.env.no_proxy ?? ""},${hostIp},${webName}`,
	},
	stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

// A tar.gz for ADD to unpack: one file, a/b.txt.
function tarOf(name, data) {
	const h = Buffer.alloc(512);
	h.write(name, 0);
	h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
	h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
	h.write("00000000000\0", 136);
	h.write("0", 156);
	h.write("ustar\0", 257); h.write("00", 263);
	h.fill(" ", 148, 156);
	let sum = 0;
	for (const b of h) sum += b;
	h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
	const body = Buffer.alloc(Math.ceil(data.length / 512) * 512);
	data.copy(body);
	return Buffer.concat([h, body, Buffer.alloc(1024)]);
}
const tgz = gzipSync(tarOf("a/b.txt", Buffer.from("from the archive\n")));

const dockerfile = (last) => `ARG BASE=${P}alpine:3.20
FROM \${BASE} AS base
ARG GREETING=hello
ARG WHO
ENV APP_HOME=/srv/app
RUN echo "$GREETING, $WHO" > /greeting && adduser -D -u 1234 app
RUN rm /etc/alpine-release && mkdir -p /data && echo kept > /data/kept
COPY app.sh /usr/local/bin/
COPY conf/ /etc/app/
COPY --chown=app:app --chmod=600 *.secret $APP_HOME/
ADD bundle.tar.gz /opt/bundle/
COPY <<EOF /etc/heredoc.txt
written by a heredoc
EOF
WORKDIR $APP_HOME
RUN wget -q -O by-address.txt http://${hostIp}:${webPort}/one && wget -q -O by-name.txt http://${webName}:${webPort}/two

# An amd64 stage: its RUN steps go through qemu-user in the builder.
FROM --platform=linux/amd64 ${P}alpine:3.20 AS x86
RUN uname -m > /machine

FROM base
COPY --from=base /greeting /copied-greeting
COPY --from=x86 /machine /x86-machine
RUN ${last}
USER app
CMD ["/usr/local/bin/app.sh"]
`;

const ctx = `      context:
        - path: app.sh
          mode: "755"
          content: |
            #!/bin/sh
            id -un > /tmp/cmd-ran-as
            exec sleep 100000
        - path: conf/a.conf
          content: |
            a = 1
        - path: conf/sub/b.conf
          content: |
            b = 2
        - path: token.secret
          content: |
            s3cret
        - path: bundle.tar.gz
          base64: ${tgz.toString("base64")}`;

const config = (last) => `v: 1
networks:
  - name: lan
    subnet: 10.50.0.0/24
boxes:
  - name: built
    build:
      dockerfile: |
${dockerfile(last).trimEnd().split("\n").map((l) => `        ${l}`).join("\n")}
${ctx}
      args:
        WHO: world
    nics:
      - net: lan
        ip: 10.50.0.10
`;
const link = (yaml) => `http://localhost:${port}/#c=${deflateRawSync(Buffer.from(yaml)).toString("base64url")}`;

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
page.on("console", (m) => { if (/\[build|egress|builder/i.test(m.text())) console.log(`[console] ${m.text().slice(0, 300)}`); });

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const run = (cmd) => page.evaluate(async (c) => {
	const b = window.webrange.boxes.get("built");
	const r = await b.enterSh(c);
	return (r.stdout + r.stderr).trim();
}, cmd);
const boot = async (yaml, label) => {
	const t0 = Date.now();
	await page.goto("about:blank");
	await page.goto(link(yaml));
	const tick = setInterval(() => page.evaluate(() => {
		const b = window.webrange?.boxes?.get("built");
		return b ? `${b.state} ${JSON.stringify(b.build ?? null)}` : "-";
	}).then((s) => console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)} s] ${s.slice(0, 240)}`), () => {}), 15000);
	await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 900000, polling: 1000 }).finally(() => clearInterval(tick));
	const st = await page.evaluate(() => {
		const b = window.webrange.boxes.get("built");
		return { state: b.state, error: b.error, log: b.buildLog ?? [] };
	});
	console.log(`${label}: ${st.state} in ${((Date.now() - t0) / 1000).toFixed(0)} s${st.error ? `: ${st.error}` : ""}`);
	return st;
};

// 1. The first build.
let st = await boot(config("echo first > /last"), "first build");
check("the box built and runs", st.state === "running", st.error ?? "");
console.log(st.log.join("\n"));
if (st.state !== "running") process.exit(1);
await page.screenshot({ path: `${shots}build-first.png` });
check("build arg and ARG default", (await run("cat /greeting")) === "hello, world");
check("a file RUN deleted stays deleted (whiteout)", (await run("[ -e /etc/alpine-release ] && echo there || echo gone")) === "gone");
check("RUN's other files kept", (await run("cat /data/kept")) === "kept");
check("COPY a file into a directory, mode kept", (await run("ls -l /usr/local/bin/app.sh | cut -c1-10")) === "-rwxr-xr-x");
check("COPY a directory's contents", (await run("cat /etc/app/a.conf /etc/app/sub/b.conf")) === "a = 1\nb = 2");
check("COPY a glob with --chown and --chmod, ENV in the destination", (await run("stat -c '%U:%G %a' /srv/app/token.secret")) === "app:app 600");
check("ADD unpacks a tar.gz", (await run("cat /opt/bundle/a/b.txt")) === "from the archive");
check("COPY <<heredoc", (await run("cat /etc/heredoc.txt")) === "written by a heredoc");
check("RUN downloads by address through the egress", /^downloaded \/one via /.test(await run("cat /srv/app/by-address.txt")), await run("cat /srv/app/by-address.txt"));
check("RUN downloads by name (builder DNS, egress resolves)", /^downloaded \/two via downloads\.webrange\.test/.test(await run("cat /srv/app/by-name.txt")), await run("cat /srv/app/by-name.txt"));
check("COPY --from an earlier stage", (await run("cat /copied-greeting")) === "hello, world");
check("an amd64 stage's RUN ran (qemu-user in the builder)", (await run("cat /x86-machine")) === "x86_64", await run("cat /x86-machine"));
check("last stage's RUN", (await run("cat /last")) === "first");
await page.waitForTimeout(1500);
check("CMD ran as USER app", (await run("cat /tmp/cmd-ran-as")) === "app");
check("WORKDIR is the image's working directory", (await page.evaluate(() => window.webrange.boxes.get("built").image.config.WorkingDir)) === "/srv/app");
check("build log in the box", /CACHED|RUN|COPY/.test(await run("cat /var/log/webrange-build.log")));
const layers1 = await page.evaluate(() => window.webrange.boxes.get("built").image.layers);

// 2. The same range again: nothing to build.
st = await boot(config("echo first > /last"), "reload");
check("a reload builds nothing", st.state === "running" && st.log.length === 1 && /built before/.test(st.log[0]), st.log.join(" | "));
check("same layers", JSON.stringify(await page.evaluate(() => window.webrange.boxes.get("built").image.layers)) === JSON.stringify(layers1));

// 3. A changed last step: everything before it from the cache.
st = await boot(config("echo second > /last"), "changed last step");
const cached = st.log.filter((l) => l.startsWith("CACHED"));
const ran = st.log.filter((l) => /^(RUN|COPY|ADD|WORKDIR)\b/.test(l));
check("earlier steps CACHED", cached.length >= 9, `${cached.length} cached`);
check("only the changed step ran", ran.length === 1 && /echo second/.test(ran[0]), ran.join(" | "));
check("the new step's result", (await run("cat /last")) === "second");
check("the earlier layers are the same", JSON.stringify((await page.evaluate(() => window.webrange.boxes.get("built").image.layers)).slice(0, -1)) === JSON.stringify(layers1.slice(0, -1)));

// 4. Settings shows the build.
await page.click("#settings");
await page.click("dialog nav [data-section=boxes]");
await page.click("dialog .list button:has-text('built')");
check("Settings shows the Dockerfile", /FROM \$\{BASE\} AS base/.test(await page.locator("dialog .buildopts textarea").first().inputValue()));
check("Settings shows the build context", (await page.locator("dialog .ctxfiles .filerow").count()) === 5);
await page.screenshot({ path: `${shots}build-settings.png` });

await browser.close();
web.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
