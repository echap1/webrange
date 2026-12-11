// Dockerfiles in imports. Most become a box's `build:` (the Dockerfile and
// the build context files it copies), built for real in the page
// (src/build/): buildFor() below.
//
// Jail images: redpwn's pwn.red/jail (also published as redpwn/jail) is
// built and run as written (src/import/index.js dockerBox): amd64 boxes and
// boxes on your computer give its nsjail what it needs (src/jail.js), and
// arm64 boxes run its challenge without the sandbox. kCTF's nsjail image
// is still the exception: what it jails is an ordinary system, an earlier
// stage or an image copied whole under /srv or /chroot, plus the challenge
// files under that prefix. jailOf() finds that, and the box runs that
// system directly, with socat (from Nix) on the jail's port running the
// challenge the way the jail would. When the system needs no build steps,
// it's translated (translateDockerfile): the image is the box's image and
// the copies its files, so nothing is built. Otherwise unjailedDockerfile()
// gives the Dockerfile without the jail stage, which is built for real.
//
// Translation, as near as a browser gets without building: FROM is the
// box's image, COPY/ADD from the build context become box files, ENV its
// environment, package installs (apt, apk, yum, dnf) Nix packages, other
// RUN steps and the CMD the box's startup script.

import { RangeBuilder, elfArch } from "./build.js";
import { globMatch, hasGlob, parseDockerfile } from "../build/dockerfile.js";
import { splitArgs, joinArgs } from "../range.js";

/** Distro package names that are called something else in nixpkgs (null: nothing to install). */
const NIX_NAMES = {
	"build-essential": ["gcc", "gnumake"], "python3-pip": null, "python-pip": null, "py3-pip": null, "python3-dev": null, "python3-venv": null,
	"netcat": ["netcat-openbsd"], "netcat-traditional": ["netcat-openbsd"], "netcat-openbsd": ["netcat-openbsd"], "ncat": ["nmap"], "openssh-server": ["openssh"], "openssh-client": ["openssh"],
	"apache2": ["apacheHttpd"], "httpd": ["apacheHttpd"], "php-cgi": ["php"], "php-fpm": ["php"], "default-jre": ["jre"], "default-jdk": ["jdk"], "openjdk-17-jre": ["jre"],
	"g++": ["gcc"], "xxd": ["xxd"], "vim-common": ["xxd"], "procps": ["procps"], "iproute2": ["iproute2"], "iputils-ping": ["iputils"], "dnsutils": ["dig"], "bind-tools": ["dig"],
	"mysql-server": ["mariadb"], "mariadb-server": ["mariadb"], "postgresql": ["postgresql"], "redis-server": ["redis"], "nodejs": ["nodejs"], "npm": null,
	"sudo": null, "ca-certificates": null, "tzdata": null, "locales": null, "software-properties-common": null, "lsb-release": null, "gnupg": null, "apt-transport-https": null,
	"cron": ["cronie"], "supervisor": ["python3Packages.supervisor"], "xinetd": ["xinetd"], "uwsgi": ["uwsgi"],
};

const PKG_CMD = /^(?:apt-get|apt|apk|yum|dnf|microdnf|zypper)\s+(?:-\S+\s+)*(?:install|add)\b(.*)$/;

/**
 * Translate a Dockerfile. `ctx` reads build-context files: ctx(relPath) ->
 * bytes or null, ctx.list(relDir) -> paths under it. Returns
 * { image, files, env, packages, init, command, ports, notes }.
 */
