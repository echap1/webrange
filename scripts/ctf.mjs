// Headless check of CTF mode and the importers:
//   - every import format (CTFd/ctfcli with a Dockerfile, rCDS, OpenChallSpec,
//     kCTF, docker-compose, KYPO topology + training, Vagrant, containerlab,
//     CTFd export, a .zip and a .tar.gz of a challenge) gives a config that
//     parses with no errors, with hashed flags and the boxes it should;
//   - Settings > Config file > Import puts the result in the editor;
//   - Settings > CTF edits every ctf key and the YAML follows;
//   - an imported Vagrant CTF boots: the flag is fetched from the target
//     box over the range's network and submitted in the Challenges
//     window, which marks it solved and keeps that across a reload.
// No registry or image pulls (the boot uses plain Alpine boxes).
//
//   node scripts/ctf.mjs [site-root]      (inside `nix develop`)
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 19000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());
const shots = process.env.SHOT ?? "/tmp/webrange-shots/";
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? undefined, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1700, height: 950 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};
const sha = async (s) => "sha256:" + (await import("node:crypto")).createHash("sha256").update(s).digest("hex");

// --- Fixtures: path -> text ---------------------------------------------
/** The start of an x86-64 ELF executable (e_machine 0x3e). */
const X86_ELF = "\u007fELF\u0002\u0001\u0001" + "\u0000".repeat(9) + "\u0002\u0000\u003e\u0000" + "\u0001".repeat(44);
const F = {
	ctfcli: {
		"web/login/challenge.yml": `name: Login bypass
author: someone
category: web
description: Get past the login page.
value: 200
type: standard
image: .
connection_info: http://login.example.com:5000
flags:
  - flag{sql_1nj3ct10n}
  - { type: regex, content: "flag\\\\{alt_[0-9]+\\\\}", data: case_insensitive }
hints:
  - Try a quote.
  - { content: "OR 1=1", cost: 50 }
files:
  - dist/app.py
requirements:
  - Warmup
`,
		"web/login/Dockerfile": `FROM python:3.12-alpine
ARG PORT=5000
ENV FLASK_ENV=production
WORKDIR /app
RUN apk add --no-cache sqlite
RUN pip install flask
COPY app.py /app/
COPY templates/ /app/templates/
RUN adduser -D ctf && chown -R ctf /app
USER ctf
EXPOSE $PORT
CMD ["python3", "app.py"]
`,
		"web/login/app.py": "print('hi')\n",
		"web/login/dist/app.py": "print('handout')\n",
		"web/login/templates/index.html": "<form></form>\n",
		"misc/warmup/challenge.yml": `name: Warmup
category: misc
value: 50
description: The flag is flag{welcome}.
flags: ["flag{welcome}"]
`,
	},
	rcds: {
		"pwn/echo/challenge.yaml": `name: echo
author: [a, b]
description: An echo server.
flag:
  file: flag.txt
value: 300
provide:
  - ./echo
containers:
  main:
    build: .
    ports: [5000]
    resources:
      limits:
        memory: 128Mi
expose:
  main:
    - target: 5000
      tcp: 31337
`,
		"pwn/echo/flag.txt": "flag{rcds_echo}\n",
		"pwn/echo/echo": "\u007fELF fake binary",
		"pwn/echo/Dockerfile": `FROM debian:bookworm-slim AS app
COPY echo /app/run
FROM pwn.red/jail
COPY --from=app / /srv
`,
	},
	// redpwnCTF 2021's layouts: pwn.red/jail as redpwn/jail with the system copied from an image, a
	// prebuilt x86-64 binary, {{ nc }} in the description; a jail stage RUN on the jailed files; .dockerignore with "!".
	redpwn: {
		"pwn/beginner/challenge.yaml": `name: beginner
description: |-
  rob keeps making me write beginner pwn!

  \`{{ nc }}\`
provide:
  - ./bin/beginner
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
      tcp: 31199
`,
		"pwn/beginner/Dockerfile": `FROM redpwn/jail:v0.0.2

COPY --from=ubuntu:20.04 / /srv
COPY bin/beginner /srv/app/run
COPY bin/flag.txt /srv/app/flag.txt
`,
		"pwn/beginner/bin/beginner": X86_ELF,
		"pwn/beginner/bin/flag.txt": "flag{beginner}\n",
		"misc/subst/challenge.yaml": `name: subst
flag: flag{subst}
containers:
  main:
    build: .
    ports: [5000]
expose:
  main:
    - target: 5000
      tcp: 31000
`,
		"misc/subst/Dockerfile": `FROM redpwn/jail:v0.0.2
COPY --from=python:3.9-slim / /srv
COPY chall.py /srv/app/run
COPY hook.sh /jail/hook.sh
RUN sed -i 's/REDACTED/flag{subst}/g' /srv/app/run
ENV JAIL_MEM=20M JAIL_ENV_LEVELS=3
`,
		"misc/subst/.dockerignore": "*\n!/chall.py\n!/hook.sh\n",
		"misc/subst/chall.py": "#!/usr/local/bin/python\nprint('REDACTED')\n",
		"misc/subst/hook.sh": "true\n",
		"misc/subst/notes.txt": "not in the build\n",
	},
	ocs: {
		"challenge.yml": `spec: 0.0.1
title: Cookie monster
description: Eat the cookie.
authors: x
categories: [web]
flag_format_prefix: "flag{"
flags:
  - flag: flag{c00kie}
  - flag: "flag\\\\{.*\\\\}"
    type: regex
hints:
  - content: Look at your cookies.
score: 150
service:
  image: nginx:alpine
  type: website
  internal_port: 80
`,
	},
	kctf: {
		"challenge.yaml": `apiVersion: kctf.dev/v1
kind: Challenge
metadata:
  name: pwn-easy
spec:
  deployed: true
  powDifficultySeconds: 0
  network:
    public: false
  healthcheck:
    enabled: true
`,
		"challenge/Dockerfile": `FROM ubuntu:24.04 as chroot
RUN /usr/sbin/userdel -r ubuntu && /usr/sbin/useradd --no-create-home -u 1000 user
COPY flag /
COPY chal /home/user/
FROM gcr.io/kctf-docker/challenge@sha256:738102f3144fd9cd0858b44d4f30f8f94bc73881be44aa8a2d13eee2099b9375
COPY --from=chroot / /chroot
COPY nsjail.cfg /home/user/
CMD kctf_setup && \\
    kctf_drop_privs \\
    socat \\
      TCP-LISTEN:1337,reuseaddr,fork \\
      EXEC:"kctf_pow nsjail --config /home/user/nsjail.cfg -- /home/user/chal"
`,
		"challenge/flag": "CTF{kctf_flag}\n",
		"challenge/chal": "\u007fELF chal",
		"challenge/nsjail.cfg": "name: x\n",
	},
	compose: {
		"docker-compose.yml": `services:
  web:
    build: ./web
    ports: ["8080:80"]
    networks:
      front:
        ipv4_address: 172.20.0.10
      back: {}
    environment:
      - DB_HOST=db
    volumes:
      - ./web/config.ini:/etc/app/config.ini
  db:
    image: mariadb:11
    environment:
      MARIADB_ROOT_PASSWORD: secret
    mem_limit: 512m
    networks: [back]
networks:
  front:
    ipam:
      config:
        - subnet: 172.20.0.0/24
  back: {}
`,
		"web/Dockerfile": `FROM nginx:alpine
COPY site /usr/share/nginx/html
`,
		"web/site/index.html": "<h1>hi</h1>\n",
		"web/config.ini": "[db]\nhost=db\n",
	},
	kypo: {
		"topology.yml": `name: library-demo-training
hosts:
  - name: server
    base_box:
      image: ubuntu-noble-x86_64
      man_user: ubuntu
    flavor: standard.small
  - name: client
    base_box:
      image: kali
      man_user: kali
    flavor: standard.small
routers:
  - name: router
    base_box:
      image: debian-12-x86_64
      man_user: debian
    flavor: standard.small
networks:
  - name: server-switch
    cidr: 192.168.20.0/24
    accessible_by_user: False
  - name: client-switch
    cidr: 192.168.30.0/24
net_mappings:
  - host: server
    network: server-switch
    ip: 192.168.20.5
  - host: client
    network: client-switch
    ip: 192.168.30.5
router_mappings:
  - router: router
    network: server-switch
    ip: 192.168.20.1
  - router: router
    network: client-switch
    ip: 192.168.30.1
groups:
  - name: servers
    nodes: [server]
`,
		"training.json": JSON.stringify({
			title: "Demo", description: "A demo.", prerequisites: [], outcomes: ["nmap"],
			levels: [
				{ title: "Info", level_type: "INFO_LEVEL", order: 0, content: "Welcome." },
				{ title: "Finding open ports", level_type: "TRAINING_LEVEL", order: 2, answer: "23", content: "Which port?", hints: [{ title: "Tool", content: "nmap" }], max_score: 50 },
				{ title: "Telnet", level_type: "TRAINING_LEVEL", order: 3, answer: null, answer_variable_name: "alice_flag", content: "Log in.", hints: [], max_score: 100, variant_answers: true },
				{ title: "Quiz", level_type: "ASSESSMENT_LEVEL", order: 4, questions: [] },
			],
		}),
		"provisioning/playbook.yml": "- hosts: servers\n  roles: [telnet]\n",
		"provisioning/roles/telnet/tasks/main.yml": "- ansible.builtin.copy: { dest: /etc/issue, content: hi }\n",
		"provisioning/requirements.yml": "- src: https://example.invalid/role.git\n",
	},
	vagrantAnsible: {
		"Vagrantfile": `Vagrant.configure("2") do |config|
  config.vm.define "web" do |w|
    w.vm.hostname = "web01"
    w.vm.network "private_network", ip: "192.168.56.30"
  end
  config.vm.define "db" do |d|
    d.vm.network "private_network", ip: "192.168.56.31"
    d.vm.provision "ansible" do |ansible|
      ansible.playbook = "provisioning/site.yml"
      ansible.limit = "all"
      ansible.groups = {
        "webservers" => ["web"],
        "dbs" => ["db"],
        "stack:children" => ["webservers", "dbs"],
        "dbs:vars" => { "port" => 5432 },
      }
      ansible.extra_vars = { greeting: "hello", "count" => 3, enabled: true }
    end
  end
  config.vm.define "solo" do |o|
    o.vm.network "private_network", ip: "192.168.56.32"
  end
end
`,
		"provisioning/site.yml": "- hosts: stack\n  tasks:\n    - ansible.builtin.ping:\n",
		"provisioning/templates/motd.j2": "{{ greeting }}\n",
		".vagrant/machines/web/id": "x",
	},
	vagrant: {
		"Vagrantfile": `Vagrant.configure("2") do |config|
  config.vm.box = "ubuntu/jammy64"
  config.vm.define "target" do |t|
    t.vm.hostname = "target"
    t.vm.network "private_network", ip: "192.168.56.20"
    t.vm.provider "virtualbox" do |vb|
      vb.memory = 512
    end
    t.vm.provision "shell", inline: <<-SHELL
      apt-get update
      apt-get install -y socat
      echo 'flag{vagrant_pivot}' > /root/flag.txt
      printf '#!/bin/sh\\ncat /root/flag.txt\\n' > /usr/local/bin/give-flag
      chmod +x /usr/local/bin/give-flag
      nc -lk -p 4444 -e /usr/local/bin/give-flag
    SHELL
  end
  config.vm.define "kali" do |k|
    k.vm.box = "kalilinux/rolling"
    k.vm.network "private_network", ip: "192.168.56.10"
  end
end
`,
		"challenge.yml": `name: Pivot
category: network
value: 100
description: Something listens on port 4444 of target.
flags: ["flag{vagrant_pivot}"]
`,
	},
	clab: {
		"lab.clab.yml": `name: srl01
topology:
  kinds:
    linux:
      image: alpine:3
  nodes:
    r1:
      kind: nokia_srlinux
      image: ghcr.io/nokia/srlinux
    h1:
      kind: linux
      exec:
        - ip addr add 10.1.1.2/30 dev eth1
        - ip route add 10.2.2.0/30 via 10.1.1.1
    h2:
      kind: linux
      image: nginx:alpine
      exec:
        - ip addr add 10.2.2.2/30 dev eth1
  links:
    - endpoints: ["r1:e1-1", "h1:eth1"]
    - endpoints: ["r1:e1-2", "h2:eth1"]
`,
	},
	export: {
		"db/challenges.json": JSON.stringify({ count: 2, results: [
			{ id: 1, name: "Intro", description: "Say hi", category: "misc", value: 10, type: "standard", state: "visible", requirements: null },
			{ id: 2, name: "Next", description: "More", category: "misc", value: 20, type: "dynamic", initial: 500, state: "visible", requirements: "{\"prerequisites\": [1]}" },
		] }),
		"db/flags.json": JSON.stringify({ results: [{ challenge_id: 1, type: "static", content: "flag{hi}", data: "" }, { challenge_id: 2, type: "static", content: "FLAG{Next}", data: "case_insensitive" }] }),
		"db/hints.json": JSON.stringify({ results: [{ challenge_id: 2, content: "look closer", cost: 0 }] }),
		"db/files.json": JSON.stringify({ results: [{ challenge_id: 1, type: "challenge", location: "abc/notes.txt" }] }),
		"db/config.json": JSON.stringify({ results: [{ key: "ctf_name", value: "Export CTF" }] }),
		"uploads/abc/notes.txt": "notes\n",
	},
};

