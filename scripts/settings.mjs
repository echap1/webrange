// Headless check that the Settings forms and the config file cover the
// same settings: a config using every box key (image, command, env,
// platform, arch alias, distro, memory outside the presets, router on and
// off, files as text and base64 with mode and owner, uploads) shows in the Boxes form; form edits of each land in the YAML; the
// Reference lists every key and its example boxes all parse. Nothing is
// applied, so no image is pulled.
//
//   node scripts/settings.mjs [site-root]      (inside `nix develop`)
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 19000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};

const CONFIG = `v: 1
helper: ws://127.0.0.1:7999
forwards:
  - port: 2222
    box: gw
    to: 22
networks:
  - name: lan
    subnet: 10.10.0.0/24
    hostLan: [192.168.1.0/24]
  - name: dmz
    subnet: 10.0.1.0/24
boxes:
  - name: web
    # a comment that must survive form edits
    image: nginx:alpine
    command: [nginx, -g, "daemon off;"]
    env:
      A: "1"
    platform: amd64
    arch: x86_64
    distro: alpine
    memoryMiB: 1536
    hostLan: false
    nics:
      - net: lan
        ip: 10.10.0.10
  - name: gw
    router: false
    nics:
      - net: lan
        ip: 10.10.0.1
      - net: dmz
        ip: 10.0.1.1
  - name: solo
    files:
      - path: /etc/motd
        content: |
          hello
      - path: /opt/blob.bin
        base64: AAEC/w==
        mode: "755"
        owner: user:users
    memoryMiB: 700
    router: true
    nics:
      - net: dmz
        ip: 10.0.1.20
`;

await page.goto(`http://localhost:${port}/`);
await page.waitForSelector(".boxtab");
await page.click("#settings");
await page.click("dialog nav [data-section=config]");
await page.waitForSelector("dialog .cm-content");
await page.evaluate((t) => window.webrange.settings.editor.setText(t, true), CONFIG);
await page.waitForTimeout(300);
const yaml = () => page.evaluate(() => window.webrange.settings.editor?.text ?? window.webrange.settings.yaml);
const settingsYaml = () => page.evaluate(() => window.webrange.settings.yaml);
const draftBox = (name) => page.evaluate((n) => structuredClone(window.webrange.settings.draft.boxes.find((b) => b.name === n)), name);
const pick = async (name) => {
	await page.click("dialog nav [data-section=boxes]");
	await page.click(`dialog .list button:has-text('${name}')`);
};
const field = (label) => page.locator(`dialog .form .field:has(> span:text-is('${label}'))`);

// YAML -> form
await pick("web");
check("image shown", (await field("Container image").locator("input").inputValue()) === "nginx:alpine");
check("command shown as arguments", (await field("Command").locator("input").inputValue()) === "nginx -g 'daemon off;'"
	&& (await field("Command").locator("select").inputValue()) === "list");
check("env shown", (await page.locator("dialog .envrow input").evaluateAll((els) => els.map((e) => e.value))).join() === "A,1");
check("platform shown", (await field("Platform").locator("input").inputValue()) === "amd64");
check("arch alias x86_64 shown as x86-64", (await field("CPU").locator("select").inputValue()) === "amd64");
check("memory 1536 shown", (await field("Memory").locator("select").inputValue()) === "1536");
check("base system shown", (await field("Base system").locator("select").inputValue()) === "alpine");
await page.screenshot({ path: `${shots}settings-image-box.png` });

await pick("gw");
check("router: false shown unchecked", !(await page.locator("dialog .nicfoot .check input").isChecked()));
await pick("solo");
check("router: true on one card still shown, checked", await page.locator("dialog .nicfoot .check input").isChecked());
check("memory outside the presets shown as itself", (await field("Memory").locator("select").inputValue()) === "700");
check("image options hidden for a plain box", (await page.locator("dialog .imageopts").count()) === 0);
const fileRow = (i) => field("Files").locator(".filerow").nth(i);
check("files shown", (await field("Files").locator(".filerow").count()) === 2
	&& (await fileRow(0).locator("input.path").inputValue()) === "/etc/motd"
	&& (await fileRow(0).locator("textarea").inputValue()) === "hello\n"
	&& (await fileRow(0).locator("select").inputValue()) === "text");