export function translateDockerfile(text, ctx, { args = {}, name = "box" } = {}) {
	const notes = [];
	const note = (m) => notes.includes(m) || notes.push(m);
	const stages = parseStages(text, args);
	if (!stages.length) return { notes: [`${name}: the Dockerfile has no FROM.`] };
	let stage = stages.at(-1);
	let prefix = "", jail = null;
	const j = jailOf(stages);
	if (j) {
		({ prefix, jail } = j);
		stage = j.inner;
		note(`${name}: ${jail.image} is a sandbox (jail) image; the box runs the system it jails (${j.innerName}) directly, with socat on the jail's port instead of nsjail.`);
	}
	const out = { image: stage.image, files: [], env: {}, packages: [], ports: [] };
	const copied = [];
	if (/^scratch$/i.test(stage.image)) {
		out.image = null;
		note(`${name}: FROM scratch: it runs on the plain Alpine base instead.`);
	}
	// Steps of the stages it builds on (FROM <earlier stage>) come first.
	const chain = [];
	for (let s = stage; s; s = stages.find((x) => x.name === s.image && x.index < s.index)) chain.unshift(s);
	if (chain.length > 1) out.image = chain[0].image;
	const run = [];
	let workdir = "/", runDir = "/", user = null, cmd = null, entry = null, shell = ["/bin/sh", "-c"];
	const resolve = (p) => (p.startsWith("/") ? p : `${workdir.replace(/\/$/, "")}/${p}`);
	const steps = [...chain.flatMap((s) => s.steps), ...(jail ? jail.steps.filter((s) => s.op !== "FROM") : [])];
	for (const s of steps) {
		const inJail = jail && jail.steps.includes(s);
		switch (s.op) {
			case "WORKDIR":
				if (!inJail) workdir = resolve(s.arg);
				else if (prefix && (s.arg.trim() + "/").startsWith(prefix + "/")) workdir = s.arg.trim().slice(prefix.length) || "/";
				break;
			case "USER": if (!inJail) user = s.arg.trim(); break;
			case "ENV":
				if (!inJail) Object.assign(out.env, s.env);
				else for (const [k, v] of Object.entries(s.env)) if (k.startsWith("JAIL_ENV_")) out.env[k.slice(9)] = v;
				break;
			case "EXPOSE": out.ports.push(...s.arg.split(/\s+/).map((p) => parseInt(p, 10)).filter(Boolean)); break;
			case "SHELL": shell = s.json ?? shell; break;
			case "CMD": cmd = s; break;
			case "ENTRYPOINT": entry = s; break;
			case "COPY": case "ADD": {
				if (inJail && s === j.whole) break;
				if (inJail && s.from) { note(`${name}: ${s.op} --from=${s.from} in the jail stage can't be copied without building it; skipped.`); break; }
				if (s.from) { note(`${name}: COPY --from=${s.from} (a file from another build stage or image) can't be copied without building it; skipped.`); break; }
				let dest = s.dest;
				if (inJail) {
					// Files the jail stage adds under the prefix land in the system itself; others configure the jail.
					if (prefix && (dest + (dest.endsWith("/") ? "" : "/")).startsWith(prefix + "/")) dest = dest.slice(prefix.length) || "/";
					else if (dest.startsWith("/")) { if (/hook\.sh$/.test(dest)) note(`${name}: the jail's ${dest} isn't run (there's no jail).`); break; }
				}
				for (const src of s.srcs) {
					if (/^https?:\/\//.test(src)) { note(`${name}: ADD ${src}: boxes can't download at boot; skipped.`); continue; }
					const rel = src.replace(/^\.\/?/, "").replace(/\/+$/, "");
					const asDir = dest.endsWith("/") || s.srcs.length > 1;
					const one = ctx(rel);
					if (one && !(rel === "" || rel === ".")) {
						if (/\.(tar|tar\.gz|tgz)$/.test(rel) && s.op === "ADD") note(`${name}: ADD ${rel} unpacks an archive in Docker; here it's copied as the archive.`);
						const path = resolve(asDir || isDir(dest) ? `${dest.replace(/\/$/, "")}/${rel.split("/").pop()}` : dest);
						out.files.push(RangeBuilder.file(path, one, s.chmod, s.chown));
						copied.push(rel);
						continue;
					}
					const under = ctx.list(rel === "." ? "" : rel);
					if (!under.length) { note(`${name}: COPY ${src}: not among the imported files; skipped.`); continue; }
					for (const p of under) {
						const sub = rel && rel !== "." ? p.slice(rel.length + 1) : p;
						out.files.push(RangeBuilder.file(resolve(`${dest.replace(/\/$/, "")}/${sub}`), ctx(p), s.chmod, s.chown));
						copied.push(p);
					}
				}
				break;
			}
			case "RUN": {
				if (inJail) { note(`${name}: a RUN step in the jail stage (it sets up the jail) is skipped.`); break; }
				const kept = [];
				for (const part of s.arg.split(/\s*(?:&&|;)\s*/)) {
					const m = PKG_CMD.exec(part.trim());
					if (m) {
						for (const p of m[1].split(/\s+/).filter((x) => x && !x.startsWith("-"))) {
							const bare = p.replace(/[=<>].*$/, "");
							if (/^lib/.test(bare) && !(bare in NIX_NAMES)) { note(`${name}: library ${bare} isn't installed (Nix packages bring their own libraries).`); continue; }
							const nix = bare in NIX_NAMES ? NIX_NAMES[bare] : [bare];
							if (nix) out.packages.push(...nix);
						}
					} else if (/^(apt-get|apt|apk|yum|dnf)\s+(update|upgrade|clean|cache)|^rm -rf \/var\/(lib\/apt|cache)/.test(part.trim())) {
						// Package housekeeping: nothing to do.
					} else if (/\b(pip3?|npm|gem|go|cargo|curl|wget|git)\b.*\b(install|clone|get|http)/.test(part)) {
						kept.push(`# needs the internet, skipped: ${part.trim()}`);
						note(`${name}: RUN steps that download (pip, npm, curl, git…) can't run in a box: skipped. Put what they fetch in the box's files or Nix packages.`);
					} else if (part.trim()) kept.push(part.trim());
				}
				if (kept.length && workdir !== runDir) {
					run.push(`cd ${shq(workdir)}`);
					runDir = workdir;
				}
				run.push(...kept);
				break;
			}
		}
	}
	out.packages = [...new Set(out.packages)];
	if (out.packages.length) note(`${name}: distro packages (${out.packages.join(", ")}) come from Nix instead; names are guessed from the distro's.`);
	// The command: the jail's listener, or CMD/ENTRYPOINT as written.
	let command = null;
	if (jail) {
		const listen = jailCommand(jail);
		if (listen) {
			out.argv = listen.argv;
			out.packages.push("socat");
			out.ports.push(listen.port);
			for (const n of listen.notes) note(`${name}: ${n}`);
		} else note(`${name}: couldn't tell what the jail runs; set the box's command or startup script yourself.`);
	} else if (cmd || entry) {
		const argv = (x) => (x ? (x.json ?? [...shell, x.arg]) : []);
		const all = [...argv(entry), ...(entry && !entry.json ? [] : argv(cmd))];
		command = all.length >= 3 && all[0] === shell[0] && all[1] === shell[1] ? all[2] : joinArgs(all);
		if (entry) note(`${name}: ENTRYPOINT and CMD are run as one command (the image's own ENTRYPOINT doesn't apply).`);
	}
	if (user && command && !/^(root|0)$/.test(user)) command = `su -s /bin/sh ${user.split(":")[0]} -c ${shq(command)}`;
	out.run = run;
	out.cmd = command;
	out.workdir = jail ? "/" : workdir;
	out.notes = notes;
	out.platform = platformFor(text, ctx, copied, args);
	if (!Object.keys(out.env).length) delete out.env;
	return out;
}

/**
 * The jail's command as a socat listener: { port, argv, notes }. kCTF's
 * `socat TCP-LISTEN:port … EXEC:"… nsjail … -- cmd"` runs cmd in its folder;
 * pwn.red/jail runs /app/run in /app on JAIL_PORT (5000). socat's own
 * argv (no shell), so images without one (distroless) work too.
 */
export function jailCommand(jail, prefix = "") {
	const base = String(prefix).replace(/\/+$/, "");
	const cmd = jail.steps.filter((s) => s.op === "CMD").at(-1);
	const text = cmd ? (cmd.json ? cmd.json.join(" ") : cmd.arg) : "";
	const port = Number(/TCP-LISTEN:(\d+)/.exec(text)?.[1] ?? 0);
	const exec = /--\s+([^"'\n]+?)["']?\s*$/.exec(/EXEC:["']?([^\n]*)/.exec(text)?.[1] ?? "")?.[1]?.trim();
	const listen = (p, run, dir) => ({
		port: p,
		argv: [SOCAT, `TCP-LISTEN:${p},reuseaddr,fork`, `EXEC:${socatWord(run)},chdir=${socatWord(dir)},stderr`],
		notes: [],
	});
	if (port && exec) {
		const prog = splitArgs(exec)[0] ?? exec;
		return listen(port, exec, prog.includes("/") ? prog.slice(0, prog.lastIndexOf("/")) || "/" : "/");
	}
	if (JAIL_IMAGE.test(jail.image) && !/kctf/.test(jail.image)) {
		const env = Object.assign({}, ...jail.steps.filter((s) => s.op === "ENV").map((s) => s.env));
		const l = listen(Number(env.JAIL_PORT ?? 5000) || 5000, `${base}/app/run`, `${base}/app`);
		if (Number(env.JAIL_POW)) l.notes.push(`the jail's proof-of-work (JAIL_POW=${env.JAIL_POW}) is left out.`);
		return l;
	}
	return null;
}

/** Where a box's Nix programs are linked inside an image's root (box.js installPackages). */
const SOCAT = "/usr/local/bin/socat";
/** Text in a socat address: its separators (: , !) escaped. EXEC's spaces still split the command's arguments. */
const socatWord = (s) => String(s).replace(/([\\:,!])/g, "\\$1");

/** Whether an image is redpwn's pwn.red/jail (published as redpwn/jail too). */
export function isRedpwnJail(image) {
	return JAIL_IMAGE.test(String(image)) && !/kctf/.test(String(image));
}

/** redpwn's and kCTF's jail images. */
const JAIL_IMAGE = /(^|\/)(pwn\.red\/jail|redpwn\/jail)([:@]|$)|kctf-docker\/challenge|kctf.*nsjail/;

/**
 * A jail image's parts, or null: { jail (the last stage), whole (its COPY of
 * the jailed system), prefix (/srv, /chroot), inner (the jailed system: a
 * stage, or a stand-in stage for an image), innerName, fromImage }.
 * A jail image is one whose last stage is FROM a known jail image, or that
 * copies an earlier stage whole under a prefix.
 */
export function jailOf(stagesOrText, args = {}) {
	const stages = typeof stagesOrText === "string" ? parseStages(stagesOrText, args) : stagesOrText;
	const jail = stages.at(-1);
	if (!jail) return null;
	const whole = jail.steps.find((s) => s.op === "COPY" && s.from && s.srcs.length === 1 && /^\/?\.?$/.test(s.srcs[0].replace(/\/\.?$/, "")) && s.dest.replace(/\/+$/, ""));
	if (!whole) {
		// A jail image used as the base directly: the challenge's files are copied
		// onto it (COPY bin/* /srv/app/) with no separate system brought in. The
		// jail image's own filesystem is the system; the challenge lives under the
		// jail's root (/srv by convention), and the box runs it with socat instead
		// of the jail's nsjail entrypoint (which webrange can't run).
		if (JAIL_IMAGE.test(jail.image) && !/kctf/.test(jail.image)) {
			return { jail, whole: null, prefix: "/srv", inner: null, innerName: jail.image, fromImage: false, base: true };
		}
		return null;
	}
	const named = stages.find((s) => s !== jail && (s.name === whole.from?.toLowerCase() || String(s.index) === whole.from));
	if (!named && !JAIL_IMAGE.test(jail.image)) return null;
	const inner = named ?? { name: null, index: -1, image: whole.from, steps: [] };
	return { jail, whole, prefix: whole.dest.replace(/\/+$/, ""), inner, innerName: named ? (named.name ? `stage ${named.name}, ${named.image}` : named.image) : whole.from, fromImage: !named };
}

/** The stages a stage builds on (FROM <earlier stage>), oldest first, ending with it. */
function chainOf(stages, stage) {
	const chain = [];
	for (let s = stage; s; s = stages.find((x) => x.name === s.image && x.index < s.index)) chain.unshift(s);
	return chain;
}

/**
 * Whether a jail image's system can be translated (no build): the stages
 * behind it only copy files and set config (no RUN, no ADD, no COPY --from).
 */
export function jailTranslates(j, stages) {
	const steps = [...(j.fromImage ? [] : chainOf(stages, j.inner).flatMap((s) => s.steps)), ...j.jail.steps.filter((s) => s !== j.whole && (s.op === "COPY" || s.op === "ADD" || (s.op === "RUN" && s.arg.includes(j.prefix))))];
	return !steps.some((s) => s.op === "RUN" || s.op === "ADD" || s.op === "ONBUILD" || (s.op === "COPY" && s.from));
}

/**
 * A jail image's Dockerfile without the jail: the stages before it as
 * written, then a last stage FROM the jailed system with the jail stage's
 * files (those under the prefix) copied to the same places in it.
 * Returns { dockerfile, env (JAIL_ENV_*), notes }.
 */
export function unjailedDockerfile(text, j) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	let last = -1;
	for (let i = 0; i < lines.length; i++) if (/^\s*FROM\s/i.test(lines[i])) last = i;
	const out = [...lines.slice(0, Math.max(0, last))];
	while (out.length && !out.at(-1).trim()) out.pop();
	if (out.length) out.push("");
	const notes = [], env = {};
	const strip = (p) => {
		const d = p.endsWith("/") ? p : `${p}/`;
		return d.startsWith(`${j.prefix}/`) ? p.slice(j.prefix.length) || "/" : null;
	};
	out.push(`# The jail stage (${j.jail.image}), without the jail: its system with its files.`, `FROM ${j.whole.from}`);
	for (const s of j.jail.steps) {
		if (s === j.whole) continue;
		if (s.op === "COPY" || s.op === "ADD") {
			const dest = s.dest.startsWith("/") ? strip(s.dest) : s.dest;
			if (dest == null) continue; // the jail's own config (hook.sh, nsjail.cfg)
			const flags = [s.from && `--from=${s.from}`, s.chown && `--chown=${s.chown}`, s.chmod && `--chmod=${s.chmod}`].filter(Boolean);
			out.push(`${s.op} ${flags.map((f) => `${f} `).join("")}${JSON.stringify([...s.srcs, dest])}`);
		} else if (s.op === "WORKDIR") {
			const d = strip(s.arg.trim());
			if (d) out.push(`WORKDIR ${d}`);
		} else if (s.op === "ENV") {
			for (const [k, v] of Object.entries(s.env)) if (k.startsWith("JAIL_ENV_")) env[k.slice(9)] = v;
		} else if (s.op === "RUN") {
			// Steps on the jailed system (sed -i … /srv/app/run) run on it at its own paths; workarounds for the
			// jail's missing /proc or /dev don't apply (the box has both).
			const pre = j.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			if (new RegExp(`${pre}/(proc|dev|sys)\\b`).test(s.arg)) notes.push(`RUN ${s.arg.slice(0, 60)}: a workaround for the jail's missing /proc or /dev, skipped.`);
			else if (s.arg.includes(j.prefix)) out.push(`RUN ${s.arg.replace(new RegExp(`(?<![\\w./-])${pre}(?=/)`, "g"), "")}`);
			else notes.push(`RUN ${s.arg.slice(0, 60)}: configures the jail, skipped.`);
		}
	}
	return { dockerfile: `${out.join("\n")}\n`, env, notes };
}

