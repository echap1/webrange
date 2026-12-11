// The range config: the range spec (range.js) written as a YAML file, so
// people can read it, comment it and edit every setting in one place.
// The YAML text itself, comments and all, is what rides in the link:
//
//   #c=<base64url(deflate-raw(YAML text))>
//
// or, when shorter, #x= (LZMA) or #z= (deflate), with binary files' bytes
// carried raw beside the YAML (encodeConfig).
//
// Links from before the YAML config (#r=, JSON) still open: they become a
// YAML file without comments.
//
// The YAML maps 1:1 onto the spec object, so new spec fields need only an
// entry in SCHEMA below (unknown keys warn; they never block Apply).
//
//   parseConfig(text)          -> { spec | null, problems: [{ message, severity, from, to, line }] }
//   configFromSpec(spec, text) -> YAML for `spec`, keeping `text`'s comments and layout where they still apply

import { parseDocument, isMap, isSeq, isScalar, isPair, Scalar, lzmaCompress, lzmaDecompress } from "../vendor/deps/dist/deps.mjs";
import { decodeRange, rangeProblems } from "./range.js";

export const DEFAULT_CONFIG = `# WebRange range config. Everything a range is: its networks, boxes,
# packages and startup scripts. The link carries this whole file,
# comments included, so notes you write here travel with the range.
v: 1

# Each network is one switched LAN. Boxes on it get their address by
# DHCP from the network's bridge, which takes the last usable address.
networks:
  - name: lan
    subnet: 10.10.0.0/24

boxes:
  - name: attacker
    distro: alpine
    arch: arm64         # or amd64: an x86-64 PC under QEMU (slower to boot and run)
    color: "#d9480f"    # quote colours: a bare # starts a comment
    # memoryMiB: 512    # guest RAM, 64-4096 MiB (default 256; Wireshark needs 1536)
    # Network interfaces (eth0, eth1, ...): up to 4, one per network.
    nics:
      - net: lan
        ip: 10.10.0.10
    # Nix packages, built for the box's arch: name, name@version or /nix/store/<hash>-name
    packages:
      - nmap
      - tcpdump
    # Runs as root once the network is up.
    init: echo 'attacker ready'

  - name: target
    distro: alpine
    # Or run a Docker/OCI image as the box: image: nginx:alpine
    color: "#1971c2"
    nics:
      - net: lan
        ip: 10.10.0.20
    # A toy web service on :80 (busybox nc, persistent with -lk -e).
    init: |
      cat > /usr/local/bin/hello-http <<'END'
      #!/bin/sh
      while IFS= read -r l && [ -n "$(printf %s "$l" | tr -d '\\r')" ]; do :; done
      printf 'HTTP/1.0 200 OK\\r\\nContent-Type: text/plain\\r\\n\\r\\nhello from target\\n'
      END
      chmod +x /usr/local/bin/hello-http
      nc -lk -p 80 -e /usr/local/bin/hello-http
`;

// --- Schema --------------------------------------------------------------

