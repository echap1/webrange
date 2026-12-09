// Headless check of Ansible provisioning (`ansible:`): a range whose
// playbook targets some boxes by group, network and name, booted, then
// checked inside each box: a role, templates with facts and extra vars,
// group_vars, files with modes, a handler, import_playbook, a user, the
// startup script running after the play, a box no play targets left
// alone (no Ansible fetched), a failing play shown on its box, and, with
// an image, a play run inside a container image.
//
// Needs cache.nixos.org (Ansible is ~140 MB to download, unpacked once per
// browser profile; PROFILE=<dir> keeps it between runs on a fixed PORT).
// IMAGE_PREFIX as in images.mjs (mirror.gcr.io/library/ in the cloud);
// NO_IMAGE=1 skips the image box. About 10 minutes: Ansible is slow under
// emulation (~20 s to start, ~30 s a task). Behind an HTTPS proxy, run it
// with NODE_USE_ENV_PROXY=1.
//   node scripts/ansible.mjs [site-root]
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = Number(process.env.PORT) || 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const P = process.env.IMAGE_PREFIX ?? "";
const IMAGE = !process.env.NO_IMAGE;
const ind = (n, t) => t.replace(/^(?=.)/gm, " ".repeat(n));

const files = {
	"site.yml": `- hosts: web
  vars_files: [vars/common.yml]
  roles: [motd]
  tasks:
    - name: Its directory
      ansible.builtin.file:
        path: /srv/www
        state: directory
    - name: Page from a template, with facts
      ansible.builtin.template:
        src: templates/index.html.j2
        dest: /srv/www/index.html
    - name: A script with its mode
      ansible.builtin.copy:
        src: files/run.sh
        dest: /usr/local/bin/run.sh
        mode: "0755"
      notify: touched
  handlers:
    - name: touched
      ansible.builtin.command: touch /tmp/handler-ran
- import_playbook: plays/db.yml
- hosts: broken
  gather_facts: false
  tasks:
    - ansible.builtin.fail:
        msg: failing on purpose
${IMAGE ? `- hosts: img
  gather_facts: false
  tasks:
    - ansible.builtin.copy:
        dest: /etc/provisioned
        content: "inside the image on {{ inventory_hostname }}\\n"
` : ""}`,
	"plays/db.yml": `- hosts: dbs
  gather_facts: false
  become: true
  tasks:
    - ansible.builtin.user:
        name: dbadmin
        shell: /bin/sh
    - ansible.builtin.lineinfile:
        path: /etc/db.conf
        line: "port={{ db_port }}"
        create: true
`,
	"group_vars/dbs.yml": "db_port: 5432\n",
	"vars/common.yml": "site_name: WebRange lab\n",
	"roles/motd/tasks/main.yml": `- ansible.builtin.copy:
    dest: /etc/motd
    content: "{{ greeting }} on {{ inventory_hostname }} ({{ ansible_host }}) in {{ group_names | sort | join(',') }}\\n"
`,
	"templates/index.html.j2": "<h1>{{ site_name }}</h1><p>{{ ansible_facts.hostname }} {{ ansible_facts.distribution }}</p>\n",
	"files/run.sh": "#!/bin/sh\necho run\n",
};

const CONFIG = `v: 1
networks:
  - name: lan
    subnet: 10.50.0.0/24
  - name: dmz-net
    subnet: 10.50.1.0/24
boxes:
  - name: attacker
    nics:
      - net: lan
        ip: 10.50.0.5
  - name: web1
    nics:
      - net: lan
        ip: 10.50.0.10
    init: cat /etc/motd > /tmp/init-saw
  - name: web2
    nics:
      - net: dmz-net
        ip: 10.50.1.10
  - name: db
    nics:
      - net: lan
        ip: 10.50.0.20
  - name: bad
    nics:
      - net: lan
        ip: 10.50.0.30
${IMAGE ? `  - name: img
    image: ${P}alpine:3
    command: sleep 1d
    nics:
      - net: lan
        ip: 10.50.0.40
` : ""}ansible:
  files:
${Object.entries(files).map(([path, content]) => `    - path: ${path}\n      content: |\n${ind(8, content)}`).join("\n")}
  groups:
    web: [web1, web2]
    dbs: [db]
    broken: [bad]
  vars:
    greeting: hello from extra vars
`;