/**
 * The platform a Dockerfile's image is for, when it says or its files tell:
 * FROM --platform on the last stage, else the architecture of the ELF
 * binaries it copies from the build context (a CTF's prebuilt x86-64
 * challenge binary). `files` are the context's paths it takes. Null when
 * nothing tells (the box's own arch then).
 */
export function platformFor(text, ctx, files, args = {}) {
	const lines = text.split(/\r?\n/).filter((l) => /^\s*FROM\s/i.test(l));
	const p = /--platform=(\S+)/i.exec(lines.at(-1) ?? "")?.[1];
	if (p && !/\$/.test(p)) return p.replace(/^linux\//, "");
	const seen = new Map();
	for (const f of files) {
		const a = elfArch(ctx(f));
		if (a) seen.set(a, (seen.get(a) ?? 0) + 1);
	}
	return [...seen].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
}

const isDir = (p) => p.endsWith("/") || p === "." || p === "/";
const shq = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** Dockerfile -> stages [{ name, index, image, steps: [{ op, arg, json?, env?, srcs?, dest?, from?, chown?, chmod? }] }]. */
export function parseStages(text, args = {}) {
	const vars = { ...args };
	const lines = [];
	let cur = "";
	let heredoc = null;
	for (const raw of text.split(/\r?\n/)) {
		if (heredoc) {
			cur += "\n" + raw;
			if (raw.trim() === heredoc) { lines.push(cur); cur = ""; heredoc = null; }
			continue;
		}
		if (!cur && /^\s*#/.test(raw)) continue;
		const l = raw.replace(/\s+$/, "");
		const hd = /<<-?["']?(\w+)["']?/.exec(l);
		if (/\\$/.test(l)) { cur += l.slice(0, -1) + " "; continue; }
		cur += l;
		if (hd && /^\s*(RUN|COPY)\b/i.test(cur)) { heredoc = hd[1]; continue; }
		if (cur.trim()) lines.push(cur.trim());
		cur = "";
	}
	if (cur.trim()) lines.push(cur.trim());
	const sub = (s) => s.replace(/\$\{(\w+)(?::-([^}]*))?\}|\$(\w+)/g, (m, a, def, b) => vars[a ?? b] ?? def ?? m);
	const stages = [];
	let st = null;
	for (const line of lines) {
		const m = /^(\w+)\s*(.*)$/s.exec(line);
		if (!m) continue;
		const op = m[1].toUpperCase();
		let arg = m[2];
		if (op === "ARG") {
			const [k, v] = arg.split("=");
			if (v != null && vars[k.trim()] == null) vars[k.trim()] = v.trim().replace(/^["']|["']$/g, "");
			continue;
		}
		arg = sub(arg);
		if (op === "FROM") {
			const f = /^(?:--platform=\S+\s+)?(\S+)(?:\s+as\s+(\S+))?/i.exec(arg);
			st = { name: f?.[2] ?? null, index: stages.length, image: f?.[1] ?? "scratch", steps: [] };
			stages.push(st);
			continue;
		}
		if (!st) continue;
		const step = { op, arg };
		if (/^\s*\[/.test(arg)) {
			try { step.json = JSON.parse(arg); } catch {}
		}
		if (op === "ENV") {
			step.env = {};
			if (/^\S+\s+[^=]*$/.test(arg) && !/^\S+=/.test(arg)) {
				const [k, ...v] = arg.split(/\s+/);
				step.env[k] = v.join(" ");
			} else for (const kv of splitArgs(arg)) {
				const i = kv.indexOf("=");
				if (i > 0) step.env[kv.slice(0, i)] = kv.slice(i + 1);
			}
		}
		if (op === "COPY" || op === "ADD") {
			const parts = step.json ?? splitArgs(arg);
			const flags = parts.filter((p) => p.startsWith("--"));
			const rest = parts.filter((p) => !p.startsWith("--"));
			for (const f of flags) {
				const [k, v] = f.slice(2).split("=");
				if (k === "from") step.from = v;
				if (k === "chown") step.chown = v;
				if (k === "chmod") step.chmod = v;
			}
			step.dest = rest.pop() ?? "/";
			step.srcs = rest;
		}
		st.steps.push(step);
	}
	return stages;
}

/**
 * A box's startup: `run` (RUN steps, shell lines) and `cmd` (its service,
 * one shell line). An image box's command starts before its startup
 * script, and RUN steps have to happen first: so with RUN steps both go in
 * the script and the image's command does nothing.
 */
export function startup(box, run, cmd, workdir = "/") {
	const line = cmd && (workdir && workdir !== "/" ? `cd ${shq(workdir)} && exec ${cmd}` : cmd);
	if (run?.length) {
		box.init = [...run, ...(cmd ? [workdir && workdir !== "/" ? line : `cd / && exec ${cmd}`] : [])].join("\n");
		if (box.image) box.command = "true";
	} else if (cmd) {
		if (box.image) box.command = line;
		else box.init = line;
	}
	return box;
}

/** Whether a Dockerfile is a jail image (jailOf). */
export function isJail(text, args = {}) {
	return !!jailOf(text, args);
}

/**
 * A Dockerfile and its context as a box's `build:`: the context files are
 * those its COPY and ADD steps take (the whole folder for COPY .), less what
 * .dockerignore leaves out. Returns { build, ports (EXPOSEd), platform
 * (platformFor, or null) }.
 */
export function buildFor(text, ctx, { args = {}, target = null } = {}) {
	let ins = [];
	try {
		ins = parseDockerfile(text);
	} catch {}
	const srcs = [];
	// EXPOSE with ARGs substituted (the last stage's).
	const ports = (parseStages(text, args).at(-1)?.steps ?? []).filter((s) => s.op === "EXPOSE").flatMap((s) => s.arg.split(/\s+/).map((p) => parseInt(p, 10)).filter(Boolean));
	for (const i of ins) {
		if ((i.op !== "COPY" && i.op !== "ADD") || i.flags.from || i.heredocs.length) continue;
		const w = i.json ?? i.args.split(/\s+/).filter(Boolean);
		for (const s of w.slice(0, -1)) if (!/^https?:\/\//.test(s)) srcs.push(s.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, ""));
	}
	// .dockerignore: the last pattern that matches decides, and "!pattern" brings a path back.
	const rules = (asTextOrNull(ctx(".dockerignore")) ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
		.map((l) => ({ keep: l.startsWith("!"), g: l.replace(/^!/, "").trim().replace(/^\/+|\/+$/g, "").replace(/^\.\//, "") })).filter((r) => r.g);
	const matches = (g, p) => g === "*" || g === "**" || globMatch(g, p) || p.startsWith(`${g}/`) || (g.startsWith("**/") && (globMatch(g.slice(3), p.split("/").pop()) || globMatch(g.slice(3), p)))
		|| (hasGlob(g) && p.split("/").some((_, i, a) => globMatch(g, a.slice(0, i + 1).join("/"))));
	const ignored = (p) => {
		let out = false;
		for (const r of rules) if (matches(r.g, p)) out = !r.keep;
		return out;
	};
	const wanted = (p) => srcs.some((s) => {
		if (s === "" || s === ".") return true;
		if (p === s || p.startsWith(`${s}/`)) return true;
		if (!hasGlob(s)) return false;
		const parts = p.split("/");
		const depth = s.split("/").length;
		return parts.length >= depth && globMatch(s, parts.slice(0, depth).join("/"));
	});
	const context = [];
	for (const p of ctx.list("")) {
		if (!wanted(p) || ignored(p) || p === ".dockerignore") continue;
		const bytes = ctx(p);
		if (!bytes) continue;
		const f = RangeBuilder.file(p, bytes);
		context.push(f);
	}
	const platform = platformFor(text, ctx, context.map((f) => f.path), args);
	const build = { dockerfile: text.endsWith("\n") ? text : `${text}\n` };
	if (context.length) build.context = context;
	const a = Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)));
	if (Object.keys(a).length) build.args = a;
	if (target) build.target = String(target);
	return { build, ports, platform };
}

function asTextOrNull(b) {
	if (!b) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(b);
	} catch {
		return null;
	}
}