const str = { type: "string" };
const int = (min, max) => ({ type: "integer", min, max });
/** Known keys per object, with types. "of" is a list's item type; "map" an object's keys. */
export const SCHEMA = {
	type: "map",
	required: ["boxes"],
	map: {
		v: { type: "integer", min: 1, max: 1, doc: "Config version (1)." },
		networks: { type: "list", of: { type: "map", required: ["name", "subnet"], map: {
			name: { ...str, doc: "Lowercase letters, digits and dashes." },
			subnet: { ...str, doc: "IPv4 CIDR, /8 to /29, e.g. 10.10.0.0/24." },
			hostLan: { type: "lan", doc: "Every box on this network reaches your computer's LAN through the local helper (README: Host LAN): true for the networks your computer is on, or a list of CIDRs, e.g. [192.168.1.0/24]. The network's bridge acts as a NAT router to them. Needs the helper running; otherwise boxes get \"unreachable\"." },
		} } },
		helper: { ...str, pattern: /^wss?:\/\/\S+$/, hint: "a ws:// address like ws://127.0.0.1:7655", doc: "Where the local helper listens (default ws://127.0.0.1:7655). Only for hostLan and forwards; the helper is optional." },
		forwards: { type: "list", of: { type: "map", required: ["port", "box", "to"], map: {
			port: { ...int(1, 65535), doc: "Port on your computer: the helper listens on 127.0.0.1:port." },
			box: { ...str, doc: "The box connections come out of." },
			to: { type: "string", doc: "Where they go from that box: a port on the box itself (22), or host:port it can reach (10.10.0.30:80, db:5432)." },
		} }, doc: "Port forwards from your computer into the range, through the local helper: ssh -p 2222 localhost reaches a box's port 22. Only programs on your computer can use them." },
		ctf: { type: "map", map: {
			title: { ...str, doc: "The CTF's name, shown on the Challenges window." },
			description: { ...str, doc: "What the players are told before they start (use | for several lines)." },
			challenges: { type: "list", of: { type: "map", required: ["name"], map: {
				name: { ...str, doc: "The challenge's name (unique). requires: refers to it." },
				category: { ...str, doc: "A group for it, e.g. web, pwn, recon." },
				points: { ...int(0, 100000), doc: "What solving it scores (default 0)." },
				description: { ...str, doc: "The task, shown to players." },
				box: { ...str, doc: "The box it runs on: the Challenges window shows its address and opens a terminal or web browser there." },
				connection: { ...str, doc: "How to reach it, e.g. nc target 1337 or http://target/." },
				flags: { type: "list", of: str, doc: "Accepted answers: sha256:<hex> (the SHA-256 of the flag, so the link doesn't show it; Settings > CTF hashes a flag for you), regex:<pattern>, or the flag itself in plain text. Checked in the page: anyone who reads the boxes can still find them." },
				caseInsensitive: { type: "boolean", doc: "Accept any letter case (a sha256: flag is then the hash of the lowercase flag)." },
				hints: { type: "list", of: str, doc: "Hints the player can show one at a time." },
				requires: { type: "list", of: str, doc: "Challenges to solve before this one opens (by name)." },
			} }, doc: "The challenges, each with its flags." },
		}, doc: "Makes the range a CTF: a Challenges window lists the challenges and checks the flags players submit. Progress is kept in this browser." },
		readme: { ...str, doc: "Notes for whoever opens the range, shown in its README window (Markdown: headings, lists, code, links, and pictures by https address). Importing a challenge that has a README.md fills it in. Use | for several lines." },
		ansible: { type: "map", map: {
			playbook: { ...str, doc: "The playbook to run, a path among files (default: site.yml, playbook.yml or main.yml, else the first top-level .yml)." },
			files: { type: "list", of: { type: "map", required: ["path"], map: {
				path: { ...str, doc: "Where it goes in the project, relative: site.yml, roles/web/tasks/main.yml, group_vars/all.yml, templates/motd.j2, ansible.cfg." },
				content: { ...str, doc: "The file's text (use | for several lines)." },
				base64: { ...str, doc: "Instead of content: the file's bytes as base64, for binary files." },
				mode: { ...str, pattern: /^[0-7]{3,4}$/, hint: 'an octal mode like "644" or "0755"', doc: 'Permissions in octal (default 644), e.g. "755" for a script the play runs.' },
			} }, doc: "The Ansible project: the playbook and everything beside it (roles, templates, files, group_vars, host_vars, ansible.cfg). Each box it targets gets a copy in /etc/webrange/ansible." },
			groups: { type: "map", any: true, of: { type: "list", of: str }, doc: "Inventory groups, one name: [members] per line; members are boxes or other groups (which become children), e.g. web: [web1, web2]. Every network is a group too (dashes as _), and all and ungrouped are Ansible's own." },
			limit: { ...str, doc: "Only the boxes this host pattern names run the playbook (like ansible-playbook --limit), e.g. web or web:db or all:!attacker. Default: every box its plays target." },
			vars: { type: "map", any: true, raw: true, doc: "Extra vars (ansible-playbook -e), any YAML value, one name: value per line. They win over every other variable." },
		}, doc: "Ansible provisioning: each box the playbook's plays target runs its part at boot (ansible-playbook --limit <box>, connection local, as root), after packages and files, before the image's command and init. The inventory is the range: every box with its address (ansible_host), the groups below and a group per network. Ansible comes from Nix (the ansible package, about 140 MB to download once). Output: /var/log/webrange-ansible.log in the box." },
		boxes: { type: "list", of: { type: "map", required: ["name"], map: {
			name: { ...str, doc: "Hostname: lowercase letters, digits and dashes." },
			distro: { ...str, enum: ["alpine"], doc: "Base system (default alpine, the only one). Image boxes run their image on top of it." },
			image: { ...str, doc: "A container image to run as the box, e.g. nginx:alpine or ghcr.io/owner/name:tag (Docker Hub by default). Its command runs as the box's service; terminals open in it." },
			build: { type: "map", required: ["dockerfile"], map: {
				dockerfile: { ...str, doc: "The Dockerfile's text (use | for several lines). Every instruction works: multi-stage builds, ARG, COPY --from, ADD, heredocs. RUN steps run in a builder box and reach the internet through the site's build egress." },
				context: { type: "list", of: { type: "map", required: ["path"], map: {
					path: { ...str, doc: "Its path in the build context, relative, e.g. app.py or src/main.c (what COPY and ADD name)." },
					content: { ...str, doc: "The file's text (use | for several lines)." },
					base64: { ...str, doc: "Instead of content: the file's bytes as base64, for binary files." },
					mode: { ...str, pattern: /^[0-7]{3,4}$/, hint: 'an octal mode like "644" or "0755"', doc: 'Permissions in octal (default 644), e.g. "755" for a script COPY should keep executable.' },
				} }, doc: "The build context: the files COPY and ADD take. They travel in the link, so keep them small." },
				args: { type: "map", any: true, doc: "Build args (like docker build --build-arg), one NAME: value per line, for the Dockerfile's ARGs." },
				target: { ...str, doc: "The stage to build (like --target); default the last." },
			}, doc: "Instead of image: build the box's image from a Dockerfile, in the page. Each step's result is cached in this browser like pulled layers, so the build runs once and a changed step reruns only from there. Its command, user and environment are the box's service, as with image:." },
			arch: { ...str, enum: ["arm64", "amd64", "aarch64", "x86_64", "x86"], doc: "CPU: arm64 (default; also aarch64: unkernel, boots in seconds) or amd64 (also x86_64, x86: an x86-64 PC under QEMU, slower, runs x86 binaries). GUI apps need arm64. An image box without arch whose image is x86-64 only (or platform: amd64) gets amd64: it boots a minute or two later than arm64 but runs the image's programs several times faster than qemu-user; set arch: arm64 to use qemu-user instead." },
			env: { type: "map", any: true, doc: "Image boxes: environment for the image's command, terminals and init (like docker run -e), one NAME: value per line, e.g. MARIADB_ROOT_PASSWORD: secret. Wins over the image's own." },
			command: { type: "args", doc: "Image boxes: the command instead of the image's CMD (its ENTRYPOINT stays): a list of arguments, e.g. [nginx, -g, daemon off;], or a string run with sh -c." },
			platform: { ...str, pattern: /^(linux\/)?[a-z0-9]+(\/v[0-9]+)?$/, hint: "a platform like amd64, arm64 or linux/arm/v7", doc: "Image boxes: which image of a multi-platform image to run, e.g. amd64, arm64 or linux/arm/v7 (default: the box's arch). One the box's CPU can't run natively runs through qemu-user (but amd64 on a box without arch makes it an amd64 box)." },
			color: { ...str, pattern: /^#[0-9a-fA-F]{6}$/, hint: 'a quoted #rrggbb colour, like "#1971c2"', doc: "Window and label colour." },
			memoryMiB: { ...int(64, 4096), doc: "Guest RAM in MiB, 64–4096 (default 256). GUI apps such as Wireshark need 1536." },
			nics: { type: "list", of: { type: "map", required: ["net", "ip"], map: {
				net: { ...str, doc: "Network name." },
				ip: { ...str, doc: "Fixed IPv4 address on that network." },
			} }, doc: "Network interfaces (eth0, eth1, …), one per network." },
			router: { type: "boolean", doc: "Forward between its networks (default: true with 2+ nics)." },
			packages: { type: "list", of: str, doc: "Nix packages for the box's arch: name, name@version or /nix/store/<hash>-name. GUI programs among them (arm64 boxes) open as windows on the page, with Vulkan where the browser has WebGPU; X11 programs also need xwayland-satellite." },
			files: { type: "list", of: { type: "map", required: ["path"], map: {
				path: { ...str, doc: "Where it goes: an absolute path, e.g. /etc/motd. Missing directories are made; an existing file is replaced." },
				content: { ...str, doc: "The file's text (use | for several lines). Empty if neither this nor base64 is given." },
				base64: { ...str, doc: "Instead of content: the file's bytes as base64, for binary files (line breaks are ignored)." },
				url: { ...str, doc: "Instead of content: a web address (http or https) to download the file from when the box boots, so big files stay out of the range link. The page fetches it, so the server must allow that (CORS), as GitHub's raw files and releases do." },
				mode: { ...str, pattern: /^[0-7]{3,4}$/, hint: 'an octal mode like "644" or "0755"', doc: 'Permissions in octal, e.g. "755" for a script (default 644). Quote it: YAML reads 0755 as a number.' },
				owner: { ...str, doc: "user or user:group (names or numbers, looked up in the box's own /etc/passwd, the image's for image boxes; default root). user alone takes the user's group." },
			} }, doc: "Files written into the box at boot (inside the image, for image boxes), after packages are linked and before the image's command and init run. They travel in the link, so keep them small." },
			hostLan: { type: "lan", doc: "This box reaches your computer's LAN through the local helper: true, false (off even if its network has it) or a list of CIDRs. Wins over its networks' hostLan." },
			init: { ...str, doc: "Shell script run as root once the network is up, after packages are linked (inside the image, for image boxes). Use | for several lines." },
		} } },
	},
};

/**
 * Ready-made boxes for the config reference, one per feature. Each is a
 * `boxes:` list item (indented to paste under boxes:).
 */
export const EXAMPLES = [
	{ title: "Container image", doc: "Runs a Docker/OCI image as the box, with its own command and environment.", yaml: `  - name: db
    image: mariadb:11
    env:
      MARIADB_ROOT_PASSWORD: secret
    memoryMiB: 512
    nics:
      - net: lan
        ip: 10.10.0.30` },
	{ title: "Image command", doc: "Replaces the image's CMD: a list of arguments, or one string for sh -c.", yaml: `  - name: web
    image: nginx:alpine
    command: [nginx, -g, daemon off;]
    # command: "nginx -g 'daemon off;'"   # same, through sh -c` },
	{ title: "Dockerfile build", doc: "Builds the box's image from a Dockerfile (RUN steps can download), cached step by step in this browser, then runs it like image:.", yaml: `  - name: app
    build:
      dockerfile: |
        FROM python:3.12-alpine
        RUN pip install flask
        COPY app.py /app/
        WORKDIR /app
        CMD ["python", "app.py"]
      context:
        - path: app.py
          content: |
            from flask import Flask
            app = Flask(__name__)
            @app.get("/")
            def hi():
                return "hello from a built image\\n"
            app.run(host="0.0.0.0", port=80)
    memoryMiB: 512
    nics:
      - net: lan
        ip: 10.10.0.40` },
	{ title: "x86-64 box", doc: "An emulated PC (QEMU) for x86-only programs. platform: picks an image's x86 build on an arm64 box instead.", yaml: `  - name: legacy
    arch: amd64
    packages:
      - nmap` },
	{ title: "GUI apps", doc: "Run wireshark (or sudo -i, then wireshark, for live capture) in the box's terminal; it opens as a window.", yaml: `  - name: analyst
    memoryMiB: 1536          # Wireshark needs it
    packages:
      - wireshark
      - xterm
      - xwayland-satellite   # only for X11 apps such as xterm` },
	{ title: "Files", doc: "Files written at boot, before init: text with content:, binary bytes with base64:, or url: https://... to download a big one at boot. mode and owner are optional.", yaml: `  - name: files
    files:
      - path: /etc/motd
        content: |
          Authorised users only.
      - path: /home/user/bin/hello
        mode: "755"
        owner: user
        content: |
          #!/bin/sh
          echo hello from $(hostname)
      - path: /opt/blob.bin
        base64: AAEC/w==
    init: /home/user/bin/hello > /tmp/hello.txt` },
	{ title: "Host LAN", doc: "With the local helper running on your computer (nix run github:echap1/webrange#helper), this box reaches your real LAN, e.g. ssh 192.168.1.20. Set hostLan: on a network instead for all its boxes. Forwards (top level, not under boxes:) go the other way: forwards: [{ port: 2222, box: scanner, to: 22 }] makes ssh -p 2222 localhost reach this box.", yaml: `  - name: scanner
    hostLan: true            # or a list: [192.168.1.0/24, 10.0.0.5]
    packages:
      - nmap` },
	{ title: "Router", doc: "A box on two networks forwards between them; router: false makes it a plain jump host.", yaml: `  - name: gw
    nics:
      - net: dmz
        ip: 10.0.1.1
      - net: internal
        ip: 10.0.2.1
    # router: false` },
];

// --- Parse and check -----------------------------------------------------

/**
 * Parse config text into a spec and every problem with it, located in the
 * text. `spec` is null when the text isn't a usable config (syntax errors,
 * wrong types); otherwise it may still have semantic errors (rangeProblems).
 */
export function parseConfig(text) {
	const doc = parseDocument(text, { prettyErrors: false, uniqueKeys: true });
	const lines = lineStarts(text);
	const problems = [];
	const add = (severity, message, range) => {
		const [from, to] = range ?? [0, 0];
		problems.push({ severity, message, from, to: Math.max(to, from), line: lineOf(lines, from) });
	};
	for (const e of doc.errors) add("error", e.message.split("\n")[0], e.pos);
	for (const w of doc.warnings) add("warning", w.message.split("\n")[0], w.pos);
	if (doc.errors.length) return { spec: null, problems: sorted(problems), doc };

	let structural = false;
	const err = (message, node) => { structural = true; add("error", message, span(node)); };
	const check = (node, schema, path, keyNode = null) => {
		const where = path || "the config";
		if (node == null || (isScalar(node) && node.value == null)) {
			if (schema.type === "list" && path) return; // `packages:` with nothing after it: an empty list
			return err(`${where}: missing a value${schema.hint ? ` (expected ${schema.hint})` : ""}`, keyNode ?? node);
		}
		switch (schema.type) {
			case "map": {
				if (!isMap(node)) return err(`${where}: expected a mapping (key: value lines)`, node);
				if (schema.any) {
					// Free-form keys (env: every value a scalar; ansible groups: each value as `of`; ansible vars: anything).
					if (schema.raw) return;
					for (const pair of node.items) {
						if (schema.of) check(pair.value, schema.of, `${where}.${pair.key?.value}`, pair.key);
						else if (!isScalar(pair.value)) err(`${where}.${pair.key?.value}: expected a single value`, pair.value ?? pair.key);
					}
					return;
				}
				const seen = new Set();
				for (const pair of node.items) {
					const key = isScalar(pair.key) ? String(pair.key.value) : null;
					seen.add(key);
					const sub = schema.map[key];
					if (!sub) {
						const near = closest(key, Object.keys(schema.map));
						add("warning", `${path ? path + "." : ""}${key}: unknown setting, ignored${near ? ` (did you mean ${near}?)` : ""}`, span(pair.key));
						continue;
					}
					check(pair.value, sub, path ? `${path}.${key}` : key, pair.key);
				}
				for (const r of schema.required ?? []) if (!seen.has(r)) err(`${where}: needs ${r}`, isPair(node) ? node.key : node);
				return;
			}
			case "lan": {
				// true / false, or a list of CIDRs (hostLan).
				if (isScalar(node) && typeof node.value === "boolean") return;
				if (!isSeq(node) || !node.items.every((i) => isScalar(i))) return err(`${where}: expected true, false or a list of CIDRs`, node);
				return;
			}
			case "args": {
				// A string, or a list of strings (an image box's command).
				if (isScalar(node)) return;
				if (!isSeq(node) || !node.items.every((i) => isScalar(i))) return err(`${where}: expected a string or a list of arguments`, node);
				return;
			}
			case "list": {
				if (!isSeq(node)) return err(`${where}: expected a list (lines starting with "- ")`, node);
				node.items.forEach((item, i) => check(item, schema.of, `${path}[${i}]`));
				return;
			}
			default: {
				if (!isScalar(node)) return err(`${where}: expected ${schema.hint ?? `a ${schema.type}`}`, node);
				const v = node.value;
				const ok = schema.type === "string" ? typeof v === "string" || typeof v === "number"
					: schema.type === "integer" ? Number.isInteger(v)
					: schema.type === "boolean" ? typeof v === "boolean" : true;
				if (!ok) return err(`${where}: expected ${schema.hint ?? `a ${schema.type}`}, got ${JSON.stringify(v)}`, node);
				if (schema.type === "integer" && (v < schema.min || v > schema.max))
					return err(`${where}: must be ${schema.min === schema.max ? schema.min : `${schema.min}–${schema.max}`}`, node);
				if (schema.enum && !schema.enum.includes(String(v))) return err(`${where}: must be one of ${schema.enum.join(", ")}`, node);
				if (schema.pattern && !schema.pattern.test(String(v))) return err(`${where}: expected ${schema.hint}`, node);
			}
		}
	};
	check(doc.contents, SCHEMA, "");
	if (structural) return { spec: null, problems: sorted(problems), doc };

	const spec = toSpec(doc.toJS());
	for (const message of rangeProblems(spec)) add("error", message, locate(doc, spec, message));
	return { spec, problems: sorted(problems), doc };
}

/** The YAML's plain object as a spec: defaults filled, scalars as strings, empties dropped, unknown keys dropped. */
function toSpec(js) {
	const pick = (obj, schema) => {
		const out = {};
		for (const [k, sub] of Object.entries(schema.map)) {
			let v = obj?.[k];
			if (v == null) continue;
			if (sub.type === "string") v = String(v);
			else if (sub.type === "map" && sub.any && sub.raw) v = { ...v };
			else if (sub.type === "map" && sub.any && sub.of) v = Object.fromEntries(Object.entries(v).map(([a, b]) => [a, (b ?? []).map(String)]));
			else if (sub.type === "map" && sub.any) v = Object.fromEntries(Object.entries(v).map(([a, b]) => [a, String(b ?? "")]));
			else if (sub.type === "args") v = Array.isArray(v) ? v.map(String) : String(v);
			else if (sub.type === "lan") v = Array.isArray(v) ? v.map(String) : v;
			else if (sub.type === "list") v = v.map((x) => (sub.of.type === "map" ? pick(x, sub.of) : String(x)));
			else if (sub.type === "map") v = pick(v, sub);
			out[k] = v;
		}
		return out;
	};
	const spec = pick(js, SCHEMA);
	return { v: 1, networks: [], ...spec, boxes: spec.boxes ?? [] };
}

/** Best guess at where a rangeProblems() message points: the box/network it names, or an address in it. */
function locate(doc, spec, message) {
	const seqItems = (key) => {
		const seq = doc.get(key, true);
		return isSeq(seq) ? seq.items : [];
	};
	const named = (key, name, last = false) => {
		const items = seqItems(key).filter((n) => isMap(n) && n.get("name") === name);
		const n = last ? items.at(-1) : items[0];
		return n && (n.get("name", true) ?? n);
	};
	let m;
	if (/^ansible\b/.test(message)) {
		const ans = doc.get("ansible", true);
		if (!isMap(ans)) return span(ans ?? doc.contents);
		if ((m = /^ansible file ("(?:[^"\\]|\\.)*")/.exec(message))) {
			const path = JSON.parse(m[1]);
			const files = ans.get("files", true);
			const f = (isSeq(files) ? files.items : []).filter((x) => isMap(x) && String(x.get("path") ?? "") === path).at(/twice/.test(message) ? -1 : 0);
			if (f) return span(f.get(/mode/.test(message) ? "mode" : "path", true) ?? f);
		}
		if ((m = /^ansible group (\S+?):/.exec(message))) {
			const g = ans.get("groups", true);
			const pair = isMap(g) ? g.items.find((p) => String(p.key?.value) === m[1]) : null;
			if (pair) return span(/no box or group/.test(message) ? pair.value : pair.key);
		}
		if (/^ansible var/.test(message)) return span(ans.get("vars", true) ?? ans);
		return span(ans.get(/playbook/.test(message) && ans.get("playbook", true) ? "playbook" : "files", true) ?? ans);
	}
	if ((m = /^two (boxes|networks) are named (\S+)/.exec(message))) return span(named(m[1], m[2], true));
	if ((m = /^(\d+\.\d+\.\d+\.\d+) is used twice on (\S+)/.exec(message))) {
		const ips = [];
		for (const b of seqItems("boxes")) for (const nic of isMap(b) && isSeq(b.get("nics", true)) ? b.get("nics", true).items : [])
			if (isMap(nic) && nic.get("ip") === m[1] && nic.get("net") === m[2]) ips.push(nic.get("ip", true));
		return span(ips.at(-1));
	}
	if ((m = /^network (\S+?):? /.exec(message))) {
		const n = named("networks", m[1]);
		const parent = seqItems("networks").find((x) => isMap(x) && x.get("name") === m[1]);
		if (/subnet/.test(message) && parent?.get("subnet", true)) return span(parent.get("subnet", true));
		return span(n);
	}
	if ((m = /^forward (\S+?):/.exec(message))) {
		const f = seqItems("forwards").find((x) => isMap(x) && String(x.get("port")) === m[1]);
		if (f) {
			const k = /unknown box/.test(message) ? "box" : /^forward \S+: to /.test(message) ? "to" : "port";
			return span(f.get(k, true) ?? f);
		}
	}
	if ((m = /^(?:two challenges are named|challenge) ("(?:[^"\\]|\\.)*")/.exec(message))) {
		const ctf = doc.get("ctf", true);
		const list = isMap(ctf) && isSeq(ctf.get("challenges", true)) ? ctf.get("challenges", true).items : [];
		const name = JSON.parse(m[1]);
		const items = list.filter((x) => isMap(x) && String(x.get("name") ?? "") === name);
		const c = /^two/.test(message) ? items.at(-1) : items[0];
		if (c) {
			const k = /requires/.test(message) ? "requires" : /flag/.test(message) ? "flags" : /box/.test(message) ? "box" : /points/.test(message) ? "points" : "name";
			return span(c.get(k, true) ?? c.get("name", true) ?? c);
		}
		return span(ctf);
	}
	if ((m = /^(box|network) name "(.*?)"/.exec(message))) return span(named(m[1] === "box" ? "boxes" : "networks", JSON.parse(`"${m[2]}"`)));
	for (const b of seqItems("boxes")) {
		if (!isMap(b) || !message.startsWith(`${b.get("name")}:`)) continue;
		// Point at the setting the message talks about, if we can tell.
		if ((m = /: file ("(?:[^"\\]|\\.)*")/.exec(message))) {
			const path = JSON.parse(m[1]);
			const files = b.get("files", true);
			const f = (isSeq(files) ? files.items : []).filter((x) => isMap(x) && String(x.get("path") ?? "") === path).at(/twice/.test(message) ? -1 : 0);
			if (f) {
				const k = /base64/.test(message) ? "base64" : /mode/.test(message) ? "mode" : /owner/.test(message) ? "owner" : "path";
				return span(f.get(k, true) ?? f.get("path", true) ?? f);
			}
		}
		const nics = b.get("nics", true);
		for (const nic of isSeq(nics) ? nics.items : []) {
			if (!isMap(nic)) continue;
			const ip = nic.get("ip"), net = nic.get("net");
			if (ip && message.includes(String(ip))) return span(nic.get("ip", true));
			if (net && message.includes(`network ${net}`)) return span(nic.get("net", true));
		}
		for (const key of Object.keys(SCHEMA.map.boxes.of.map)) if (message.toLowerCase().includes(key.toLowerCase()) && b.get(key, true)) return span(b.get(key, true));
		return span(b.get("name", true) ?? b);
	}
	return [0, 0];
}

// --- Spec -> YAML, keeping comments --------------------------------------

/**
 * YAML text for `spec`. With `base` (current config text), edits it in
 * place: values that changed are replaced, list items are matched by name,
 * and comments, key order and quoting of everything else are kept. When
 * `base` doesn't parse, starts fresh.
 */
export function configFromSpec(spec, base = null) {
	if (base != null) {
		const cur = parseConfig(base).spec;
		if (cur && sameSpec(cur, spec)) return base;
	}
	let doc = base != null ? parseDocument(base) : null;
	if (!doc || doc.errors.length || !isMap(doc.contents)) {
		doc = parseDocument("v: 1\n");
		doc.commentBefore = " WebRange range config (see Settings > Config file).";
	}
	const clean = JSON.parse(JSON.stringify(spec)); // drops undefined
	doc.contents = merge(doc, doc.contents, clean);
	return doc.toString({ lineWidth: 0, indentSeq: true });
}

function merge(doc, node, value) {
	if (Array.isArray(value)) {
		if (!isSeq(node)) return create(doc, value);
		const old = [...node.items];
		const key = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v.name ?? v.net ?? v.path ?? v.port ?? null : null);
		const nodeKey = (n) => (isMap(n) ? n.get("name") ?? n.get("net") ?? n.get("path") ?? n.get("port") ?? null : isScalar(n) ? n.value : null);
		const claimed = new Set();
		const pickFor = (v, i) => {
			const k = key(v) ?? (typeof v !== "object" ? v : null);
			let j = k != null ? old.findIndex((n, j) => !claimed.has(j) && nodeKey(n) === k) : -1;
			// A renamed item keeps its node (and comments) if its slot is free.
			if (j < 0 && i < old.length && !claimed.has(i) && (typeof v === "object") && !value.some((x) => key(x) != null && key(x) === nodeKey(old[i]))) j = i;
			if (j >= 0) claimed.add(j);
			return j;
		};
		const spaced = old.length > 1 && old.slice(1).every((n) => n.spaceBefore);
		node.items = value.map((v, i) => {
			const j = pickFor(v, i);
			if (j >= 0) return merge(doc, old[j], v);
			const n = create(doc, v);
			if (spaced && i > 0) n.spaceBefore = true;
			return n;
		});
		if (node.items[0]) node.items[0].spaceBefore = old[0]?.spaceBefore;
		return node;
	}
	if (value && typeof value === "object") {
		if (!isMap(node)) return create(doc, value);
		for (const pair of [...node.items]) {
			const k = isScalar(pair.key) ? pair.key.value : pair.key;
			if (!(k in value)) node.items.splice(node.items.indexOf(pair), 1);
		}
		for (const [k, v] of Object.entries(value)) {
			const pair = node.items.find((p) => isScalar(p.key) && p.key.value === k);
			if (pair) pair.value = merge(doc, pair.value, v);
			else node.add(doc.createPair(k, create(doc, v)));
		}
		return node;
	}
	if (isScalar(node) && scalarEq(node.value, value)) return node;
	if (isScalar(node)) {
		node.value = value;
		node.type = styleFor(value, node.type);
		return node;
	}
	return create(doc, value);
}

