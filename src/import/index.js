// Importing other CTF and cyber range formats as a WebRange config.
//
//   importFiles(files: Map<path, bytes>, { link }) -> { yaml, spec, notes, formats }
//
// A README beside the challenge becomes the range's `readme:` (the README
// window); `link(path, image)` gives a URL for a file of the import (its
// raw GitHub address), so the README's relative pictures and links still work.
//
// Formats, found by file name and content anywhere in what was picked (a
// folder or archive can hold many challenges; they become one range):
//
//   CTFd / ctfcli      challenge.yml (flags, hints, requirements, files, image or Dockerfile)
//   CTFd export        the admin export .zip (db/challenges.json, flags, hints, files)
//   rCDS (redpwn)      challenge.yaml with containers / expose / provide
//   OpenChallSpec      challenge.yml with spec: 0.0.1
//   kCTF (Google)      challenge.yaml (kind: Challenge) + challenge/Dockerfile and flag
//   docker-compose     docker-compose.yml / compose.yaml: services, networks, addresses
//   KYPO / CyberRangeCZ  topology.yml (hosts, routers, networks, mappings) + training.json levels
//   Vagrant            Vagrantfile: machines, private_network IPs, memory, shell provisioners
//   containerlab       *.clab.yml: linux nodes, links, exec commands
//   WebRange           a WebRange config (boxes:) is opened as it is
//
// Services with a Dockerfile become boxes that build it (`build:`, built in
// the page; jail images are translated instead, dockerfile.js), flags are
// stored hashed, and an attacker box is added for the player.
// What doesn't carry over is listed in `notes`, which also head the YAML.

import { parseDocument } from "../../vendor/deps/dist/deps.mjs";
import { configFromSpec } from "../config.js";
import { ATTACKER_PACKAGES, RangeBuilder, asText, slug } from "./build.js";
import { buildFor, jailCommand, jailOf, jailTranslates, parseStages, startup, translateDockerfile, unjailedDockerfile } from "./dockerfile.js";
import { splitArgs, joinArgs } from "../range.js";
import { absoluteLinks } from "../ui/markdown.js";

export { readPicked } from "./archive.js";