const browser = process.env.PROFILE
	? await chromium.launchPersistentContext(process.env.PROFILE, { executablePath: process.env.CHROME ?? undefined, headless: true, viewport: { width: 1440, height: 900 } })
	: await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (m) => (m.type() === "error" || /ansible-playbook exited/.test(m.text())) && !/401|failing on purpose/.test(m.text()) && console.log("[page]", m.text().slice(0, 400)));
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
const state = () => page.evaluate(() => Object.fromEntries([...window.webrange.boxes.values()].map((b) => [b.name, { state: b.state, provision: b.provision, ansible: b.packages.get("ansible")?.state ?? null }])));

const t0 = Date.now();
await page.goto(`http://localhost:${port}/#c=${deflateRawSync(Buffer.from(CONFIG)).toString("base64url")}`);
const tick = setInterval(async () => console.log(`  ${Math.round((Date.now() - t0) / 1000)} s`, JSON.stringify(Object.entries(await state().catch(() => ({}))).map(([n, s]) => `${n}:${s.state}/${s.provision?.state ?? "-"}`))), 60_000);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 1_800_000 });
clearInterval(tick);
check(`range up and provisioned in ${((Date.now() - t0) / 1000).toFixed(0)} s`, true);
const st = await state();
console.log(JSON.stringify(st));
for (const b of ["web1", "web2", "db", ...(IMAGE ? ["img"] : [])]) check(`${b}: provisioned`, st[b]?.provision?.state === "ok" && /ok=\d+/.test(st[b].provision.recap ?? "") && st[b].state === "running", JSON.stringify(st[b]));
check("attacker: no play targets it, so no Ansible", st.attacker.provision === null && st.attacker.ansible === null && (await run("attacker", "ls /etc/webrange/ansible 2>&1")).code !== 0);
check("bad: the failing play shows on the box, which still runs", st.bad.provision?.state === "failed" && /failing on purpose/.test(st.bad.provision.error ?? "") && st.bad.state === "running", JSON.stringify(st.bad));

const motd = (await run("web1", "cat /etc/motd")).out;
check("web1: role ran with extra vars, ansible_host and its groups (network groups too)", motd === "hello from extra vars on web1 (10.50.0.10) in lan,web", motd);
check("web2: network group named with _", (await run("web2", "cat /etc/motd")).out === "hello from extra vars on web2 (10.50.1.10) in dmz_net,web");
const page2 = (await run("web2", "cat /srv/www/index.html")).out;
check("web2: template with vars_files and facts", page2 === "<h1>WebRange lab</h1><p>web2 Alpine</p>", page2);
check("web1: copied script with its mode, handler ran", (await run("web1", "stat -c %a /usr/local/bin/run.sh && /usr/local/bin/run.sh && ls /tmp/handler-ran")).out === "755\nrun\n/tmp/handler-ran");
check("db: import_playbook, user made, group_vars applied", (await run("db", "id -un dbadmin && cat /etc/db.conf")).out === "dbadmin\nport=5432");
check("db: the web play didn't run there", (await run("db", "cat /etc/motd 2>/dev/null; ls /srv/www 2>&1")).out !== "" && !/extra vars/.test((await run("db", "cat /etc/motd 2>/dev/null")).out));
let saw = "";
for (let i = 0; i < 20 && !saw; i++) saw = (await run("web1", "cat /tmp/init-saw 2>/dev/null")).out, saw || (await page.waitForTimeout(250));
check("web1: startup script ran after the play", /hello from extra vars/.test(saw), saw);
const log = (await run("web1", "cat /var/log/webrange-ansible.log")).out;
check("web1: the run's output is in its log", /PLAY RECAP/.test(log) && /web1\s+:\s+ok=/.test(log), log.slice(-300));
if (IMAGE) {
	const r = await page.evaluate(async () => (await window.webrange.boxes.get("img").enterSh("cat /etc/provisioned")).stdout.trim());
	check("img: the play ran inside the image", r === "inside the image on img", r);
	check("img: not in the box's own root", (await run("img", "cat /etc/provisioned 2>&1")).code !== 0);
}

// The sidebar shows each box's run.
await page.click(".boxtab:has-text('web1')");
const dd = await page.textContent(".detail dd.ansible");
check("sidebar: Ansible done, with the recap", /^done · ok=\d+ changed=\d+/.test(dd ?? ""), dd);
await page.screenshot({ path: `${shots}ansible.png` });
await page.click(".boxtab:has-text('bad')");
check("sidebar: a failed run says why", /failing on purpose/.test(await page.textContent(".detail")));
await page.screenshot({ path: `${shots}ansible-failed.png` });

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