/** Same spec, ignoring key order. */
export function sameSpec(a, b) {
	const norm = (o) => (Array.isArray(o) ? o.map(norm) : o && typeof o === "object"
		? Object.fromEntries(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, norm(o[k])])) : o);
	return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

const scalarEq = (a, b) => a === b || (a != null && b != null && String(a) === String(b) && typeof b === "string");

function styleFor(v, old) {
	if (typeof v !== "string") return undefined;
	if (v.includes("\n")) return Scalar.BLOCK_LITERAL;
	return old === Scalar.BLOCK_LITERAL || old === Scalar.BLOCK_FOLDED ? undefined : old;
}

function create(doc, value) {
	const node = doc.createNode(value);
	const style = (n) => {
		if (isScalar(n)) n.type = styleFor(n.value, n.type);
		else if (isMap(n)) n.items.forEach((p) => style(p.value));
		else if (isSeq(n)) n.items.forEach(style);
	};
	style(node);
	return node;
}

// --- Link ----------------------------------------------------------------

const b64url = {
	enc: (bytes) => {
		let s = "";
		for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	},
	dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
};
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

/**
 * The link for a config text, to put after the # of the range link: the
 * shortest of
 *
 *   x=<base64url(lzma(container))>
 *   z=<base64url(deflate-raw(container))>
 *   c=<base64url(deflate-raw(YAML))>
 *
 * The container carries binary files' bytes raw instead of as base64 in
 * the YAML (base64 hides byte patterns from a compressor). LZMA (lzma1, the
 * .lzma format xz and 7-Zip read) wins on anything big, binaries above
 * all; deflate's smaller header wins on short configs. Whichever it is, the
 * link opens to exactly this text: a base64 block is taken out only when
 * it can be written back character for character (linkBlobs).
 *
 * Container: version byte 1, then varint-length-prefixed parts: the YAML
 * (UTF-8) with each taken-out block replaced by U+E000, a JSON array of
 * how to write each block back, then each block's bytes.
 */