check("binary file shown as base64 with mode and owner", (await fileRow(1).locator("select").inputValue()) === "base64"
	&& (await fileRow(1).locator("textarea").inputValue()) === "AAEC/w=="
	&& (await fileRow(1).locator("input.mode").inputValue()) === "755"
	&& (await fileRow(1).locator("input.owner").inputValue()) === "user:users"
	&& /4 bytes/.test(await fileRow(1).textContent()));
check("binary file can't switch to text", await fileRow(1).locator("option[value=text]").isDisabled());

// Host LAN and forwards: YAML -> form -> draft
await pick("web");
check("box hostLan: false shown as Off", (await field("Host LAN").locator("select").inputValue()) === "off");
await field("Host LAN").locator("select").selectOption("lan");
check("box hostLan set to true from the form", (await draftBox("web")).hostLan === true);
await field("Host LAN").locator("select").selectOption("inherit");
check("box hostLan as its networks drops the key", (await draftBox("web")).hostLan === undefined);
await page.click("dialog nav [data-section=networks]");
const lanRow = page.locator("dialog table.nets:not(.fwds) tbody tr").first();
check("network hostLan list shown", (await lanRow.locator(".lanctl select").inputValue()) === "list"
	&& (await lanRow.locator(".lanctl input").inputValue()) === "192.168.1.0/24");
await lanRow.locator(".lanctl input").fill("192.168.1.0/24, 10.0.0.5");
await lanRow.locator(".lanctl input").blur();
check("network hostLan list edited", JSON.stringify(await page.evaluate(() => window.webrange.settings.draft.networks[0].hostLan)) === JSON.stringify(["192.168.1.0/24", "10.0.0.5"]));
const hostSec = page.locator("dialog .hostsec");
check("helper address shown", (await hostSec.locator(".field:has(> span:text-is('Helper address')) input").inputValue()) === "ws://127.0.0.1:7999");
const fwd = hostSec.locator("table.fwds tbody tr").first();
check("forward shown", (await fwd.locator("input").first().inputValue()) === "2222" && (await fwd.locator("select").inputValue()) === "gw" && (await fwd.locator("input").nth(1).inputValue()) === "22");
await hostSec.locator("button:has-text('Add forward')").click();
await hostSec.locator("table.fwds tbody tr").nth(1).locator("input").nth(1).fill("10.0.1.20:80");
await hostSec.locator("table.fwds tbody tr").nth(1).locator("input").nth(1).blur();
const fw = await page.evaluate(() => structuredClone(window.webrange.settings.draft.forwards));
check("forward added from the form", fw.length === 2 && fw[1].port === 2223 && fw[1].to === "10.0.1.20:80", JSON.stringify(fw));
await page.screenshot({ path: `${shots}settings-host.png` });
await pick("solo");

// form -> YAML
await page.locator("dialog .nicfoot .check input").click(); // it then goes: routing means nothing with one card
check("unchecking a 1-card router drops router:", (await draftBox("solo")).router == null);
await field("Memory").locator("select").selectOption("custom");
await field("Memory").locator("input").fill("900");
await field("Memory").locator("input").blur();
check("custom memory", (await draftBox("solo")).memoryMiB === 900);
await field("Memory").locator("select").selectOption("");
check("default memory drops memoryMiB:", (await draftBox("solo")).memoryMiB == null);

