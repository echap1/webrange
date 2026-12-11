// Headless check that an imported jail challenge (redpwnCTF's layout:
// pwn.red/jail published as redpwn/jail, the system copied from an image
// under /srv, the challenge at /srv/app/run) actually answers on its port:
//
//   - the import keeps the jail as written (a build of its Dockerfile, no
//     command of its own), amd64, with its proof of work off
//   - on an amd64 box (a whole x86 PC under QEMU) the jail itself runs:
//     nsjail listens on the jail's port and runs /app/run in /app as uid
//     1000 in its sandbox, JAIL_ENV_ variables reach it
//   - on an arm64 box (the same image through qemu-user, where nsjail can't
//     run) socat runs the challenge the way the jail would (src/jail.js)
//   - the attacker box's `nc` gets the challenge's prompt and answer back,
//     and reads the flag (the challenge prints it), from both
//   - an x86-64 glibc program handed out to the player runs on the arm64
//     attacker box (qemu-user, x86-64 glibc from Nix, /lib64's loader), as
//     the player (uid 1000) too
//
// Needs a registry (IMAGE_PREFIX as in images.mjs; mirror.gcr.io/library/
// in the cloud, and JAIL_IMAGE=mirror.gcr.io/redpwn/jail:v0.0.2 if Docker
// Hub refuses). Behind an HTTPS proxy, run it with NODE_USE_ENV_PROXY=1.
//   node scripts/jail.mjs [site-root]
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const P = process.env.IMAGE_PREFIX ?? "";
const JAIL = process.env.JAIL_IMAGE ?? "redpwn/jail:v0.0.2";
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

/** The start of an x86-64 ELF (e_machine 0x3e): enough for the import to tell the machine. */
const X86_ELF = "\u007fELF\u0002\u0001\u0001" + "\u0000".repeat(9) + "\u0002\u0000>\u0000" + "\u0001".repeat(44);
const files = {
	"pwn/echoer/challenge.yaml": `name: echoer
description: |-
  Say something.

  \`{{ nc }}\`
provide:
  - ./bin/helper
flag:
  file: ./bin/flag.txt
containers:
  main:
    build: .
    ports:
      - 5000
expose:
  main:
    - target: 5000
      tcp: 31337
`,
	"pwn/echoer/Dockerfile": `FROM ${JAIL}

COPY --from=${P}debian:bookworm-slim / /srv
COPY bin/run /srv/app/run
COPY bin/helper /srv/app/helper
COPY bin/flag.txt /srv/app/flag.txt
ENV JAIL_ENV_GREETING=howdy JAIL_POW=1000
`,
	"pwn/echoer/bin/run": `#!/bin/sh
echo "$GREETING from $(pwd) on $(uname -m) as $(id -u)"
read line
echo "you said: $line"
cat flag.txt
`,
	"pwn/echoer/bin/helper": X86_ELF,
	"pwn/echoer/bin/flag.txt": "flag{jail_free}\n",
};

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};

await page.goto(`http://localhost:${port}/`);
const r = await page.evaluate(async (files) => {
	const { importFiles } = await import("/src/import/index.js");
	const enc = new TextEncoder();
	const out = await importFiles(new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)])));
	return { yaml: out.yaml, spec: out.spec };
}, files);
const box = r.spec.boxes.find((b) => b.name === "echoer");
check("imported as the jail itself: its Dockerfile built as written, amd64, no command of its own, proof of work off",
	!!box?.build && /^FROM .*jail/m.test(box.build.dockerfile) && box.platform === "amd64" && box.command == null && box.env?.JAIL_POW === "0", JSON.stringify({ ...box, build: undefined }));
check("the attacker gets qemu-user and x86-64 glibc", ["qemu-user", "glibc-x86_64"].every((p) => r.spec.boxes.find((b) => b.name === "attacker")?.packages?.includes(p)));