export async function encodeConfig(text) {
	const links = ["c=" + b64url.enc(await pipe(new TextEncoder().encode(text), new CompressionStream("deflate-raw")))];
	const blobs = linkBlobs(text);
	let rest = "", at = 0;
	for (const b of blobs) (rest += text.slice(at, b.from) + BLOB), (at = b.to);
	rest += text.slice(at);
	const packed = container([new TextEncoder().encode(rest), new TextEncoder().encode(JSON.stringify(blobs.map((b) => b.how))), ...blobs.map((b) => b.bytes)]);
	if (blobs.length) links.push("z=" + b64url.enc(await pipe(packed, new CompressionStream("deflate-raw"))));
	links.push("x=" + b64url.enc(await lzmaCompress(packed, { level: 9, niceLen: 273, onProgressAsync: yieldNow })));
	return links.reduce((a, b) => (b.length < a.length ? b : a));
}

/** Link payloads decompress to at most this much (a hostile link can't eat the tab's memory). */
const MAX_LINK_BYTES = 64 << 20;
const yieldNow = () => new Promise((r) => setTimeout(r, 0));

/** The config text in a link fragment (#x=, #z=, #c=, or an older JSON #r= link converted), or null if it has none. */
export async function decodeConfig(fragment) {
	const packed = /(?:^#?|&)([xz])=([A-Za-z0-9_-]+)/.exec(fragment ?? "");
	if (packed) {
		const bytes = b64url.dec(packed[2]);
		const raw = packed[1] === "x"
			? await lzmaDecompress(bytes, { maxOutputLength: MAX_LINK_BYTES, memoryLimitKb: MAX_LINK_BYTES >> 10 })
			: await pipe(bytes, new DecompressionStream("deflate-raw"));
		const [rest, how, ...blobs] = uncontainer(raw);
		const hows = JSON.parse(new TextDecoder().decode(how));
		let i = 0;
		return new TextDecoder().decode(rest).replace(new RegExp(BLOB, "g"), () => writeBlob(blobs[i], hows[i++]));
	}
	const m = /(?:^#?|&)c=([A-Za-z0-9_-]+)/.exec(fragment ?? "");
	if (m) return new TextDecoder().decode(await pipe(b64url.dec(m[1]), new DecompressionStream("deflate-raw")));
	const spec = await decodeRange(fragment);
	return spec ? configFromSpec(spec) : null;
}

/** Stands for a taken-out base64 block in an x= or z= link's YAML (a private-use character). */
const BLOB = "\uE000";

/**
 * The files' base64 values in `text` that can be carried as raw bytes:
 * [{ from, to, bytes, how }] in text order, where writeBlob(bytes, how) is
 * exactly text.slice(from, to). None when the text already has BLOB in it.
 */
function linkBlobs(text) {
	if (text.includes(BLOB)) return [];
	const doc = parseDocument(text);
	if (doc.errors.length) return [];
	const out = [];
	const boxes = doc.get("boxes", true);
	const ans = doc.get("ansible", true);
	for (const box of [...(isSeq(boxes) ? boxes.items : []), ans]) {
		const files = isMap(box) ? box.get("files", true) : null;
		for (const f of isSeq(files) ? files.items : []) {
			const node = isMap(f) ? f.get("base64", true) : null;
			if (!isScalar(node) || typeof node.value !== "string" || !node.range) continue;
			const [from, to] = node.range;
			const src = text.slice(from, to);
			let bytes;
			try {
				bytes = Uint8Array.from(atob(node.value.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
			} catch {
				continue;
			}
			const how = blobHow(src);
			if (how && writeBlob(bytes, how) === src) out.push({ from, to, bytes, how });
		}
	}
	return out.sort((a, b) => a.from - b.from);
}

/**
 * How a base64 value is laid out in the YAML: one plain line ([0]), or a
 * block scalar ([header, indent, width, nl]: its "|" or "|-" line, the
 * lines' indent and length, and whether a newline ends it).
 */
function blobHow(src) {
	if (!src.includes("\n")) return /^[A-Za-z0-9+/=]+$/.test(src) ? [0] : null;
	// A block scalar's range takes in the newline after it, except at the end of the file.
	const nl = src.endsWith("\n") ? 1 : 0;
	const [header, ...lines] = src.slice(0, src.length - nl).split("\n");
	if (!/^\|[-+]?$/.test(header) || !lines.length) return null;
	const indent = /^ */.exec(lines[0])[0].length;
	return [header, indent, lines[0].length - indent, nl];
}

function writeBlob(bytes, how) {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	const b64 = btoa(s);
	if (how[0] === 0) return b64;
	const [header, indent, width, nl] = how;
	const pad = " ".repeat(indent);
	const lines = [];
	for (let i = 0; i < b64.length; i += width) lines.push(pad + b64.slice(i, i + width));
	return [header, ...lines].join("\n") + (nl ? "\n" : "");
}

/** Parts as one byte string: a version byte (1), then each part with a varint length before it. */
function container(parts) {
	const chunks = [Uint8Array.of(1)];
	for (const p of parts) {
		const len = [];
		let n = p.length;
		for (; n >= 128; n = Math.floor(n / 128)) len.push((n & 127) | 128);
		len.push(n);
		chunks.push(Uint8Array.from(len), p);
	}
	const buf = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
	let o = 0;
	for (const c of chunks) (buf.set(c, o), (o += c.length));
	return buf;
}

function uncontainer(buf) {
	if (buf[0] !== 1) throw new Error("unknown range link format");
	const parts = [];
	for (let o = 1; o < buf.length; ) {
		let n = 0, shift = 1;
		for (;;) {
			const b = buf[o++];
			n += (b & 127) * shift;
			if (b < 128) break;
			shift *= 128;
		}
		parts.push(buf.subarray(o, o + n));
		o += n;
	}
	return parts;
}

// --- Helpers -------------------------------------------------------------

const span = (node) => (node?.range ? [node.range[0], node.range[1]] : [0, 0]);
const sorted = (ps) => ps.sort((a, b) => (a.severity === b.severity ? a.from - b.from : a.severity === "error" ? -1 : 1));

function lineStarts(text) {
	const out = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === "\n") out.push(i + 1);
	return out;
}
function lineOf(starts, pos) {
	let lo = 0, hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= pos) lo = mid;
		else hi = mid - 1;
	}
	return lo + 1;
}

/** The candidate within edit distance 2 of `word`, if any (typo hints). */
function closest(word, candidates) {
	if (!word) return null;
	let best = null, bestD = 3;
	for (const c of candidates) {
		const d = editDistance(word.toLowerCase(), c.toLowerCase());
		if (d < bestD) (best = c), (bestD = d);
	}
	return best;
}
function editDistance(a, b) {
	const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		let prev = dp[0];
		dp[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const tmp = dp[j];
			dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
			prev = tmp;
		}
	}
	return dp[b.length];
}