// files: edit text, switch forms, upload text and binary, remove
await fileRow(0).locator("textarea").fill("welcome\nto solo\n");
await fileRow(0).locator("textarea").blur();
check("file text edited", (await draftBox("solo")).files[0].content === "welcome\nto solo\n");
await fileRow(0).locator("select").selectOption("base64");
check("text switched to base64", (await draftBox("solo")).files[0].base64 === btoa("welcome\nto solo\n") && (await draftBox("solo")).files[0].content == null);
await fileRow(0).locator("select").selectOption("text");
check("base64 switched back to text", (await draftBox("solo")).files[0].content === "welcome\nto solo\n" && (await draftBox("solo")).files[0].base64 == null);
await fileRow(1).locator("input.mode").fill("");
await fileRow(1).locator("input.mode").blur();
await fileRow(1).locator("input.owner").fill("user");
await fileRow(1).locator("input.owner").blur();
check("mode cleared, owner edited", (await draftBox("solo")).files[1].mode == null && (await draftBox("solo")).files[1].owner === "user");
await field("Files").locator("button:has-text('Add file')").click();
check("file added", (await draftBox("solo")).files[2]?.path === "/root/file3");
await fileRow(2).locator("input[type=file]").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("uploaded text\n") });
await page.waitForTimeout(200);
let up = (await draftBox("solo")).files[2];
check("text upload becomes content, path from its name", up.content === "uploaded text\n" && up.base64 == null && up.path === "/root/notes.txt", JSON.stringify(up));
await fileRow(2).locator("input.path").fill("/usr/local/bin/tool");
await fileRow(2).locator("input.path").blur();
const bin = Buffer.alloc(300, 0); bin.write("\x7fELF", 0, "latin1"); bin[299] = 0xff;
await fileRow(2).locator("input[type=file]").setInputFiles({ name: "tool", mimeType: "application/octet-stream", buffer: bin });
await page.waitForFunction(() => window.webrange.settings.draft.boxes.find((b) => b.name === "solo").files[2].base64 != null, null, { timeout: 5000 }).catch(() => {});
up = (await draftBox("solo")).files[2];
check("binary upload becomes base64, path kept", up.content == null && up.base64?.replace(/\s/g, "") === bin.toString("base64") && up.path === "/usr/local/bin/tool", JSON.stringify(up).slice(0, 120));
// A big binary: its base64 stays out of the form (Ethan: the editor hung on huge files) until asked for.
await field("Files").locator("button:has-text('Add file')").click();
const huge = Buffer.alloc(3_000_000);
for (let i = 0, x = 9; i < huge.length; i++) huge[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
let t = Date.now();
await fileRow(3).locator("input[type=file]").setInputFiles({ name: "huge.bin", mimeType: "application/octet-stream", buffer: huge });
await page.waitForFunction(() => /3,000,000 bytes/.test(document.querySelectorAll("dialog .filerow")[3]?.textContent ?? ""), null, { timeout: 30_000 });
check(`3 MB binary upload shown in ${Date.now() - t} ms, base64 hidden`, (await fileRow(3).locator("textarea").count()) === 0 && (await fileRow(3).locator("button:has-text('Show base64')").count()) === 1);
t = Date.now();
await fileRow(1).locator("input.mode").fill("640");
await fileRow(1).locator("input.mode").blur();
check(`a form edit with it there redraws quickly (${Date.now() - t} ms)`, Date.now() - t < 1500 && (await draftBox("solo")).files[1].mode === "640");
await fileRow(3).locator("button:has-text('Show base64')").click();
check("Show base64 shows it", (await fileRow(3).locator("textarea").inputValue()).replace(/\s/g, "") === huge.toString("base64"));
await fileRow(3).locator("button:has-text('Hide')").click();
check("Hide hides it again", (await fileRow(3).locator("textarea").count()) === 0);
// From the web instead: url:, downloaded at boot.
await fileRow(3).locator("select").selectOption("url");
await fileRow(3).locator("input[type=url]").fill("https://raw.githubusercontent.com/echap1/webrange/main/README.md");
await fileRow(3).locator("input[type=url]").blur();
up = (await draftBox("solo")).files[3];
check("web address form: url:, no bytes", up.url === "https://raw.githubusercontent.com/echap1/webrange/main/README.md" && up.base64 == null && up.content == null, JSON.stringify(up));
await fileRow(3).locator("input.path").fill("/opt/README.md");
await fileRow(3).locator("input.path").blur();
await fileRow(1).locator("button.x").click();
check("file removed", JSON.stringify((await draftBox("solo")).files.map((f) => f.path)) === JSON.stringify(["/etc/motd", "/usr/local/bin/tool", "/opt/README.md"]));
await field("Files").scrollIntoViewIfNeeded();
await field("Files").screenshot({ path: `${shots}settings-files.png` });

await pick("gw");
await page.locator("dialog .nicfoot .check input").check();
check("checking a 2-card router drops router: (the default)", (await draftBox("gw")).router == null);

await pick("web");
await field("Command").locator("select").selectOption("sh");
check("command as a shell string", (await draftBox("web")).command === "nginx -g 'daemon off;'");
await field("Command").locator("input").fill("echo hi; sleep 1d");
await field("Command").locator("input").blur();
await field("Command").locator("select").selectOption("list");
check("command back to arguments", JSON.stringify((await draftBox("web")).command) === JSON.stringify(["echo", "hi;", "sleep", "1d"]));
await field("Command").locator("input").fill("");
await field("Command").locator("input").blur();
check("empty command drops command:", (await draftBox("web")).command == null);
await field("Command").locator("input").fill(`nginx -g "daemon off;"`);
await field("Command").locator("input").blur();
await page.click("dialog .envs button:has-text('Add variable')");
const row = page.locator("dialog .envrow").nth(1);
await row.locator("input").nth(0).fill("MY_VAR");
await row.locator("input").nth(0).blur();
await page.locator("dialog .envrow").nth(1).locator("input").nth(1).fill("hello world");
await page.locator("dialog .envrow").nth(1).locator("input").nth(1).blur();
check("env added", JSON.stringify((await draftBox("web")).env) === JSON.stringify({ A: "1", MY_VAR: "hello world" }), JSON.stringify((await draftBox("web")).env));
await page.locator("dialog .envrow").nth(0).locator("button").click();
check("env removed", JSON.stringify((await draftBox("web")).env) === JSON.stringify({ MY_VAR: "hello world" }));
await field("Platform").locator("input").fill("linux/arm/v7");
await field("Platform").locator("input").blur();
await field("CPU").locator("select").selectOption("arm64");
check("image box: arm64 chosen is kept (not automatic)", (await draftBox("web")).arch === "arm64");
await field("CPU").locator("select").selectOption({ value: "" });
check("image box: Automatic drops arch", (await draftBox("web")).arch == null);
await page.screenshot({ path: `${shots}settings-image-edited.png` });

// Redraws keep the page where it was: scroll position, focus, and a click that ends an edit.
const bodyTop = () => page.evaluate(() => document.querySelector("dialog.settings .body").scrollTop);
await page.evaluate(() => { document.querySelector("dialog.settings .body").scrollTop = 200; });
const scrolled = await bodyTop();
await field("CPU").locator("select").selectOption("arm64");
check("redraw keeps the scroll position", scrolled === 200 && (await bodyTop()) === scrolled, `${scrolled} -> ${await bodyTop()}`);
await field("CPU").locator("select").selectOption({ value: "" });
await field("Platform").locator("input").fill("linux/amd64");
const envRows = await page.locator("dialog .envrow").count();
await page.click("dialog .envs button:has-text('Add variable')"); // no blur first: the change and the click together
check("click that ends an edit still lands", (await page.locator("dialog .envrow").count()) === envRows + 1 && (await draftBox("web")).platform === "linux/amd64");
await page.locator("dialog .envrow").last().locator("button").click();
await field("Platform").locator("input").fill("linux/arm/v7");
await page.keyboard.press("Tab");
await page.waitForTimeout(50);
check("Tab after an edit keeps the focus in the form", await page.evaluate(() => {
	const a = document.activeElement;
	return a !== document.body && a.closest("dialog.settings .body") != null;
}));
check("redraw after Tab keeps the scroll position", (await bodyTop()) > 0);

await page.click("dialog nav [data-section=config]");
const out = await settingsYaml();
console.log(out);
const parsed = await page.evaluate(async (t) => {
	const { parseConfig, sameSpec } = await import("/src/config.js");
	const r = parseConfig(t);
	return { ok: !!r.spec, problems: r.problems.map((p) => p.message), same: r.spec && sameSpec(r.spec, window.webrange.settings.draft) };
}, out);
check("the YAML parses with no problems", parsed.ok && !parsed.problems.length, parsed.problems.join("; "));
check("the YAML is exactly the form's draft", parsed.same);
check("comment kept", out.includes("# a comment that must survive form edits"));
check("YAML has the edited files", /path: \/etc\/motd\n\s+content: \|\n\s+welcome\n\s+to solo\n/.test(out) && /path: \/usr\/local\/bin\/tool\n\s+base64: \|-?\n\s+f0VMRg/.test(out) && !/blob\.bin/.test(out)
	&& /path: \/opt\/README\.md\n\s+url: "?https:\/\/raw\.githubusercontent\.com\/echap1\/webrange\/main\/README\.md/.test(out));
check("YAML has the edited keys", /command:\n\s+- nginx\n\s+- -g\n\s+- daemon off;/.test(out) && /MY_VAR: "?hello world"?/.test(out) && /platform: linux\/arm\/v7/.test(out) && !/arch:/.test(out));
check("YAML has the host LAN and forward edits", /hostLan: \[ ?192\.168\.1\.0\/24, 10\.0\.0\.5 ?\]/.test(out) && /to: 22\n/.test(out) && /to: "?10\.0\.1\.20:80"?/.test(out) && /port: 2223/.test(out), out.match(/forwards:[\s\S]*?networks:/)?.[0]);

// Reference: every key, and its example boxes parse
await page.click("dialog .configview button:has-text('Reference')");
const refKeys = await page.$$eval("dialog .reference .ref > code", (els) => els.map((e) => e.textContent.replace(/:$/, "")));
const schemaKeys = await page.evaluate(async () => {
	const { SCHEMA } = await import("/src/config.js");
	const out = [];
	const walk = (s) => { for (const [k, sub] of Object.entries(s.map)) { out.push(k); if (sub.type === "list" && sub.of.type === "map") walk(sub.of); else if (sub.type === "map" && sub.map) walk(sub); } };
	walk(SCHEMA);
	return out;
});
check("reference lists every key", schemaKeys.every((k) => refKeys.includes(k)), schemaKeys.filter((k) => !refKeys.includes(k)).join());
check("reference documents GUI apps", /xwayland-satellite/.test(await page.textContent("dialog .reference")) && /1536/.test(await page.textContent("dialog .reference")));
const examples = await page.evaluate(async () => {
	const { EXAMPLES, parseConfig } = await import("/src/config.js");
	const head = "v: 1\nnetworks:\n  - name: lan\n    subnet: 10.10.0.0/24\n  - name: dmz\n    subnet: 10.0.1.0/24\n  - name: internal\n    subnet: 10.0.2.0/24\nboxes:\n";
	return EXAMPLES.map((ex) => ({ title: ex.title, problems: parseConfig(head + ex.yaml + "\n").problems.map((p) => p.message) }));
});
for (const ex of examples) check(`example "${ex.title}" parses cleanly`, !ex.problems.length, ex.problems.join("; "));
check("reference shows the examples", (await page.locator("dialog .reference .refex").count()) === examples.length);
await page.screenshot({ path: `${shots}settings-reference.png` });

// Ansible: every key of the ansible: section in Settings > Ansible, and back.
const ANSIBLE = `v: 1
networks:
  - name: lan
    subnet: 10.10.0.0/24
  - name: dmz-net
    subnet: 10.0.1.0/24
boxes:
  - name: web1
    nics:
      - net: lan
        ip: 10.10.0.10
  - name: web2
    nics:
      - net: dmz-net
        ip: 10.0.1.10
  - name: db
    nics:
      - net: lan
        ip: 10.10.0.20
ansible:
  # the project
  playbook: site.yml
  limit: all:!db
  files:
    - path: site.yml
      content: |
        - hosts: web
          tasks:
            - ansible.builtin.ping:
        - import_playbook: db.yml
    - path: db.yml
      content: |
        - hosts: stack:&lan
          tasks: []
    - path: roles/web/files/run.sh
      mode: "755"
      content: |
        #!/bin/sh
    - path: files/logo.bin
      base64: AAEC/w==
  groups:
    web: [web1, web2]
    stack: [web, db]
  vars:
    greeting: hello
    ports: [80, 443]
`;
await page.click("dialog nav [data-section=config]");
await page.evaluate((t) => window.webrange.settings.editor.setText(t, true), ANSIBLE);
await page.waitForTimeout(400);
await page.click("dialog nav [data-section=ansible]");
const draftAns = () => page.evaluate(() => structuredClone(window.webrange.settings.draft.ansible));
const afield = (label) => page.locator(`dialog .ansibleview > .field:has(> span:text-is('${label}'))`);
check("ansible: nav counts the files", /Ansible \(4\)/.test(await page.textContent("dialog nav [data-section=ansible]")));
check("ansible: toggle on", await page.locator("dialog .ansibleview > .check input").isChecked());
check("ansible: playbook shown, and the boxes it runs on (limit and patterns applied)", (await afield("Playbook").locator("select").inputValue()) === "site.yml"
	&& /Runs on web1, web2\./.test(await afield("Playbook").textContent()), await afield("Playbook").textContent());
check("ansible: limit shown", (await afield("Limit").locator("input").inputValue()) === "all:!db");
const arow = (i) => afield("Project files").locator(".filerow").nth(i);
check("ansible: files shown with relative paths, mode, base64, no owner", (await afield("Project files").locator(".filerow").count()) === 4
	&& (await arow(2).locator("input.path").inputValue()) === "roles/web/files/run.sh" && (await arow(2).locator("input.mode").inputValue()) === "755"
	&& (await arow(3).locator("select").inputValue()) === "base64" && (await afield("Project files").locator("input.owner").count()) === 0);
const grows = afield("Groups").locator(".grouprow");
check("ansible: groups shown with members", (await grows.count()) === 2 && (await grows.nth(0).locator("input.mono").inputValue()) === "web"
	&& JSON.stringify(await grows.nth(1).locator(".check").evaluateAll((els) => els.filter((e) => e.querySelector("input").checked).map((e) => e.textContent.trim()))) === JSON.stringify(["db", "web"]));
check("ansible: network groups named", /lan, dmz_net/.test(await afield("Groups").textContent()));
const vrows = afield("Variables").locator(".envrow");
check("ansible: vars shown (a list as JSON)", (await vrows.count()) === 2 && (await vrows.nth(1).locator("input").nth(1).inputValue()) === "[80,443]");
await page.screenshot({ path: `${shots}settings-ansible.png`, fullPage: true });

// form -> draft
await afield("Playbook").locator("select").selectOption("db.yml");
check("ansible: playbook picked", (await draftAns()).playbook === "db.yml");
await afield("Playbook").locator("select").selectOption("");
check("ansible: default playbook drops playbook:", (await draftAns()).playbook == null);
await afield("Limit").locator("input").fill("web");
await afield("Limit").locator("input").blur();
check("ansible: limit edited", (await draftAns()).limit === "web");
await arow(0).locator("textarea").fill("- hosts: all\n  tasks: []\n");
await arow(0).locator("textarea").blur();
check("ansible: file edited", (await draftAns()).files[0].content === "- hosts: all\n  tasks: []\n");
await afield("Project files").locator("button:has-text('Add file')").click();
check("ansible: file added with a relative path", (await draftAns()).files[4]?.path === "file5.yml");
await arow(4).locator("button.x").click();
await afield("Project files").locator("input[webkitdirectory]").setInputFiles([
	{ name: "proj/group_vars/all.yml", mimeType: "text/yaml", buffer: Buffer.from("x: 1\n") },
]).catch(() => {});
await grows.nth(0).locator("input.mono").fill("webs");
await grows.nth(0).locator("input.mono").blur();
let ga = (await draftAns()).groups;
check("ansible: group renamed, and in the groups that hold it", JSON.stringify(ga) === JSON.stringify({ webs: ["web1", "web2"], stack: ["webs", "db"] }), JSON.stringify(ga));
await grows.nth(0).locator(".check:has-text('db') input").check();
check("ansible: member added", (await draftAns()).groups.webs.includes("db"));
await afield("Groups").locator("button:has-text('Add group')").click();
check("ansible: group added", JSON.stringify((await draftAns()).groups.group3) === "[]");
await grows.nth(2).locator("button.x").click();
check("ansible: group removed", (await draftAns()).groups.group3 == null);
await vrows.nth(1).locator("input").nth(1).fill("[8080]");
await vrows.nth(1).locator("input").nth(1).blur();
check("ansible: a list var stays a list", JSON.stringify((await draftAns()).vars.ports) === "[8080]");
await afield("Variables").locator("button:has-text('Add variable')").click();
await afield("Variables").locator(".envrow").nth(2).locator("input").nth(1).fill("x y");
await afield("Variables").locator(".envrow").nth(2).locator("input").nth(1).blur();
check("ansible: var added as text", (await draftAns()).vars.var3 === "x y", JSON.stringify((await draftAns()).vars));
await page.click("dialog nav [data-section=config]");
const aout = await settingsYaml();
const ap = await page.evaluate(async (t) => {
	const { parseConfig, sameSpec } = await import("/src/config.js");
	const r = parseConfig(t);
	return { ok: !!r.spec, problems: r.problems.map((p) => p.message), same: r.spec && sameSpec(r.spec, window.webrange.settings.draft) };
}, aout);
check("ansible: the YAML parses with no problems, and is the draft", ap.ok && !ap.problems.length && ap.same, ap.problems.join("; "));
check("ansible: YAML has the edits, comment kept", /# the project/.test(aout) && /limit: web\n/.test(aout) && /webs:/.test(aout) && /\[ ?webs, db ?\]/.test(aout) && /var3: "?x y"?/.test(aout) && !/playbook:/.test(aout), aout.slice(aout.indexOf("ansible:")));
// Problems point into the ansible section
const probs = await page.evaluate(async (t) => {
	const { parseConfig } = await import("/src/config.js");
	return parseConfig(t).problems.map((p) => [p.message, p.line]);
}, ANSIBLE.replace("playbook: site.yml", "playbook: nope.yml").replace("stack: [web, db]", "stack: [web, dbx]").replace("path: db.yml", "path: /db.yml"));
check("ansible: problems found and located", probs.length === 3 && probs.every(([, l]) => l > 20), JSON.stringify(probs));

// README: readme: in Settings > README and back, applied in place (no restart), shown in its window.
await page.click("dialog nav [data-section=config]");
await page.evaluate(() => window.webrange.settings.editor.setText(window.webrange.config, true));
await page.waitForTimeout(300);
await page.click("dialog nav [data-section=readme]");
check("readme: README tab, empty", (await page.locator("dialog .readmeview textarea").inputValue()) === "");
const README = "# Practice range\n\nStart on **attacker**: `nmap 10.10.0.20`.\n\n![map](https://example.com/map.png)\n\n- [bad](javascript:alert(1)) <script>alert(1)</script>\n";
await page.fill("dialog .readmeview textarea", README);
await page.locator("dialog .readmeview textarea").blur();
check("readme: preview rendered", (await page.textContent("dialog .readmeview .preview h3")) === "Practice range"
	&& (await page.getAttribute("dialog .readmeview .preview img", "src")) === "https://example.com/map.png"
	&& (await page.locator("dialog .readmeview .preview script, dialog .readmeview .preview a[href^=javascript]").count()) === 0);
check("readme: applies without a restart", /README changes apply to the running range/.test(await page.textContent("dialog footer")));
await page.click("dialog nav [data-section=config]");
const rout = await settingsYaml();
check("readme: in the YAML as a block", rout.includes("readme: |\n  # Practice range\n"), rout.slice(rout.indexOf("readme")));
await page.click("dialog nav [data-section=readme]");
const gen = await page.evaluate(() => window.webrange.generation);
await page.click("dialog footer button.primary");
await page.waitForSelector(".readmewin:not([hidden]) .rbody h3");
check("readme: README window shows it", (await page.textContent(".readmewin .rbody h3")) === "Practice range" && (await page.textContent(".readmewin .titlebar .title")) === "Practice range"
	&& (await page.getAttribute(".readmewin .rbody img", "src")) === "https://example.com/map.png");
check("readme: no restart", (await page.evaluate(() => window.webrange.generation)) === gen);
check("readme: top bar button shown", await page.isVisible("#readme.on"));
await page.click("#readme");
check("readme: button hides the window", await page.isHidden(".readmewin") && !(await page.isVisible("#readme.on")));
await page.click("#readme");
check("readme: and shows it again", await page.isVisible(".readmewin"));
await page.waitForFunction(() => window.webrange.config.includes("readme:"));
const linked = await page.evaluate(async () => {
	const { decodeConfig } = await import("/src/config.js");
	return decodeConfig(location.hash);
});
check("readme: in the range link", linked?.includes("# Practice range"));
await page.screenshot({ path: `${shots}readme-window.png` });
await page.reload();
await page.waitForSelector(".readmewin:not([hidden]) .rbody h3", { timeout: 20000 });
check("readme: opens with the range", (await page.textContent(".readmewin .rbody h3")) === "Practice range");
await page.click("#settings");
await page.click("dialog nav [data-section=readme]");
await page.fill("dialog .readmeview textarea", "");
await page.locator("dialog .readmeview textarea").blur();
await page.click("dialog footer button.primary");
await page.waitForFunction(() => !document.querySelector(".readmewin"));
check("readme: cleared, the window and button go", await page.isHidden("#readme") && !(await page.evaluate(() => window.webrange.config.includes("readme:"))));

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