// A jail built straight on the jail base (no COPY --from=<image> / /srv of a
// whole system): built as written too.
const baseJail = await page.evaluate(async (JAIL) => {
	const { importFiles } = await import("/src/import/index.js");
	const enc = new TextEncoder();
	const files = {
		"static/challenge.yaml": `name: static\ndescription: "{{ nc }}"\nflag:\n  file: ./bin/flag.txt\ncontainers:\n  main:\n    build: .\n    ports: [5000]\nexpose:\n  main:\n    - target: 5000\n      tcp: 31337\n`,
		"static/Dockerfile": `FROM ${JAIL}\nCOPY bin/* /srv/app/\n`,
		"static/bin/run": "\u007fELF\u0002\u0001\u0001" + "\u0000".repeat(9) + "\u0002\u0000>\u0000" + "\u0001".repeat(44),
		"static/bin/flag.txt": "flag{base_jail}\n",
	};
	const out = await importFiles(new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)])));
	return out.spec.boxes.find((b) => b.name === "static");
}, JAIL);
check("a jail built on its base (no system COPY) is built as written too, amd64, no command",
	!!baseJail?.build && baseJail.platform === "amd64" && baseJail.command == null, JSON.stringify(baseJail?.command));

// The same challenge on an arm64 box as well (the build is shared): there the jail can't run.
const spec = structuredClone(r.spec);
const arm = { ...structuredClone(box), name: "echoarm", arch: "arm64" };
arm.nics = arm.nics.map((n) => ({ ...n, ip: n.ip.replace(/\d+$/, (d) => String(Number(d) + 50)) }));
spec.boxes.push(arm);
const yaml = JSON.stringify(spec);

const t0 = Date.now();
await page.goto("about:blank");
await page.goto(`http://localhost:${port}/#c=${deflateRawSync(Buffer.from(yaml)).toString("base64url")}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 600000, polling: 1000 });
const states = await page.evaluate(() => [...window.webrange.boxes.values()].map((b) => `${b.name}: ${b.state}${b.error ? ` (${b.error})` : ""}`));
console.log(`range up in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${states.join(", ")}`);
check("every box runs", states.every((s) => /: running$/.test(s)), states.join(", "));
check("the jail's box is amd64, the copy arm64", await page.evaluate(() => window.webrange.boxes.get("echoer").arch === "amd64" && window.webrange.boxes.get("echoarm").arch === "arm64"));
await page.screenshot({ path: `${shots}jail.png` });
const sh = (name, cmd, user = "root") => page.evaluate(async ([n, c, u]) => {
	const r = await window.webrange.boxes.get(n).vm.exec("sh", ["-c", c], { user: u });
	return (r.stdout + r.stderr).trim();
}, [name, cmd, user]);

// The box is running once its service has started; give nsjail (an x86 box's, under QEMU) a moment to listen.
// (redpwn/jail v0.0.2 predates JAIL_ENV_: its nsjail passes the challenge no variables, as on the real CTF.
// The no-sandbox run passes them, as later versions of the jail do.)
for (const [b, label, who] of [["echoer", "amd64 box: nsjail", "(howdy )?from \\/app on x86_64 as 1000"], ["echoarm", "arm64 box: socat, no sandbox", "howdy from \\/app on x86_64 as 1000"]]) {
	await sh("attacker", `for i in $(seq 60); do nc -z ${b} 5000 && break; sleep 1; done`);
	const talk = await sh("attacker", `(sleep 6; echo hello there; sleep 6) | timeout 60 nc ${b} 5000`, "user");
	check(`${label}: nc from the attacker gets the challenge's greeting (/app, amd64, uid 1000)`, new RegExp(`^${who}$`, "m").test(talk), talk);
	check(`${label}: the challenge reads what's sent and answers`, /^you said: hello there$/m.test(talk) && /^flag\{jail_free\}$/m.test(talk), talk);
}
const log = await sh("echoer", "cat /var/log/webrange-image.log");
check("the amd64 box runs the jail itself (nsjail's log: listening, a sandboxed connection)", /Listening on/.test(log) && /Executing '\/app\/run'/.test(log), log.slice(-600));

// A real x86-64 glibc program (the jailed system's own echo) handed to the player.
const b64 = await sh("echoer", "base64 /webrange/c/srv/bin/echo | tr -d '\\n'");
await sh("attacker", `echo ${b64} | base64 -d > /home/user/echo86 && chmod 755 /home/user/echo86 && chown user /home/user/echo86`);
check("the handed-out program is x86-64", /x86-64|80 86|3e 00/.test(await sh("attacker", "od -An -tx1 -j18 -N2 /home/user/echo86")));
check("it runs on the arm64 attacker box, as the player", (await sh("attacker", "cd ~ && ./echo86 runs under qemu", "user")) === "runs under qemu");

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
