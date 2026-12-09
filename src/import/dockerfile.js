// Dockerfiles in imports. Most become a box's `build:` (the Dockerfile and
// the build context files it copies), built for real in the page
// (src/build/): buildFor() below.
//
// Jail images are the exception: kCTF's nsjail image and pwn.red/jail
// sandbox the challenge with namespaces a box doesn't give, so they are
// translated instead (translateDockerfile), as near as a browser gets
// without building them: FROM is the box's image, COPY/ADD from the build context become box
// files, ENV its environment, package installs (apt, apk, yum, dnf) Nix
// packages, other RUN steps and the CMD the box's startup script. Docker
// builds with network access; boxes have none, so a RUN that downloads
// can't work and is kept only as a comment.
//
// Multi-stage jail images (kCTF's nsjail challenge image, redpwn's
// pwn.red/jail) put the real system in an earlier stage and copy it under
// /chroot or /srv: that stage is the box, and the jail's TCP listener
// becomes a socat (from Nix) on the same port.

import { RangeBuilder } from "./build.js";
import { globMatch, hasGlob, parseDockerfile } from "../build/dockerfile.js";
import { splitArgs, joinArgs } from "../range.js";

/** Distro package names that are called something else in nixpkgs (null: nothing to install). */
const NIX_NAMES = {
	"build-essential": ["gcc", "gnumake"], "python3-pip": null, "python-pip": null, "py3-pip": null, "python3-dev": null, "python3-venv": null,
	"netcat": ["netcat-gnu"], "netcat-traditional": ["netcat-gnu"], "ncat": ["nmap"], "openssh-server": ["openssh"], "openssh-client": ["openssh"],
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
	// Jail images: the real system is an earlier stage copied whole under a prefix.
	const whole = stage.steps.find((s) => (s.op === "COPY") && s.from && s.srcs.length === 1 && /^\/?$/.test(s.srcs[0].replace(/\/\.?$/, "")) );
	if (whole && stages.find((s) => s.name === whole.from || String(s.index) === whole.from)) {
		const inner = stages.find((s) => s.name === whole.from || String(s.index) === whole.from);
		prefix = whole.dest.replace(/\/+$/, "");
		jail = stage;
		stage = inner;
		note(`${name}: ${jail.image} is a sandbox (jail) image; the box runs the system it jails (${inner.image}) directly, with no sandbox.`);
	}
	const out = { image: stage.image, files: [], env: {}, packages: [], ports: [] };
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
			case "WORKDIR": if (!inJail) workdir = resolve(s.arg); break;
			case "USER": if (!inJail) user = s.arg.trim(); break;
			case "ENV": if (!inJail) Object.assign(out.env, s.env); break;
			case "EXPOSE": out.ports.push(...s.arg.split(/\s+/).map((p) => parseInt(p, 10)).filter(Boolean)); break;
			case "SHELL": shell = s.json ?? shell; break;
			case "CMD": cmd = s; break;
			case "ENTRYPOINT": entry = s; break;
			case "COPY": case "ADD": {
				if (inJail && s.from) break;
				if (s.from) { note(`${name}: COPY --from=${s.from} (a file from another build stage or image) can't be copied without building it; skipped.`); break; }
				let dest = s.dest;
				if (inJail) {
					// Files the jail stage adds under the prefix land in the system itself.
					if (prefix && dest.startsWith(prefix + "/")) dest = dest.slice(prefix.length);
					else break;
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
						continue;
					}
					const under = ctx.list(rel === "." ? "" : rel);
					if (!under.length) { note(`${name}: COPY ${src}: not among the imported files; skipped.`); continue; }
					for (const p of under) {
						const sub = rel && rel !== "." ? p.slice(rel.length + 1) : p;
						out.files.push(RangeBuilder.file(resolve(`${dest.replace(/\/$/, "")}/${sub}`), ctx(p), s.chmod, s.chown));
					}
				}
				break;
			}
			case "RUN": {
				if (inJail) break;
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
			command = listen.command;
			out.packages.push("socat");
			out.ports.push(listen.port);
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
	if (!Object.keys(out.env).length) delete out.env;
	return out;
}

/** The jail's command as a socat listener: kCTF's `socat TCP-LISTEN:port … EXEC:"… -- cmd"`, or pwn.red/jail's /srv/app/run on 5000. */
function jailCommand(jail) {
	const cmd = jail.steps.filter((s) => s.op === "CMD").at(-1);
	const text = cmd ? (cmd.json ? cmd.json.join(" ") : cmd.arg) : "";
	const port = Number(/TCP-LISTEN:(\d+)/.exec(text)?.[1] ?? 0);
	const exec = /--\s+([^"'\n]+?)["']?\s*$/.exec(/EXEC:["']?([^\n]*)/.exec(text)?.[1] ?? "")?.[1]?.trim();
	if (port && exec) return { port, command: `socat TCP-LISTEN:${port},reuseaddr,fork EXEC:${shq(exec)},stderr` };
	if (/pwn\.red\/jail/.test(jail.image)) {
		const env = Object.assign({}, ...jail.steps.filter((s) => s.op === "ENV").map((s) => s.env));
		const p = Number(env.JAIL_PORT ?? 5000);
		return { port: p, command: `socat TCP-LISTEN:${p},reuseaddr,fork EXEC:/app/run,stderr` };
	}
	return null;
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

/** Whether a Dockerfile is a jail image (its last stage copies a whole earlier stage under a prefix). */
export function isJail(text, args = {}) {
	const stages = parseStages(text, args);
	const last = stages.at(-1);
	if (!last) return false;
	const whole = last.steps.find((s) => s.op === "COPY" && s.from && s.srcs.length === 1 && /^\/?$/.test(s.srcs[0].replace(/\/\.?$/, "")));
	return !!(whole && stages.some((s) => s.name === whole.from || String(s.index) === whole.from)) || /pwn\.red\/jail|kctf.*nsjail/.test(last.image);
}

/**
 * A Dockerfile and its context as a box's `build:`: the context files are
 * those its COPY and ADD steps take (the whole folder for COPY .), less what
 * .dockerignore leaves out. Returns { build, ports } (EXPOSEd ports).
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
	const ignore = (asTextOrNull(ctx(".dockerignore")) ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("!")).map((l) => l.replace(/^\/+|\/+$/g, ""));
	const ignored = (p) => ignore.some((g) => globMatch(g, p) || p.startsWith(`${g}/`) || (g.startsWith("**/") && globMatch(g.slice(3), p.split("/").pop())));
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
	const build = { dockerfile: text.endsWith("\n") ? text : `${text}\n` };
	if (context.length) build.context = context;
	const a = Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)));
	if (Object.keys(a).length) build.args = a;
	if (target) build.target = String(target);
	return { build, ports };
}

function asTextOrNull(b) {
	if (!b) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(b);
	} catch {
		return null;
	}
}