await page.goto(`http://localhost:${port}/`);
await page.waitForSelector(".boxtab");

const runImport = (files) => page.evaluate(async (files) => {
	const { importFiles } = await import("/src/import/index.js");
	const { parseConfig } = await import("/src/config.js");
	const enc = new TextEncoder();
	const map = new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)]));
	try {
		const r = await importFiles(map);
		const p = parseConfig(r.yaml);
		return { yaml: r.yaml, formats: r.formats, notes: r.notes, spec: p.spec, problems: p.problems.map((x) => `${x.severity}: ${x.message}`) };
	} catch (e) {
		return { error: e.message + "\n" + e.stack };
	}
}, files);

const R = {};
for (const [name, files] of Object.entries(F)) {
	R[name] = await runImport(files);
	const r = R[name];
	check(`${name}: imports and parses cleanly`, !r.error && r.spec && !r.problems.length, r.error ?? r.problems.join("; "));
}
const box = (r, n) => r.spec?.boxes.find((b) => b.name === n);
const chal = (r, n) => r.spec?.ctf?.challenges.find((c) => c.name === n);

// ctfcli
{
	const r = R.ctfcli, c = chal(r, "Login bypass"), b = box(r, "login-bypass");
	check("ctfcli: static flag hashed (lowercase: a case-insensitive flag makes them all so)", c?.caseInsensitive === true && c.flags.includes(await sha("flag{sql_1nj3ct10n}")), JSON.stringify(c?.flags));
	check("ctfcli: regex flag kept", c?.flags.some((f) => f.startsWith("regex:flag\\{alt_")), JSON.stringify(c?.flags));
	check("ctfcli: no plaintext flag in the YAML", !/sql_1nj3ct10n|welcome\}/.test(r.yaml.replace(/description:.*welcome.*/g, "")));
	check("ctfcli: points, category, hints, requires", c?.points === 200 && c.category === "web" && c.hints?.length === 2 && JSON.stringify(c.requires) === '["Warmup"]');
	check("ctfcli: Dockerfile -> a build of it", /^FROM python:3\.12-alpine\n[\s\S]*RUN pip install flask\n[\s\S]*CMD \["python3", "app.py"\]/.test(b?.build?.dockerfile ?? "") && !b.image && !b.init, JSON.stringify(b));
	check("ctfcli: the context is what COPY takes", JSON.stringify(b?.build?.context?.map((f) => f.path).sort()) === JSON.stringify(["app.py", "templates/index.html"]), JSON.stringify(b?.build?.context?.map((f) => f.path)));
	check("ctfcli: connection points at the box", c?.connection === "http://login-bypass:5000", c?.connection);
	check("ctfcli: handout on the attacker box", box(r, "attacker")?.files?.some((f) => f.path === "/home/user/login-bypass/app.py" && f.owner === "user"));
	check("ctfcli: attacker box added on the network", box(r, "attacker")?.packages?.includes("nmap") && box(r, "attacker").nics.length >= 1);
	check("ctfcli: notes head the YAML", /^# Imported from CTFd \/ ctfcli/.test(r.yaml) && /# Notes on the import/.test(r.yaml));
}
// rCDS
{
	const r = R.rcds, c = chal(r, "echo"), b = box(r, "echo");
	check("rcds: flag from file, hashed", c?.flags[0] === (await sha("flag{rcds_echo}")));
	check("rcds: jail image -> the app stage with socat on 5000", b?.image === "debian:bookworm-slim" && b.packages?.includes("socat") && /TCP-LISTEN:5000.*EXEC:\/app\/run,chdir=\/app/.test(JSON.stringify(b.command ?? "")), JSON.stringify(b));
	check("rcds: /srv/app/run copied as /app/run", b?.files?.some((f) => f.path === "/app/run" && f.mode === "755"), JSON.stringify(b?.files?.map((f) => [f.path, f.mode])));
	check("rcds: memory, connection, category from folder", b?.memoryMiB === 128 && c.connection === "nc echo 5000" && c.category === "pwn", `${b?.memoryMiB} ${c?.connection} ${c?.category}`);
}
// redpwnCTF 2021
{
	const r = R.redpwn, b = box(r, "beginner"), c = chal(r, "beginner"), sb = box(r, "subst"), a = box(r, "attacker");
	check("redpwn: redpwn/jail + COPY --from=<image> is a jail: the image is the box, nothing to build", b?.image === "ubuntu:20.04" && !b.build && b.files?.some((f) => f.path === "/app/run" && f.mode === "755") && b.files.some((f) => f.path === "/app/flag.txt"), JSON.stringify(b));
	check("redpwn: socat on 5000 runs /app/run in /app, no shell needed", JSON.stringify(b?.command) === JSON.stringify(["/usr/local/bin/socat", "TCP-LISTEN:5000,reuseaddr,fork", "EXEC:/app/run,chdir=/app,stderr"]) && b.packages?.includes("socat"), JSON.stringify(b?.command));
	check("redpwn: an x86-64 challenge binary makes the box amd64", b?.platform === "amd64", b?.platform);
	check("redpwn: {{ nc }} in the description is the connection", /`nc beginner 5000`/.test(c?.description ?? "") && c.connection === "nc beginner 5000", c?.description);
	check("redpwn: x86-64 handouts run on the attacker (qemu-user, x86-64 glibc), OpenBSD netcat", ["qemu-user", "glibc-x86_64", "gcc-lib-x86_64", "netcat-openbsd"].every((p) => a?.packages?.includes(p)) && !a.packages.includes("netcat-gnu"), JSON.stringify(a?.packages));
	const df = sb?.build?.dockerfile ?? "";
	check("redpwn: a jail stage RUN on the jailed files -> built without the jail", /^# The jail stage[^\n]*\nFROM python:3\.9-slim\nCOPY \["chall\.py","\/app\/run"\]\nRUN sed -i 's\/REDACTED\/flag\{subst\}\/g' \/app\/run\n$/.test(df) && !/hook|jail:/.test(df.replace(/^#.*\n/, "")), df);
	check("redpwn: .dockerignore's ! exceptions", JSON.stringify(sb?.build?.context?.map((f) => f.path)) === JSON.stringify(["chall.py"]), JSON.stringify(sb?.build?.context?.map((f) => f.path)));
	check("redpwn: JAIL_ENV_ variables reach the challenge; no platform from a script", sb?.env?.LEVELS === "3" && !sb.platform && JSON.stringify(sb.command)?.includes("EXEC:/app/run"), JSON.stringify(sb));
}
// OpenChallSpec
{
	const r = R.ocs, c = chal(r, "Cookie monster");
	check("ocs: service image, website connection, regex flag", box(r, "cookie-monster")?.image === "nginx:alpine" && c?.connection === "http://cookie-monster/" && c.flags.some((f) => f.startsWith("regex:")) && c.points === 150, JSON.stringify(c));
}
// kCTF
{
	const r = R.kctf, c = chal(r, "pwn-easy"), b = box(r, "pwn-easy");
	check("kctf: the chroot stage is built, without the nsjail stage", /^FROM ubuntu:24\.04 as chroot\nRUN \/usr\/sbin\/userdel[\s\S]*\nFROM chroot\n$/.test(b?.build?.dockerfile ?? "") && !/nsjail/.test(b.build.dockerfile)
		&& JSON.stringify(b.build.context?.map((f) => f.path).sort()) === JSON.stringify(["chal", "flag"]), JSON.stringify(b?.build));
	check("kctf: socat on 1337 runs the challenge in its folder", JSON.stringify(b?.command) === JSON.stringify(["/usr/local/bin/socat", "TCP-LISTEN:1337,reuseaddr,fork", "EXEC:/home/user/chal,chdir=/home/user,stderr"]) && b.packages?.includes("socat"), JSON.stringify(b?.command));
	check("kctf: flag from challenge/flag, connection", c?.flags[0] === (await sha("CTF{kctf_flag}")) && c.connection === "nc pwn-easy 1337");
}
// compose
{
	const r = R.compose, web = box(r, "web"), db = box(r, "db");
	check("compose: networks with subnets", r.spec?.networks.some((n) => n.name === "front" && n.subnet === "172.20.0.0/24") && r.spec.networks.some((n) => n.name === "back"));
	check("compose: fixed address kept", web?.nics.find((n) => n.net === "front")?.ip === "172.20.0.10");
	check("compose: build -> a build, env, volume file", /^FROM nginx:alpine\nCOPY site/.test(web?.build?.dockerfile ?? "") && web.build.context?.some((f) => f.path === "site/index.html") && web.env?.DB_HOST === "db" && web.files?.some((f) => f.path === "/etc/app/config.ini"), JSON.stringify(web));
	check("compose: image service with env and memory", db?.image === "mariadb:11" && db.env?.MARIADB_ROOT_PASSWORD === "secret" && db.memoryMiB === 512);
	check("compose: no ctf section without challenges", !r.spec?.ctf);
}
// KYPO
{
	const r = R.kypo;
	check("kypo: networks and addresses", box(r, "server")?.nics[0].ip === "192.168.20.5" && box(r, "router")?.nics.length === 2 && r.spec.networks.find((n) => n.name === "client-switch")?.subnet === "192.168.30.0/24");
	check("kypo: kali host gets tools, no extra attacker", box(r, "client")?.packages?.includes("nmap") && !box(r, "attacker"), r.spec?.boxes.map((b) => b.name).join());
	check("kypo: training levels as chained challenges", chal(r, "Finding open ports")?.flags[0] === (await sha("23")) && JSON.stringify(chal(r, "Telnet")?.requires) === '["Finding open ports"]');
	check("kypo: info level in the description, variant answer noted", /Welcome/.test(r.spec?.ctf?.description ?? "") && r.notes.some((n) => /alice_flag/.test(n)) && r.notes.some((n) => /assessment/.test(n)));
	const a = r.spec?.ansible;
	check("kypo: provisioning/ as the Ansible project, KYPO's groups", a?.playbook === "playbook.yml" && a.files.some((f) => f.path === "roles/telnet/tasks/main.yml")
		&& JSON.stringify(a.groups) === JSON.stringify({ hosts: ["server", "client"], routers: ["router"], servers: ["server"] }), JSON.stringify(a));
	check("kypo: galaxy requirements noted", r.notes.some((n) => /requirements\.yml/.test(n) && /internet/.test(n)));
}
// Vagrant's Ansible provisioner
{
	const r = R.vagrantAnsible, a = r.spec?.ansible;
	check("vagrant ansible: playbook and files beside the Vagrantfile (not .vagrant/)", a?.playbook === "provisioning/site.yml" && a.files.some((f) => f.path === "provisioning/templates/motd.j2")
		&& !a.files.some((f) => /Vagrantfile|\.vagrant/.test(f.path)), JSON.stringify(a?.files?.map((f) => f.path)));
	check("vagrant ansible: groups, children, machine name kept as a group", JSON.stringify(a?.groups) === JSON.stringify({ web: ["web01"], webservers: ["web01"], dbs: ["db"], stack: ["webservers", "dbs"] }), JSON.stringify(a?.groups));
	check("vagrant ansible: extra vars typed, limit all means none", JSON.stringify(a?.vars) === JSON.stringify({ greeting: "hello", count: 3, enabled: true }) && a.limit == null, JSON.stringify(a));
	check("vagrant ansible: group vars noted", r.notes.some((n) => /dbs:vars/.test(n)));
	const targets = await page.evaluate(async (spec) => {
		const { targetsOf } = await import("/src/ansible.js");
		const { parseDocument } = await import("/vendor/deps/dist/deps.mjs");
		return [...targetsOf(spec, (x) => parseDocument(x).toJS())].sort();
	}, r.spec);
	check("vagrant ansible: the play's hosts (a children group) pick its boxes", JSON.stringify(targets) === JSON.stringify(["db", "web01"]), JSON.stringify(targets));
	// A per-machine provisioner without limit runs only on its machine.
	const r2 = await page.evaluate(async (files) => {
		const { importFiles } = await import("/src/import/index.js");
		const enc = new TextEncoder();
		return (await importFiles(new Map(Object.entries(files).map(([p, t]) => [p, enc.encode(t)])))).spec.ansible;
	}, { ...F.vagrantAnsible, Vagrantfile: F.vagrantAnsible.Vagrantfile.replace('ansible.limit = "all"\n', "") });
	check("vagrant ansible: a machine's provisioner is limited to that machine", r2?.limit === "db", JSON.stringify(r2?.limit));
}
// Vagrant
{
	const r = R.vagrant, t = box(r, "target");
	check("vagrant: machines, IPs, memory", t?.nics[0].ip === "192.168.56.20" && t.memoryMiB === 512 && box(r, "kali")?.nics[0].ip === "192.168.56.10", JSON.stringify(r.spec?.boxes));
	check("vagrant: shell provisioner -> startup script, apt -> Nix", /flag\{vagrant_pivot\}/.test(t?.init ?? "") && !/apt-get/.test(t.init) && t.packages?.includes("socat"), t?.init);
	check("vagrant: challenge.yml beside it", chal(r, "Pivot")?.flags.length === 1);
}
// containerlab
{
	const r = R.clab;
	check("containerlab: links as networks from exec addresses", box(r, "h1")?.nics[0].ip === "10.1.1.2" && box(r, "h2")?.nics[0].ip === "10.2.2.2" && box(r, "r1")?.nics.length === 2, JSON.stringify(r.spec?.boxes.map((b) => [b.name, b.nics])));
	check("containerlab: exec kept, image kept, NOS noted", /ip route add/.test(box(r, "h1")?.init ?? "") && box(r, "h2")?.image === "nginx:alpine" && r.notes.some((n) => /nokia_srlinux/.test(n)));
}
// CTFd export
{
	const r = R.export;
	check("export: challenges, requirements by id, case-insensitive", chal(r, "Next")?.requires?.[0] === "Intro" && chal(r, "Next").caseInsensitive && chal(r, "Next").flags[0] === (await sha("flag{next}")) && chal(r, "Next").points === 500 && r.spec.ctf.title === "Export CTF");
	check("export: upload handed out", box(r, "attacker")?.files?.some((f) => f.path === "/home/user/intro/notes.txt"));
}

// Archives through readPicked: a .zip (stored) and a .tar.gz of the kCTF challenge.
{
	const enc = (s) => Buffer.from(s, "utf8");
	const zip = (files) => {
		const parts = [], central = [];
		let off = 0;
		for (const [name, text] of Object.entries(files)) {
			const data = deflateRawSync(enc(text)), n = enc(name), raw = enc(text);
			const crc = 0; // not checked
			const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
			local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
			const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(8, 10);
			cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(raw.length, 24); cen.writeUInt16LE(n.length, 28); cen.writeUInt32LE((0o100755 << 16) >>> 0, 38); cen.writeUInt32LE(off, 42);
			parts.push(local, n, data); central.push(cen, n);
			off += 30 + n.length + data.length;
		}
		const cd = Buffer.concat(central);
		const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
		end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
		return Buffer.concat([...parts, cd, end]);
	};
	const tar = (files) => {
		const blocks = [];
		for (const [name, text] of Object.entries(files)) {
			const h = Buffer.alloc(512), d = enc(text);
			h.write(name, 0); h.write("0000755\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
			h.write(d.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
			h.write("        ", 148);
			let sum = 0; for (const b of h) sum += b;
			h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
			blocks.push(h, d, Buffer.alloc((512 - (d.length % 512)) % 512));
		}
		return Buffer.concat([...blocks, Buffer.alloc(1024)]);
	};
	const prefixed = Object.fromEntries(Object.entries(F.kctf).map(([p, t]) => [`pwn-easy/${p}`, t]));
	for (const [label, bytes, fname] of [["zip", zip(prefixed), "chal.zip"], ["tar.gz", gzipSync(tar(prefixed)), "chal.tar.gz"]]) {
		const r = await page.evaluate(async ({ b64, fname }) => {
			const { importFiles, readPicked } = await import("/src/import/index.js");
			const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
			const files = await readPicked([new File([bytes], fname)]);
			const out = await importFiles(files);
			return { paths: [...files.keys()].sort(), formats: out.formats, chal: out.spec.boxes.find((b) => b.name === "pwn-easy")?.build?.context?.find((f) => f.path === "chal") };
		}, { b64: bytes.toString("base64"), fname });
		check(`${label}: unpacked with its top folder dropped, imported`, r.paths.includes("challenge/Dockerfile") && r.formats.includes("kCTF") && r.chal?.mode === "755", JSON.stringify(r));
	}
}

// --- Settings: Import into the editor, and the CTF form -----------------
await page.click("#settings");
await page.click("dialog nav [data-section=config]");
await page.waitForSelector("dialog .cm-content");
await page.locator("dialog .configview input[type=file][multiple]").setInputFiles(Object.entries(F.ctfcli).map(([name, t]) => ({ name: name.split("/").pop(), mimeType: "text/plain", buffer: Buffer.from(t) })).filter((f) => f.name !== "app.py" || true).slice(0, 1));
await page.waitForSelector("dialog .imported");
check("Import… puts the result in the editor", /Login bypass/.test(await page.evaluate(() => window.webrange.settings.yaml)) && /CTFd/.test(await page.textContent("dialog .imported")));
await page.screenshot({ path: `${shots}ctf-import.png` });

const draftCtf = () => page.evaluate(() => structuredClone(window.webrange.settings.draft.ctf));
await page.click("dialog nav [data-section=ctf]");
const cf = (label) => page.locator(`dialog .ctfform .field:has(> span:text-is('${label}'))`);
check("CTF form shows the imported challenge", (await cf("Name").locator("input").inputValue()) === "Login bypass" && (await cf("Points").locator("input").inputValue()) === "200");
await page.click("dialog .ctfview .list button.add");
await cf("Name").locator("input").fill("Robots");
await cf("Name").locator("input").blur();
await cf("Category").locator("input").fill("web");
await cf("Category").locator("input").blur();
await cf("Points").locator("input").fill("75");
await cf("Points").locator("input").blur();
await cf("Description").locator("textarea").fill("Read robots.txt.");
await cf("Description").locator("textarea").blur();
await cf("Box").locator("select").selectOption("login-bypass");
await cf("Connection").locator("input").fill("http://login-bypass:5000/robots.txt");
await cf("Connection").locator("input").blur();
await cf("Flags").locator("input[aria-label='New flag']").fill("flag{r0b0ts}");
await cf("Flags").locator("button:has-text('Add flag')").click();
await cf("Flags").locator("input[type=checkbox]").first().check();
await cf("Flags").locator("input[aria-label='New flag']").fill("plain-answer");
await cf("Flags").locator("button:has-text('Add flag')").click();
await cf("Flags").locator("input[type=checkbox]").nth(1).check();
await cf("Hints").locator("button:has-text('Add hint')").click();
await cf("Hints").locator("textarea").fill("Crawlers.");
await cf("Hints").locator("textarea").blur();
await cf("Requires").locator("label:has-text('Login bypass') input").check();
let d = await draftCtf();
let rb = d.challenges.find((c) => c.name === "Robots");
check("CTF form: every challenge key edits the draft", rb && rb.category === "web" && rb.points === 75 && rb.description === "Read robots.txt." && rb.box === "login-bypass"
	&& rb.connection === "http://login-bypass:5000/robots.txt" && rb.flags[0] === (await sha("flag{r0b0ts}")) && rb.flags[1] === "plain-answer" && rb.caseInsensitive === true
	&& rb.hints[0] === "Crawlers." && rb.requires[0] === "Login bypass", JSON.stringify(rb));
await cf("Flags").locator(".flagrow:has-text('plain-answer') button:has-text('Hash')").click();
d = await draftCtf();
check("CTF form: Hash turns a plain flag into its hash (lowercase with any case)", d.challenges.find((c) => c.name === "Robots").flags[1] === (await sha("plain-answer")));
await page.locator("dialog .ctfview > .row input").fill("Imported CTF");
await page.locator("dialog .ctfview > .row input").blur();
await page.locator("dialog .ctfview > label.field textarea").fill("Good luck.");
await page.locator("dialog .ctfview > label.field textarea").blur();
d = await draftCtf();
check("CTF form: title and description", d.title === "Imported CTF" && d.description === "Good luck.");
await page.screenshot({ path: `${shots}ctf-settings.png` });
await page.click("dialog nav [data-section=config]");
const yaml = await page.evaluate(() => window.webrange.settings.yaml);
const parsed = await page.evaluate(async (t) => {
	const { parseConfig, sameSpec } = await import("/src/config.js");
	const r = parseConfig(t);
	return { problems: r.problems.map((p) => p.message), same: r.spec && sameSpec(r.spec, window.webrange.settings.draft) };
}, yaml);
check("CTF form edits land in the YAML exactly", parsed.same && !parsed.problems.length, parsed.problems.join("; "));
check("comments from the import survive form edits", /# Imported from CTFd/.test(yaml));
await page.click("dialog .configview button:has-text('Reference')");
const refKeys = await page.$$eval("dialog .reference .ref > code", (els) => els.map((e) => e.textContent.replace(/:$/, "")));
check("Reference lists the ctf keys", ["ctf", "challenges", "flags", "caseInsensitive", "requires", "hints", "connection"].every((k) => refKeys.includes(k)));
// Errors point at their line.
await page.evaluate((t) => window.webrange.settings.editor.setText(t, true), "v: 1\nboxes: []\nctf:\n  challenges:\n    - name: a\n      flags: [x]\n      requires: [nope]\n");
await page.waitForTimeout(200);
const prob = await page.evaluate(() => window.webrange.settings.parsed.problems.map((p) => [p.line, p.message]));
check("ctf problems are located", prob.some(([l, m]) => l === 7 && /requires unknown/.test(m)), JSON.stringify(prob));
await page.keyboard.press("Escape");
page.once("dialog", (dl) => dl.accept());
await page.evaluate(() => window.webrange.settings.dialog.close());

// --- Play: boot the imported Vagrant CTF, fetch the flag, submit it ------
const link = "#c=" + deflateRawSync(Buffer.from(R.vagrant.yaml)).toString("base64url");
await page.goto(`http://localhost:${port}/${link}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 240000 });
check("Challenges window open at start, button shows the score", await page.locator(".ctfwin").isVisible() && /0\/1 solved · 0\/100 pts/.test(await page.textContent("#ctf")));
const exec = (b, cmd) => page.evaluate(async ([b, cmd]) => {
	const r = await window.webrange.boxes.get(b).vm.exec("sh", ["-c", cmd], { user: "root" });
	return (r.stdout ?? "") + (r.stderr ?? "");
}, [b, cmd]);
let flag = "";
for (let i = 0; i < 30 && !/flag\{/.test(flag); i++) {
	flag = await exec("kali", "nc -w 3 target 4444 </dev/null 2>&1 || true");
	if (!/flag\{/.test(flag)) await page.waitForTimeout(2000);
}
flag = /flag\{[^}]*\}/.exec(flag)?.[0] ?? "";
check("flag fetched from target over the range network", flag === "flag{vagrant_pivot}", flag);
await page.click(".ctfwin .chead:has-text('Pivot')");
await page.fill(".ctfwin .submit input", "flag{wrong}");
await page.click(".ctfwin .submit button");
check("wrong flag rejected", /Not the flag/.test(await page.textContent(".ctfwin")));
await page.fill(".ctfwin .submit input", flag);
await page.keyboard.press("Enter");
check("right flag accepted", /Solved/.test(await page.textContent(".ctfwin")) && /1\/1 solved · 100\/100 pts/.test(await page.textContent("#ctf")));
await page.screenshot({ path: `${shots}ctf-solved.png` });
await page.reload();
await page.waitForSelector(".ctfwin");
check("progress kept across a reload", /1\/1 solved/.test(await page.textContent("#ctf")));

await browser.close();
console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