const yamlOf = (bytes) => {
	const doc = parseDocument(new TextDecoder().decode(bytes), { merge: true, uniqueKeys: false });
	if (doc.errors.length) throw new Error(doc.errors[0].message.split("\n")[0]);
	return doc.toJS({ maxAliasCount: 1000 });
};
const base = (p) => p.split("/").pop();
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const join = (...ps) => ps.filter((p) => p && p !== ".").join("/").replace(/\/\.\//g, "/").replace(/^\.\//, "");
const norm = (p) => {
	const out = [];
	for (const s of p.split("/")) {
		if (s === "..") out.pop();
		else if (s && s !== ".") out.push(s);
	}
	return out.join("/");
};
const text = (b) => new TextDecoder().decode(b);
const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** Turn imported files into a WebRange config. Throws when nothing in them is a known format. */
export async function importFiles(files, { link = null } = {}) {
	const paths = [...files.keys()];
	// A WebRange config on its own: open it as it is.
	if (paths.length === 1 && /\.ya?ml$/i.test(paths[0])) {
		const t = text(files.get(paths[0]));
		try {
			const js = yamlOf(files.get(paths[0]));
			if (js && typeof js === "object" && Array.isArray(js.boxes)) return { yaml: t, notes: [], formats: ["WebRange"] };
		} catch {}
	}
	const B = new RangeBuilder();
	const formats = new Set();
	const ctx = (dir) => {
		const read = (rel) => files.get(norm(join(dir, rel))) ?? null;
		read.list = (rel) => {
			const pre = norm(join(dir, rel));
			return paths.filter((p) => (pre ? p.startsWith(pre + "/") : true)).map((p) => (dir ? p.slice(norm(dir).length + 1) : p));
		};
		return read;
	};
	const used = new Set();

	// CTFd admin export.
	const exp = paths.find((p) => /(^|\/)db\/challenges\.json$/.test(p));
	if (exp) {
		ctfdExport(B, files, dirOf(dirOf(exp)));
		formats.add("CTFd export");
	}
	// KYPO / CyberRangeCZ sandbox and training.
	for (const p of paths.filter((p) => /(^|\/)topology\.ya?ml$/i.test(p))) {
		let js;
		try { js = yamlOf(files.get(p)); } catch { continue; }
		if (js?.hosts || js?.net_mappings || js?.routers) {
			kypoTopology(B, js, files, dirOf(p));
			formats.add("KYPO / CyberRangeCZ sandbox");
			used.add(p);
		} else if (js?.topology?.nodes) {
			containerlab(B, js, p);
			formats.add("containerlab");
			used.add(p);
		}
	}
	for (const p of paths.filter((p) => /(^|\/)training[^/]*\.json$/i.test(p))) {
		try {
			const js = JSON.parse(text(files.get(p)));
			if (Array.isArray(js?.levels) || Array.isArray(js?.phases)) {
				kypoTraining(B, js);
				formats.add("KYPO / CyberRangeCZ training");
			}
		} catch {}
	}
	// containerlab.
	for (const p of paths.filter((p) => /\.clab\.ya?ml$/i.test(p) && !used.has(p))) {
		containerlab(B, yamlOf(files.get(p)), p);
		formats.add("containerlab");
		used.add(p);
	}
	// Challenge files: kCTF, rCDS, OpenChallSpec, CTFd/ctfcli.
	for (const p of paths.filter((p) => /(^|\/)challenge\.ya?ml$/i.test(p))) {
		let js;
		try { js = yamlOf(files.get(p)); } catch (e) { B.note(`${p}: not readable YAML (${e.message}); skipped.`); continue; }
		if (!js || typeof js !== "object") continue;
		const dir = dirOf(p);
		if (js.kind === "Challenge" || /kctf/.test(js.apiVersion ?? "")) { kctf(B, js, ctx(dir), dir); formats.add("kCTF"); }
		else if (js.spec === "0.0.1" || (js.title && !js.name)) { openChallSpec(B, js, ctx(dir), dir); formats.add("OpenChallSpec"); }
		else if (js.containers || js.expose || js.provide || (js.flag != null && js.flags == null)) { rcds(B, js, ctx(dir), dir); formats.add("rCDS"); }
		else { ctfcli(B, js, ctx(dir), dir); formats.add("CTFd / ctfcli"); }
		used.add(dir);
	}
	// docker-compose files not already part of a challenge.
	for (const p of paths.filter((p) => /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i.test(p))) {
		if (used.has(dirOf(p)) && B.boxes.some((b) => b.from === dirOf(p))) continue;
		compose(B, yamlOf(files.get(p)), ctx(dirOf(p)), { dir: dirOf(p) });
		formats.add("docker-compose");
		used.add(dirOf(p));
	}
	// Vagrant.
	for (const p of paths.filter((p) => base(p) === "Vagrantfile")) {
		vagrant(B, text(files.get(p)), ctx(dirOf(p)));
		formats.add("Vagrant");
	}
	// A lone Dockerfile.
	if (!formats.size) {
		const df = paths.find((p) => /(^|\/)Dockerfile$/.test(p));
		if (df) {
			dockerBox(B, { name: slug(dirOf(df).split("/").pop() || "target"), ctx: ctx(dirOf(df)), dockerfile: base(df) });
			formats.add("Dockerfile");
		}
	}
	if (!formats.size) throw new Error("No format this can import was found: expected a challenge.yml (CTFd, rCDS, kCTF, OpenChallSpec), docker-compose.yml, topology.yml (KYPO), training.json, Vagrantfile, *.clab.yml (containerlab), a Dockerfile, or a CTFd export.");
	for (const b of B.boxes) {
		delete b.from;
		delete b.ports;
		delete b.kypo;
		delete b.vagrant;
	}
	const spec = B.spec();
	const readme = readmeOf(files, link);
	if (readme) spec.readme = readme;
	const head = [
		` Imported from ${[...formats].join(", ")} by WebRange.`,
		...(B.notes.length ? [" Notes on the import (what couldn't carry over):", ...B.notes.map((n) => `  - ${n}`)] : []),
	];
	let yaml = configFromSpec(spec);
	yaml = head.map((l) => `#${l}`).join("\n") + "\n" + yaml.replace(/^# WebRange range config.*\n/, "");
	return { yaml, spec, notes: B.notes, formats: [...formats] };
}

/** Biggest README kept: it travels in the link. */
const README_MAX = 64 * 1024;

/**
 * The README of what was imported: the shallowest README.md (or README,
 * README.txt) in it, or, for a folder of challenges, each of theirs under a
 * heading. Relative targets go through `link`; without it they stay
 * relative (the README window shows those as plain text).
 */
function readmeOf(files, link) {
	const all = [...files.keys()].filter((p) => /^readme(\.(md|markdown|txt))?$/i.test(base(p)));
	if (!all.length) return null;
	const depth = (p) => p.split("/").length;
	const top = Math.min(...all.map(depth));
	const picked = all.filter((p) => depth(p) === top).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	// One README per folder: README.md over README.
	const byDir = new Map();
	for (const p of picked) if (!byDir.has(dirOf(p)) || /\.md$/i.test(p)) byDir.set(dirOf(p), p);
	const parts = [...byDir.values()].map((p) => {
		const dir = dirOf(p);
		let t = asText(files.get(p));
		if (t == null) return null;
		t = t.replace(/\r\n?/g, "\n").trim();
		if (link) t = absoluteLinks(t, (u, image) => {
			const [path, hash = ""] = u.split("#");
			let target;
			try { target = norm(join(dir, decodeURIComponent(path))); } catch { return u; }
			return `${link(target, image)}${hash ? `#${hash}` : ""}`;
		});
		return byDir.size > 1 ? `# ${dir.split("/").pop() || "README"}\n\n${t}` : t;
	}).filter(Boolean);
	let text = parts.join("\n\n---\n\n");
	if (!text) return null;
	if (text.length > README_MAX) text = `${text.slice(0, README_MAX).replace(/\n[^\n]*$/, "")}\n\n*(The README is cut here: the rest was too long to carry in the range link.)*`;
	return `${text}\n`;
}

// --- Services --------------------------------------------------------------

/**
 * A box for a service: built from a Dockerfile in `ctx` when there is one,
 * else run from `image`. Overrides (compose's command, environment...) win.
 */
function dockerBox(B, { name, ctx, dockerfile = "Dockerfile", image = null, command = null, env = null, nics = [], memoryMiB = null, args = {}, from = null, platform = null, target = null }) {
	const df = ctx?.(dockerfile);
	let box = { name, nics, from };
	let run = [], cmd = null, workdir = "/";
	const plat = (p) => String(p).replace(/^linux\//, "");
	const dft = df && text(df);
	const jail = dft ? jailOf(dft, args) : null;
	if (jail && jail.base) {
		// A jail image built on directly (challenge files copied onto it, no system
		// brought in): build it as written and run the challenge with socat on the
		// jail's port instead of its nsjail entrypoint, which webrange can't run.
		const listen = jailCommand(jail.jail, jail.prefix);
		const r = buildFor(dft, ctx, { args });
		box.build = r.build;
		box.ports = [...r.ports, ...(listen ? [listen.port] : [])];
		B.note(`${name}: ${jail.jail.image} is a sandbox (jail) image and the challenge is built on it directly; the box runs the challenge under ${jail.prefix} with socat on the jail's port instead of nsjail.`);
		if (listen) {
			box.command = listen.argv;
			box.packages = ["socat"];
			for (const n of listen.notes) B.note(`${name}: ${n}`);
		} else B.note(`${name}: couldn't tell what the jail runs; set the box's command yourself.`);
		const jenv = Object.assign({}, ...jail.jail.steps.filter((s) => s.op === "ENV").map((s) => s.env));
		const e = {};
		for (const [k, v] of Object.entries(jenv)) if (k.startsWith("JAIL_ENV_")) e[k.slice(9)] = v;
		Object.assign(e, env ?? {});
		if (Object.keys(e).length) box.env = e;
		if (command != null) box.command = Array.isArray(command) ? command.map(String) : String(command);
		if (memoryMiB) box.memoryMiB = memoryMiB;
		if (platform || r.platform) box.platform = plat(platform ?? r.platform);
		return withPorts(B, box);
	}
	if (jail && !jailTranslates(jail, parseStages(dft, args))) {
		// A jail image whose system needs building: build it without the jail, and run the challenge with socat.
		const u = unjailedDockerfile(dft, jail);
		const listen = jailCommand(jail.jail);
		const r = buildFor(u.dockerfile, ctx, { args });
		box.build = r.build;
		box.ports = [...r.ports, ...(listen ? [listen.port] : [])];
		B.note(`${name}: ${jail.jail.image} is a sandbox (jail) image; the box builds the system it jails (${jail.innerName}) and runs the challenge in it directly, with socat on the jail's port instead of nsjail.`);
		for (const n of [...u.notes, ...(listen?.notes ?? [])]) B.note(`${name}: ${n}`);
		if (listen) {
			box.command = listen.argv;
			box.packages = ["socat"];
		} else B.note(`${name}: couldn't tell what the jail runs; set the box's command yourself.`);
		const e = { ...u.env, ...(env ?? {}) };
		if (Object.keys(e).length) box.env = e;
		if (command != null) box.command = Array.isArray(command) ? command.map(String) : String(command);
		if (memoryMiB) box.memoryMiB = memoryMiB;
		if (platform || r.platform) box.platform = plat(platform ?? r.platform);
		return withPorts(B, box);
	}
	if (dft && !jail) {
		// Built for real in the page, like docker compose build.
		const r = buildFor(dft, ctx, { args, target });
		box.build = r.build;
		box.ports = r.ports;
		if (env && Object.keys(env).length) box.env = env;
		if (command != null) box.command = Array.isArray(command) ? command.map(String) : String(command);
		if (memoryMiB) box.memoryMiB = memoryMiB;
		if (platform || r.platform) box.platform = plat(platform ?? r.platform);
		return withPorts(B, box);
	}
	let argv = null;
	if (df) {
		const t = translateDockerfile(dft, ctx, { args, name });
		for (const n of t.notes) B.note(n);
		box.image = t.image ?? undefined;
		if (t.env) box.env = t.env;
		if (t.packages?.length) box.packages = t.packages;
		if (t.files?.length) box.files = t.files;
		run = t.run ?? [];
		cmd = t.cmd;
		argv = t.argv ?? null;
		workdir = t.workdir;
		box.ports = t.ports;
		if (t.platform && !platform) platform = t.platform;
	} else if (image) box.image = String(image);
	else B.note(`${name}: no image and no Dockerfile among the imported files; it's a plain Alpine box.`);
	if (env && Object.keys(env).length) box.env = { ...(box.env ?? {}), ...env };
	if (command != null) cmd = Array.isArray(command) ? joinArgs(command.map(String)) : String(command);
	if (memoryMiB) box.memoryMiB = memoryMiB;
	if (platform) box.platform = plat(platform);
	if (argv && command == null) {
		// A jail's listener: socat's own argv, so the image needs no shell.
		if (box.image) box.command = argv;
		else box.init = joinArgs(argv);
	}
	startup(box, run, cmd, workdir);
	if (!box.image && box.env) {
		box.init = `${Object.entries(box.env).map(([k, v]) => `export ${k}=${shq(v)}`).join("\n")}\n${box.init ?? ""}`.trim();
		delete box.env;
	}
	const ports = box.ports;
	delete box.ports;
	const out = B.box(box);
	out.ports = ports;
	return out;
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Add a box, keeping its ports (for connections) off the spec. */
function withPorts(B, box) {
	const ports = box.ports;
	delete box.ports;
	const out = B.box(box);
	out.ports = ports;
	return out;
}

/** "512m", "1g", 536870912 -> MiB (64–4096), or null. */
function mib(v) {
	if (v == null) return null;
	const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i.exec(String(v).trim());
	if (!m) return null;
	const n = Number(m[1]) * { "": 1 / 1048576, k: 1 / 1024, m: 1, g: 1024, t: 1048576 }[m[2].toLowerCase()];
	return Math.max(64, Math.min(4096, Math.round(n)));
}

const envMap = (e) => {
	if (!e) return null;
	if (Array.isArray(e)) return Object.fromEntries(e.map((x) => String(x).split(/=(.*)/s)).map(([k, v]) => [k, v ?? ""]));
	return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v == null ? "" : String(v)]));
};

/** docker-compose: services as boxes, its networks (with ipam subnets and fixed addresses) as networks. */
function compose(B, js, ctx, { dir = "" } = {}) {
	const services = js?.services ?? {};
	const netDefs = js?.networks ?? {};
	const netName = (n) => {
		const def = netDefs?.[n] ?? {};
		const cidr = list(def?.ipam?.config).find((c) => c?.subnet && /^\d+\.\d+\.\d+\.\d+\//.test(c.subnet))?.subnet;
		if (def?.external) B.note(`Network ${n} is external in the compose file; here it's a range network.`);
		return B.network(n === "default" && dir ? `${slug(dir.split("/").pop())}` : n, cidr);
	};
	const boxes = [];
	for (const [name, s] of Object.entries(services)) {
		if (!s || typeof s !== "object") continue;
		const nets = Array.isArray(s.networks) ? Object.fromEntries(s.networks.map((n) => [n, {}])) : (s.networks ?? { default: {} });
		if (s.network_mode) B.note(`${name}: network_mode ${s.network_mode} isn't supported; it's on its own network card.`);
		const nics = Object.entries(nets).map(([n, o]) => ({ net: netName(n), ip: o?.ipv4_address ?? null }));
		const build = typeof s.build === "string" ? { context: s.build } : s.build;
		const bctx = build ? ((rel) => ctx(join(build.context ?? ".", rel))) : null;
		if (bctx) bctx.list = (rel) => ctx.list(join(build.context ?? ".", rel)).map((p) => p.slice(norm(build.context ?? ".").length ? norm(build.context).length + 1 : 0));
		const command = s.entrypoint != null
			? [...list(typeof s.entrypoint === "string" ? splitArgs(s.entrypoint) : s.entrypoint), ...list(typeof s.command === "string" ? splitArgs(s.command) : s.command)]
			: s.command != null ? (typeof s.command === "string" ? splitArgs(s.command) : s.command) : null;
		const box = dockerBox(B, {
			name: s.hostname ?? name, ctx: bctx, dockerfile: build?.dockerfile ?? "Dockerfile", image: s.image, command,
			env: envMap(s.environment), nics, memoryMiB: mib(s.mem_limit ?? s.deploy?.resources?.limits?.memory), args: envMap(build?.args) ?? {},
			from: dir, platform: s.platform, target: build?.target ?? null,
		});
		if (build && !bctx?.(build.dockerfile ?? "Dockerfile") && s.image) B.note(`${name}: its Dockerfile isn't among the imported files; it runs the image ${s.image} instead.`);
		// Bind mounts of files that were imported become box files.
		for (const v of list(s.volumes)) {
			const [src, dest] = typeof v === "string" ? v.split(":") : [v?.source, v?.target];
			if (!src || !dest || !/^\.{0,2}\//.test(src)) continue;
			const one = ctx(src);
			const under = one ? [] : ctx.list(norm(src));
			if (one) (box.files ??= []).push(RangeBuilder.file(dest, one));
			else if (under.length) for (const p of under) (box.files ??= []).push(RangeBuilder.file(`${dest.replace(/\/$/, "")}/${p.slice(norm(src).length + 1)}`, ctx(p)));
			else B.note(`${name}: volume ${src} isn't among the imported files; skipped.`);
		}
		if (s.privileged || s.cap_add) B.note(`${name}: privileged / cap_add don't apply: every box is its own machine, and its startup runs as root.`);
		if (s.ports) B.note(`${name}: published ports (${list(s.ports).join(", ")}) are reachable from the other boxes at ${box.name}'s address; to reach them from your computer, add forwards with the local helper.`);
		box.ports = [...new Set([...(box.ports ?? []), ...list(s.expose).map((p) => parseInt(p, 10)), ...list(s.ports).map((p) => parseInt(String(p).split(":").pop(), 10))].filter(Boolean))];
		boxes.push(box);
	}
	return boxes;
}

// --- Challenge formats ----------------------------------------------------

/** The box for a challenge's image: a Dockerfile in the challenge's folder (image: . or a path), else a registry image. */
function challengeBox(B, js, ctx, dir, name) {
	const img = js.image;
	if (img == null) {
		// ctfcli challenges often deploy with a compose file or a Dockerfile beside challenge.yml.
		if (ctx("docker-compose.yml") || ctx("docker-compose.yaml") || ctx("compose.yaml") || ctx("compose.yml")) {
			const f = ["docker-compose.yml", "docker-compose.yaml", "compose.yaml", "compose.yml"].find((f) => ctx(f));
			return compose(B, yamlOf(ctx(f)), ctx, { dir })[0] ?? null;
		}
		if (ctx("Dockerfile")) return dockerBox(B, { name, ctx, from: dir, nics: [] });
		return null;
	}
	const local = /^\.{0,2}(\/|$)/.test(String(img)) || ctx(join(String(img), "Dockerfile"));
	if (local) {
		const sub = (rel) => ctx(join(String(img), rel));
		sub.list = (rel) => ctx.list(join(String(img), rel)).map((p) => (norm(String(img)) ? p.slice(norm(String(img)).length + 1) : p));
		return dockerBox(B, { name, ctx: sub, from: dir, nics: [] });
	}
	return dockerBox(B, { name, image: img, from: dir, nics: [] });
}

/** How players reach a challenge's box: its connection_info with the host made the box's name, else nc/http on its port. */
function connectionFor(box, given, protocol) {
	if (given) {
		const s = String(given);
		// "nc challenge.example.com 1337", "http://{host}:8080": point at the box.
		return box ? s.replace(/\{\{?\s*host\s*\}?\}/g, box.name).replace(/((?:nc|ncat|telnet|ssh\b[^\n]*?@?)\s+)([\w.-]+\.[a-z]{2,}|localhost)\b/i, `$1${box.name}`)
			.replace(/(https?:\/\/)([\w.-]+\.[a-z]{2,}|localhost)/i, `$1${box.name}`) : s;
	}
	if (!box) return null;
	const port = box.ports?.[0];
	if (!port) return null;
	return /http/.test(protocol ?? "") || [80, 8080, 3000, 5000, 8000].includes(port) && protocol !== "tcp" ? `http://${box.name}${port === 80 ? "" : `:${port}`}/` : `nc ${box.name} ${port}`;
}

/** CTFd's ctfcli challenge.yml. */
function ctfcli(B, js, ctx, dir) {
	const name = js.name ?? (dir.split("/").pop() || "challenge");
	const box = challengeBox(B, js, ctx, dir, slug(name, "chal"));
	const flags = [];
	let ci = false;
	for (const f of list(js.flags)) {
		if (typeof f === "string") flags.push(f);
		else if (f?.content != null) {
			flags.push(f.type === "regex" ? { regex: f.content } : String(f.content));
			if (f.data === "case_insensitive") ci = true;
		}
	}
	if (ci && flags.some((f) => typeof f === "string")) B.note(`Challenge "${name}": a case-insensitive flag makes all its flags case-insensitive here.`);
	const reqs = Array.isArray(js.requirements) ? js.requirements : list(js.requirements?.prerequisites);
	if (reqs.some((r) => typeof r === "number")) B.note(`Challenge "${name}": requirements by CTFd id can't be matched; only names are kept.`);
	for (const f of list(js.files)) {
		const b = ctx(String(f));
		if (b) B.handout(name, String(f), b);
		else B.note(`Challenge "${name}": download ${f} isn't among the imported files.`);
	}
	if (js.attempts) B.note(`Challenge "${name}": attempt limits (${js.attempts}) aren't enforced.`);
	if (js.hints?.some?.((h) => h?.cost)) B.note(`Challenge "${name}": hint costs aren't deducted.`);
	if (js.state === "hidden") B.note(`Challenge "${name}" was hidden in CTFd; it's listed here.`);
	B.challenge({
		name, category: js.category, description: [js.description, js.attribution].filter(Boolean).join("\n\n"),
		points: js.type === "dynamic" ? (js.extra?.initial ?? js.value) : js.value,
		box: box?.name, connection: connectionFor(box, js.connection_info, js.protocol), flags, caseInsensitive: ci,
		hints: list(js.hints).map((h) => (typeof h === "string" ? h : h?.content)).filter(Boolean),
		requires: reqs.filter((r) => typeof r === "string"),
	});
}

/** redpwn's rCDS challenge.yaml. */
function rcds(B, js, ctx, dir) {
	const name = js.name ?? (dir.split("/").pop() || "challenge");
	const boxes = new Map();
	const net = js.containers ? B.network(`${slug(js.id ?? name, "chal")}`) : null;
	for (const [cname, c] of Object.entries(js.containers ?? {})) {
		const build = typeof c.build === "string" ? { context: c.build } : c.build;
		const bctx = build ? ((rel) => ctx(join(build.context ?? ".", rel))) : null;
		if (bctx) bctx.list = (rel) => ctx.list(join(build.context ?? ".", rel)).map((p) => p.slice(norm(build.context ?? ".").length ? norm(build.context).length + 1 : 0));
		const box = dockerBox(B, {
			name: Object.keys(js.containers).length > 1 ? `${slug(name, "chal")}-${cname}` : slug(name, "chal"), ctx: bctx, dockerfile: build?.dockerfile ?? "Dockerfile",
			image: c.image, env: envMap(c.environment), nics: [{ net }], memoryMiB: mib(c.resources?.limits?.memory), args: envMap(build?.args) ?? {}, from: dir,
		});
		box.ports = [...new Set([...(box.ports ?? []), ...list(c.ports).map(Number)])];
		boxes.set(cname, box);
	}
	if (boxes.size > 1) B.note(`Challenge "${name}": its containers find each other by container name in rCDS; here they're boxes named ${[...boxes.values()].map((b) => b.name).join(", ")}.`);
	let connection = null, box = [...boxes.values()][0];
	for (const [cname, ports] of Object.entries(js.expose ?? {})) {
		const b = boxes.get(cname);
		const p = list(ports)[0];
		if (!b || !p) continue;
		box = b;
		connection = p.http ? `http://${b.name}${p.target === 80 ? "" : `:${p.target}`}/` : `nc ${b.name} ${p.target}`;
		break;
	}
	const flags = [];
	if (typeof js.flag === "string") flags.push(js.flag);
	else if (js.flag?.file) {
		const b = ctx(js.flag.file);
		if (b) flags.push(text(b).trim());
		else B.note(`Challenge "${name}": flag file ${js.flag.file} isn't among the imported files.`);
	} else if (js.flag?.regex) flags.push({ regex: js.flag.regex });
	for (const f of list(js.provide)) {
		const path = typeof f === "string" ? f : f.file;
		const b = ctx(path);
		if (b) B.handout(name, typeof f === "string" ? path : f.as, b);
		else B.note(`Challenge "${name}": download ${path} isn't among the imported files.`);
	}
	connection ??= connectionFor(box);
	// rCDS fills {{ nc }} and {{ link }} in descriptions with the deployed address.
	const desc = js.description == null ? null : String(js.description).replace(/\{\{\s*(nc|link|url)\s*\}\}/g, (m) => connection ?? m);
	B.challenge({
		name, category: js.category ?? dir.split("/").slice(-2, -1)[0], description: [desc, js.author && `Author: ${list(js.author).join(", ")}`].filter(Boolean).join("\n\n"),
		points: js.value, box: box?.name, connection, flags,
	});
}

/** OpenChallSpec challenge.yml. */
function openChallSpec(B, js, ctx, dir) {
	const name = js.title ?? js.name ?? (dir.split("/").pop() || "challenge");
	let box = null;
	if (js.service?.image) {
		box = challengeBox(B, { image: js.service.image }, ctx, dir, slug(name, "chal"));
		if (box) box.ports = [js.service.internal_port].filter(Boolean);
	} else if (js.deployment?.containers) {
		const boxes = compose(B, { services: js.deployment.containers, networks: js.deployment.networks }, ctx, { dir });
		box = boxes[0];
	}
	const flags = [];
	if (typeof js.flags === "string") flags.push(js.flags);
	else for (const f of list(js.flags)) flags.push(f?.type === "regex" ? { regex: f.flag } : String(f?.flag ?? f));
	for (const f of list(js.downloadable_files)) {
		const b = ctx(String(f));
		if (b) B.handout(name, String(f), b);
		else B.note(`Challenge "${name}": download ${f} isn't among the imported files.`);
	}
	B.challenge({
		name, category: list(js.categories)[0], description: js.description, points: js.score, box: box?.name,
		connection: connectionFor(box, null, js.service?.type === "website" ? "http" : "tcp"), flags,
		hints: list(js.hints).map((h) => h?.content ?? h), requires: list(js.unlocked_by),
	});
}

/** Google's kCTF: challenge.yaml + challenge/Dockerfile (nsjail image) + challenge/flag. */
function kctf(B, js, ctx, dir) {
	const name = js.metadata?.name ?? (dir.split("/").pop() || "challenge");
	const cdir = (rel) => ctx(join("challenge", rel));
	cdir.list = (rel) => ctx.list(join("challenge", rel)).map((p) => p.slice("challenge/".length));
	const box = cdir("Dockerfile") ? dockerBox(B, { name: slug(name, "chal"), ctx: cdir, from: dir, nics: [] }) : null;
	if (!box) B.note(`kCTF ${name}: challenge/Dockerfile isn't among the imported files.`);
	const port = list(js.spec?.network?.ports)[0]?.targetPort ?? box?.ports?.[0] ?? 1337;
	if (box) box.ports = [port];
	const flag = cdir("flag") ?? ctx("flag");
	if (js.spec?.powDifficultySeconds) B.note(`kCTF ${name}: the proof-of-work in front of it is left out.`);
	const http = /web|http/i.test(name) || list(js.spec?.network?.ports).some((p) => /HTTP/i.test(p?.protocol ?? ""));
	B.challenge({
		name, box: box?.name, connection: box ? (http ? `http://${box.name}:${port}/` : `nc ${box.name} ${port}`) : null,
		flags: flag ? [text(flag).trim()] : [],
		description: ctx("README.md") ? text(ctx("README.md")).slice(0, 4000) : null,
	});
}

/** A CTFd admin export (.zip): db/*.json tables and uploads/. */
function ctfdExport(B, files, root) {
	const table = (n) => {
		const b = files.get(join(root, `db/${n}.json`));
		if (!b) return [];
		const js = JSON.parse(text(b));
		return Array.isArray(js) ? js : js.results ?? [];
	};
	const chals = table("challenges");
	const flags = table("flags"), hints = table("hints"), cfiles = table("files");
	const byId = new Map(chals.map((c) => [c.id, c.name]));
	const conf = Object.fromEntries(table("config").map((c) => [c.key, c.value]));
	B.ctf = { title: conf.ctf_name, description: conf.ctf_description };
	for (const c of chals) {
		let reqs = c.requirements;
		if (typeof reqs === "string") try { reqs = JSON.parse(reqs); } catch { reqs = null; }
		const fl = flags.filter((f) => f.challenge_id === c.id);
		for (const f of cfiles.filter((f) => f.challenge_id === c.id && f.location)) {
			const b = files.get(join(root, `uploads/${f.location}`));
			if (b) B.handout(c.name, f.location, b);
		}
		if (c.connection_info) B.note(`Challenge "${c.name}" connects to ${c.connection_info}, which is outside this range: add its service as a box.`);
		B.challenge({
			name: c.name, category: c.category, description: c.description, points: c.type === "dynamic" ? (c.initial ?? c.value) : c.value,
			connection: c.connection_info, flags: fl.map((f) => (f.type === "regex" ? { regex: f.content } : f.content)),
			caseInsensitive: fl.some((f) => f.data === "case_insensitive"),
			hints: hints.filter((h) => h.challenge_id === c.id).map((h) => h.content), requires: list(reqs?.prerequisites).map((id) => byId.get(id)).filter(Boolean),
		});
	}
	B.note("A CTFd export has the challenges but not the services behind them: add those as boxes (or import their challenge folders).");
}

// --- Range formats --------------------------------------------------------

/** KYPO / CyberRangeCZ sandbox topology.yml. */
function kypoTopology(B, js, files, dir) {
	if (js.name) B.ctf = { ...(B.ctf ?? {}), title: B.ctf?.title ?? js.name };
	for (const n of list(js.networks)) {
		B.network(n.name, n.cidr);
		if (n.accessible_by_user === false) B.note(`Network ${slug(n.name)} was hidden from the trainee in KYPO; here every network can be seen.`);
	}
	if (js.wan) B.note(`The WAN (${js.wan.name ?? "internet"}) isn't imported: boxes have no internet.`);
	const nicsFor = (node, maps, key) => maps.filter((m) => m[key] === node).map((m) => ({ net: B.network(m.network), ip: m.ip }));
	const image = (h) => String(h.base_box?.image ?? "");
	for (const r of list(js.routers)) {
		B.box({ name: r.name, nics: nicsFor(r.name, list(js.router_mappings), "router"), from: dir, kypo: r.name });
	}
	for (const h of list(js.hosts)) {
		const img = image(h);
		const kali = /kali|parrot/i.test(img);
		const win = /win/i.test(img);
		if (win) B.note(`${h.name}: ${img} is a Windows image; boxes run Linux, so it's an Alpine box here.`);
		B.box({
			name: kali && !/attack|kali/.test(h.name) ? `${h.name}` : h.name,
			nics: nicsFor(h.name, list(js.net_mappings), "host"),
			packages: kali ? [...ATTACKER_PACKAGES, "hydra", "john"] : undefined,
			memoryMiB: /large|xlarge/.test(h.flavor ?? "") ? 1024 : undefined,
			from: dir,
			kypo: h.name,
		});
		if (h.hidden) B.note(`${h.name} was hidden in KYPO's topology view; it's shown here.`);
	}
	const images = [...new Set([...list(js.hosts), ...list(js.routers)].map(image).filter(Boolean))];
	if (images.length) B.note(`KYPO's VM images (${images.join(", ")}) are Alpine boxes here: install what the training needs as Nix packages.`);
	// provisioning/: the sandbox's Ansible project, run on the boxes as KYPO does after it builds them.
	const pdir = join(dir, "provisioning");
	const prov = [...files.keys()].filter((p) => p.startsWith(pdir + "/"));
	if (prov.length) {
		const rel = new Map(prov.map((p) => [p.slice(pdir.length + 1), files.get(p)]));
		const playbook = ["playbook.yml", "playbook.yaml", "site.yml", "main.yml"].find((p) => rel.has(p)) ?? [...rel.keys()].find((p) => /^[^/]+\.ya?ml$/.test(p) && !/^requirements/.test(p));
		if (!playbook) B.note(`${pdir}/ has no playbook.yml; its files aren't imported.`);
		else {
			// KYPO's inventory groups: hosts, routers, and the topology's own groups (by node name).
			const nameOf = new Map([...list(js.hosts), ...list(js.routers)].map((n) => [n.name, B.boxes.find((b) => b.kypo === n.name)?.name]).filter(([, b]) => b));
			const groups = { hosts: list(js.hosts).map((h) => nameOf.get(h.name)).filter(Boolean), routers: list(js.routers).map((r) => nameOf.get(r.name)).filter(Boolean) };
			for (const g of list(js.groups)) if (g?.name) groups[String(g.name).replace(/[^A-Za-z0-9_-]/g, "_")] = list(g.nodes).map((n) => nameOf.get(n) ?? String(n));
			if (rel.has("requirements.yml") || rel.has("requirements.yaml")) B.note(`${pdir}/requirements.yml lists roles or collections to download (ansible-galaxy); boxes have no internet, so add those roles to the project's roles/ folder (Settings > Ansible > Add folder).`);
			B.ansibleProject({ files: rel, playbook, groups, from: `KYPO ${pdir}/` });
		}
	}
	// Routers between KYPO networks: the routing box forwards; KYPO's own router-to-WAN isn't needed.
}

/** A KYPO / CyberRangeCZ training definition (training.json). */
function kypoTraining(B, js) {
	B.ctf = { ...(B.ctf ?? {}), title: js.title ?? B.ctf?.title, description: [js.description, ...list(js.prerequisites), ...list(js.outcomes).map((o) => `Outcome: ${o}`)].filter(Boolean).join("\n") };
	let prev = null;
	const levels = [...list(js.levels ?? js.phases)].sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
	for (const l of levels) {
		const type = l.level_type ?? l.phase_type;
		if (type === "INFO_LEVEL" || type === "INFO") {
			B.ctf.description = [B.ctf.description, `${l.title}\n${l.content ?? ""}`].filter(Boolean).join("\n\n");
		} else if (type === "TRAINING_LEVEL" || type === "TRAINING") {
			if (l.variant_answers || l.answer_variable_name) B.note(`Level "${l.title}": its answer is generated per sandbox (${l.answer_variable_name ?? "variant answers"}); set the flag yourself in Settings > CTF and put it in the box.`);
			const c = B.challenge({
				name: l.title, description: l.content, points: l.max_score, flags: l.answer && l.answer !== "None" ? [l.answer] : [],
				hints: list(l.hints).map((h) => [h.title, h.content].filter(Boolean).join(": ")),
				requires: prev ? [prev] : [],
			});
			prev = c.name;
		} else if (type === "ACCESS_LEVEL") {
			B.ctf.description = [B.ctf.description, `${l.title}\n${l.cloud_content ?? ""}`].filter(Boolean).join("\n\n");
		} else if (type) B.note(`Level "${l.title}" (${type.toLowerCase().replace(/_/g, " ")}) isn't supported; skipped.`);
	}
	B.note("KYPO levels are in order: each challenge requires the one before it.");
}

/** A Vagrantfile (Ruby, read with patterns): machines, box names, private_network IPs, memory, shell provisioners. */
function vagrant(B, src, ctx) {
	const lines = src.split(/\r?\n/);
	const blocks = [];
	// config.vm.define "name" do |x| ... end, by do/end depth.
	for (let i = 0; i < lines.length; i++) {
		const m = /\.vm\.define\s+[:"']?([\w.-]+)["']?.*\bdo\s*\|\s*(\w+)\s*\|/.exec(lines[i]);
		if (!m) continue;
		let depth = 0, j = i;
		for (; j < lines.length; j++) {
			const l = lines[j].replace(/#.*$/, "").replace(/<<[-~]?(\w+)[\s\S]*/, "");
			depth += (l.match(/\bdo\b|^\s*(if|unless|case|begin|while)\b/g) ?? []).length;
			depth -= (l.match(/^\s*end\b|\bend\s*$/g) ?? []).length;
			if (depth <= 0 && j > i) break;
		}
		blocks.push({ name: m[1], v: m[2], body: lines.slice(i + 1, j).join("\n") });
		i = j;
	}
	if (!blocks.length) blocks.push({ name: "default", v: "config", body: src });
	const shellOf = (body) => {
		const out = [];
		const re = /\.vm\.provision\s+[:"']shell["']?\s*,\s*(?:inline:\s*(?:<<[-~]?(\w+)\n([\s\S]*?)\n\s*\1|"((?:[^"\\]|\\.)*)"|'([^']*)')|path:\s*["']([^"']+)["'])/g;
		let m;
		while ((m = re.exec(body))) {
			if (m[2] != null) out.push(m[2].replace(/^\s+/gm, ""));
			else if (m[3] != null) out.push(m[3].replace(/\\"/g, '"').replace(/\\n/g, "\n"));
			else if (m[4] != null) out.push(m[4]);
			else if (m[5]) {
				const b = ctx(m[5]);
				if (b) out.push(text(b));
				else B.note(`Provisioning script ${m[5]} isn't among the imported files.`);
			}
		}
		if (/\.vm\.provision\s+[:"'](puppet|chef|salt|docker)/.test(body)) B.note("Puppet, Chef, Salt and Docker provisioners aren't run; only shell and Ansible ones carry over.");
		return out;
	};
	const global = blocks.length && blocks[0].name !== "default" ? shellOf(src.replace(/\.vm\.define[\s\S]*/m, "")) : [];
	for (const b of blocks) {
		const get = (re) => re.exec(b.body)?.[1];
		const vbox = get(/\.vm\.box\s*=\s*["']([^"']+)["']/);
		const mem = get(/\.memory\s*=\s*["']?(\d+)/) ?? get(/--memory["'],\s*["']?(\d+)/);
		const nics = [];
		const re = /\.vm\.network\s+[:"']private_network["']?\s*,([^\n]*)/g;
		let m;
		while ((m = re.exec(b.body))) {
			const ip = /ip:\s*["']([\d.]+)["']/.exec(m[1])?.[1];
			const mask = /netmask:\s*["']([\d.]+)["']/.exec(m[1])?.[1];
			const named = /virtualbox__intnet:\s*["']([^"']+)["']/.exec(m[1])?.[1];
			if (!ip) { B.note(`${b.name}: a DHCP private_network gets a fixed address here.`); continue; }
			const prefix = mask ? mask.split(".").reduce((a, o) => a + (Number(o).toString(2).match(/1/g)?.length ?? 0), 0) : 24;
			const netAddr = ip.split(".").map((o, i) => Number(o) & Number((mask ?? "255.255.255.0").split(".")[i])).join(".");
			nics.push({ net: B.network(named ?? `net-${netAddr.split(".").slice(0, 3).join("-")}`, `${netAddr}/${prefix}`), ip });
		}
		if (/public_network/.test(b.body)) B.note(`${b.name}: public_network (bridged to your LAN) isn't imported; see Host LAN in the README for the local helper.`);
		if (/forwarded_port/.test(b.body)) B.note(`${b.name}: forwarded ports aren't imported; add forwards: with the local helper.`);
		const win = /win/i.test(vbox ?? "");
		if (vbox) B.note(`${b.name}: the Vagrant box ${vbox} is ${win ? "a Windows image; boxes run Linux, so it's" : ""} an Alpine box here.`);
		const scripts = [...global, ...shellOf(b.body)];
		const packages = [];
		const kept = scripts.join("\n").split("\n").filter((l) => {
			const pm = /^\s*(?:sudo\s+)?(?:apt-get|apt|yum|dnf|apk)\s+(?:-\S+\s+)*(?:install|add)\s+(.*)$/.exec(l);
			if (pm) { packages.push(...pm[1].split(/\s+/).filter((x) => x && !x.startsWith("-"))); return false; }
			return !/^\s*(?:sudo\s+)?(?:apt-get|apt|yum|dnf|apk)\s+(update|upgrade)/.test(l);
		});
		if (packages.length) B.note(`${b.name}: distro packages (${packages.join(", ")}) come from Nix instead; check the names.`);
		B.box({
			vagrant: b.name === "default" ? undefined : b.name,
			name: get(/\.vm\.hostname\s*=\s*["']([^"']+)["']/) ?? b.name, nics, memoryMiB: mem ? Math.max(64, Math.min(4096, Number(mem))) : undefined,
			packages: packages.length ? [...new Set(packages.map((p) => p.replace(/^openssh-server$/, "openssh").replace(/^apache2$/, "apacheHttpd")))] : undefined,
			init: kept.join("\n").trim() || undefined,
		});
	}
	vagrantAnsible(B, src, blocks, ctx);
}

/**
 * A Vagrantfile's Ansible provisioners (ansible, ansible_local) as the
 * range's Ansible project: its playbook, groups and extra_vars, every file
 * beside the Vagrantfile, and as limit the machines that run it (Vagrant
 * runs a machine's provisioner with --limit <machine>; a global one, or
 * limit = "all", on every machine). Vagrant's inventory names hosts by
 * machine name: a machine whose box is named after its hostname gets its
 * machine name as a group, so plays still find it.
 */
function vagrantAnsible(B, src, blocks, ctx) {
	const strip = (body) => body.replace(/\.vm\.define[\s\S]*/m, "");
	const found = [];
	const scan = (body, machine) => {
		const re = /\.vm\.provision\s+[:"'](ansible(?:_local)?)["']?([^\n]*)/g;
		let m;
		while ((m = re.exec(body))) {
			const rest = m[2];
			const doBlock = /\bdo\s*\|\s*(\w+)\s*\|/.exec(rest);
			const opts = {};
			if (doBlock) {
				// The block's body, up to its end (by do/end depth).
				const after = body.slice(m.index + m[0].length).split("\n");
				let depth = 1, j = 1;
				for (; j < after.length; j++) {
					const l = after[j].replace(/#.*$/, "");
					depth += (l.match(/\bdo\b|^\s*(if|unless|case|begin|while)\b/g) ?? []).length;
					depth -= (l.match(/^\s*end\b|\bend\s*$/g) ?? []).length;
					if (depth <= 0) break;
				}
				const inner = after.slice(1, j).join("\n");
				const v = doBlock[1];
				const set = new RegExp(`\\b${v}\\.(\\w+)\\s*=\\s*`, "g");
				let s;
				while ((s = set.exec(inner))) {
					const parsed = rubyValue(inner, s.index + s[0].length);
					if (parsed) opts[s[1]] = parsed.value;
				}
			} else {
				// One line: provision "ansible", playbook: "site.yml", limit: "all"
				const parsed = rubyValue(`{${rest.replace(/^\s*,/, "")}}`, 0);
				Object.assign(opts, parsed?.value ?? {});
			}
			found.push({ machine, kind: m[1], opts });
		}
	};
	scan(blocks.length && blocks[0].name !== "default" ? strip(src) : src, null);
	if (blocks[0]?.name !== "default") for (const b of blocks) scan(b.body, b.name);
	if (!found.length) return;
	const plays = [...new Set(found.map((f) => f.opts.playbook).filter(Boolean))];
	if (!plays.length) return B.note("The Vagrantfile's Ansible provisioner names no playbook; it isn't imported.");
	if (plays.length > 1) B.note(`The Vagrantfile runs several playbooks (${plays.join(", ")}); only ${plays[0]} is imported. Add the others with import_playbook in it.`);
	const runs = found.filter((f) => f.opts.playbook === plays[0]);
	// The project: everything beside the Vagrantfile but Vagrant's own files.
	const files = new Map();
	for (const p of ctx.list("")) {
		if (p === "Vagrantfile" || /(^|\/)\.(vagrant|git|svn)\//.test(p)) continue;
		files.set(p, ctx(p));
	}
	const playbook = norm(String(plays[0]).replace(/^\/vagrant\//, ""));
	if (!files.has(playbook)) return B.note(`The Vagrantfile's playbook ${plays[0]} isn't among the imported files.`);
	// Boxes by Vagrant machine name.
	const boxOf = (machine) => B.boxes.find((b) => b.vagrant === machine)?.name ?? slug(machine);
	const groups = {};
	for (const b of B.boxes) if (b.vagrant && slug(b.vagrant) !== b.name && !B.boxes.some((x) => x.name === slug(b.vagrant))) groups[slug(b.vagrant).replace(/-/g, "_")] = [b.name];
	const vars = {};
	for (const r of runs) {
		for (const [k, members] of Object.entries(r.opts.groups ?? {})) {
			const [g, suffix] = String(k).split(":");
			if (suffix === "vars") { B.note(`Vagrant ansible.groups "${k}": group variables aren't carried; put them in group_vars/${g}.yml.`); continue; }
			const name = g.replace(/[^A-Za-z0-9_-]/g, "_");
			groups[name] = [...new Set([...(groups[name] ?? []), ...list(members).map((x) => (suffix === "children" ? String(x) : boxOf(String(x))))])];
		}
		Object.assign(vars, r.opts.extra_vars && typeof r.opts.extra_vars === "object" ? r.opts.extra_vars : {});
		if (typeof r.opts.extra_vars === "string") B.note(`Vagrant extra_vars from a file (${r.opts.extra_vars}) aren't read; set them in Settings > Ansible > Variables.`);
	}
	// Which machines run it: Vagrant limits each run to its machine unless limit says otherwise.
	const everywhere = runs.some((r) => r.machine == null || ["all", "*"].includes(String(r.opts.limit ?? "")));
	const own = runs.map((r) => r.opts.limit ?? (r.machine != null ? boxOf(r.machine) : null)).filter(Boolean);
	const limit = everywhere ? null : [...new Set(own.map(String))].join(":");
	for (const b of B.boxes) delete b.vagrant;
	B.ansibleProject({ files, playbook, groups, vars, limit, from: "the Vagrantfile's Ansible provisioner" });
}

/**
 * A Ruby literal at `at` in `src` (strings, symbols, numbers, true/false/nil,
 * arrays, hashes with => or key:), as { value, end }; null when it isn't one.
 */
function rubyValue(src, at) {
	let i = at;
	const ws = () => { while (i < src.length && /[\s\\]/.test(src[i])) i++; };
	const val = () => {
		ws();
		const c = src[i];
		if (c === '"' || c === "'") {
			let out = "";
			for (i++; i < src.length && src[i] !== c; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; out += c === '"' && src[i] === "n" ? "\n" : src[i]; }
				else out += src[i];
			}
			i++;
			return out;
		}
		if (c === "[") {
			i++;
			const arr = [];
			for (ws(); i < src.length && src[i] !== "]"; ws()) {
				arr.push(val());
				ws();
				if (src[i] === ",") i++;
				else if (src[i] !== "]") throw new Error("array");
			}
			i++;
			return arr;
		}
		if (c === "{") {
			i++;
			const obj = {};
			for (ws(); i < src.length && src[i] !== "}"; ws()) {
				let key;
				const bare = /^([A-Za-z_]\w*):(?!:)/.exec(src.slice(i));
				if (bare) { key = bare[1]; i += bare[0].length; }
				else {
					key = String(val());
					ws();
					if (src.startsWith("=>", i)) i += 2;
					else if (src[i] === ":") i++;
					else throw new Error("hash");
				}
				obj[key] = val();
				ws();
				if (src[i] === ",") i++;
				else if (src[i] !== "}") throw new Error("hash");
			}
			i++;
			return obj;
		}
		const sym = /^:([A-Za-z_]\w*[?!]?)/.exec(src.slice(i));
		if (sym) { i += sym[0].length; return sym[1]; }
		const lit = /^(-?\d+(?:\.\d+)?|true|false|nil)\b/.exec(src.slice(i));
		if (lit) { i += lit[0].length; return lit[1] === "nil" ? null : lit[1] === "true" ? true : lit[1] === "false" ? false : Number(lit[1]); }
		throw new Error("value");
	};
	try {
		const value = val();
		return { value, end: i };
	} catch {
		return null;
	}
}

/** A containerlab topology (*.clab.yml): linux nodes as boxes, each link a network of two. */
function containerlab(B, js, path) {
	const t = js.topology ?? {};
	const nodes = t.nodes ?? {};
	const kindDefaults = t.kinds ?? {};
	const defaults = t.defaults ?? {};
	const nics = new Map(Object.keys(nodes).map((n) => [n, []]));
	// Addresses the nodes' exec commands set on their link interfaces.
	const addr = new Map();
	for (const [n, node] of Object.entries(nodes)) for (const cmd of list(node?.exec)) {
		const m = /ip\s+(?:-4\s+)?addr(?:ess)?\s+add\s+([\d.]+)\/(\d+)\s+dev\s+(\S+)/.exec(String(cmd));
		if (m) addr.set(`${n}:${m[3]}`, { ip: m[1], prefix: Number(m[2]) });
	}
	list(t.links).forEach((l, i) => {
		const eps = list(l.endpoints ?? [l.endpoint]).map(String);
		if (eps.length !== 2) return;
		const known = eps.map((e) => addr.get(e)).find(Boolean);
		let cidr = null;
		if (known) {
			const mask = known.prefix >= 30 ? 24 : known.prefix;
			const o = known.ip.split(".").map(Number);
			const m = (0xffffffff << (32 - mask)) >>> 0;
			const net = ((((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0) & m) >>> 0;
			cidr = `${net >>> 24}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.${net & 255}/${mask}`;
		}
		const net = B.network(`link-${eps.map((e) => e.split(":")[0]).join("-")}`, cidr);
		for (const e of eps) {
			const [node, iface] = e.split(":");
			nics.get(node)?.push({ net, ip: addr.get(e)?.ip ?? null, iface });
		}
	});
	for (const [n, node] of Object.entries(nodes)) {
		const kind = node?.kind ?? defaults.kind ?? "linux";
		const image = node?.image ?? kindDefaults[kind]?.image ?? defaults.image;
		const own = (nics.get(n) ?? []).sort((a, b) => a.iface.localeCompare(b.iface, undefined, { numeric: true }));
		const renamed = own.map((c, i) => `${c.iface}→eth${i}`).filter((s) => !/^eth(\d+)→eth\1$/.test(s));
		const exec = list(node?.exec).map(String).filter((c) => !/ip\s+(?:-4\s+)?addr(?:ess)?\s+add\s+[\d.]+\/\d+\s+dev\s+/.test(c));
		const linux = kind === "linux";
		if (!linux) B.note(`${n}: kind ${kind} (a network OS) can't run in a box; it's a plain Linux router with the same links.`);
		if (renamed.length && exec.length) B.note(`${n}: its interfaces are numbered from eth0 here (${renamed.join(", ")}); check its exec commands.`);
		B.box({
			name: n, image: linux && image && !/^(alpine|ubuntu|debian)(:[\w.]+)?$/.test(image) ? image : undefined,
			nics: own.map(({ net, ip }) => ({ net, ip })),
			env: linux && image ? envMap(node?.env) ?? undefined : undefined,
			command: linux && image && node?.cmd ? String(node.cmd) : undefined,
			init: exec.join("\n") || undefined, from: path,
		});
	}
	B.note("containerlab's management network isn't imported: boxes reach each other over the links only (plus the attacker's network cards).");
}

/** Text files of an import, for a quick look (tests). */
export const _test = { asText, mib, connectionFor };
