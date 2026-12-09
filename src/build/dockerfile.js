// A Dockerfile, parsed the way BuildKit reads it, for real builds
// (builder.js): parser directives (# escape=), line continuations,
// comments, heredocs (RUN <<EOF), JSON (exec) and shell forms, instruction
// flags (--from=, --chown=, --mount=, ...), ARG scoping (global ARGs for
// FROM lines, stage ARGs after), and variable substitution ($VAR,
// ${VAR}, ${VAR:-word}, ${VAR:+word}) in the instructions that take it.

/** Instructions whose arguments get variable substitution. */
const SUBSTITUTED = new Set(["ADD", "COPY", "ENV", "EXPOSE", "FROM", "LABEL", "STOPSIGNAL", "USER", "VOLUME", "WORKDIR", "ONBUILD", "ARG"]);
/** Instructions that can carry heredocs. */
const HEREDOC = new Set(["RUN", "COPY", "ADD"]);

/**
 * Parse Dockerfile text into instructions:
 * [{ op, line, raw, args (text after flags), flags: { name: value | [values] }, json: string[] | null, heredocs: [{ name, body, chomp }] }].
 */
export function parseDockerfile(text) {
	const lines = String(text ?? "").replace(/^﻿/, "").split(/\r?\n/);
	let escape = "\\";
	// Parser directives: only at the very top, before any comment or instruction.
	for (const l of lines) {
		const m = /^\s*#\s*([a-zA-Z]+)\s*=\s*(\S+)\s*$/.exec(l);
		if (!m) break;
		if (m[1].toLowerCase() === "escape" && (m[2] === "`" || m[2] === "\\")) escape = m[2];
	}
	const out = [];
	let i = 0;
	while (i < lines.length) {
		const start = i;
		let cur = "";
		// One logical line: comment lines inside a continuation are dropped, empty ones too.
		for (;;) {
			if (i >= lines.length) break;
			const raw = lines[i++];
			if (/^\s*#/.test(raw)) {
				if (!cur) break; // a comment line of its own
				continue; // inside a continuation: dropped
			}
			const t = raw.replace(/\s+$/, "");
			if (cur && !t.trim()) continue;
			if (t.endsWith(escape) && !t.endsWith(escape + escape)) {
				cur += t.slice(0, -1);
				continue;
			}
			cur += t;
			break;
		}
		if (!cur.trim()) continue;
		const m = /^\s*([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(cur);
		if (!m) throw new Error(`line ${start + 1}: can't read "${cur.trim().slice(0, 40)}"`);
		const op = m[1].toUpperCase();
		let rest = (m[2] ?? "").trim();
		const ins = { op, line: start + 1, raw: cur.trim(), flags: {}, json: null, heredocs: [], escape };
		// Flags: --name=value (or --name alone) before the arguments.
		if (op !== "ARG" && op !== "ENV" && op !== "LABEL") {
			for (;;) {
				const f = /^--([a-z-]+)(?:=((?:"[^"]*"|'[^']*'|\S)*))?\s*/.exec(rest);
				if (!f) break;
				const v = f[2] == null ? "true" : f[2].replace(/^"(.*)"$|^'(.*)'$/, "$1$2");
				const k = f[1];
				if (k in ins.flags) ins.flags[k] = [].concat(ins.flags[k], v);
				else ins.flags[k] = v;
				rest = rest.slice(f[0].length);
			}
		}
		// Heredocs: <<EOF, <<-EOF, <<"EOF" (quoted: no expansion); their bodies follow the line.
		if (HEREDOC.has(op)) {
			const re = /<<(-?)(["']?)([A-Za-z_][\w.-]*)\2/g;
			let h;
			while ((h = re.exec(rest))) {
				const body = [];
				const strip = (l) => (h[1] ? l.replace(/^\t+/, "") : l);
				while (i < lines.length && strip(lines[i]) !== h[3]) body.push(strip(lines[i++]));
				if (i >= lines.length) throw new Error(`line ${start + 1}: heredoc ${h[3]} has no end`);
				i++;
				ins.heredocs.push({ name: h[3], body: body.join("\n") + "\n", quoted: !!h[2] });
			}
		}
		if (/^\[/.test(rest)) {
			try {
				const j = JSON.parse(rest);
				if (Array.isArray(j) && j.every((x) => typeof x === "string")) ins.json = j;
			} catch {}
		}
		ins.args = rest;
		out.push(ins);
	}
	return out;
}

/**
 * Expand variables in `s` (vars: name -> value) and split it into words
 * the way BuildKit's shell lexer does for instruction arguments: quotes
 * group and are removed, the escape character escapes, $ in single quotes
 * stays. `split: false` keeps one word (whitespace kept).
 */
export function words(s, vars = {}, { escape = "\\", split = true } = {}) {
	const out = [];
	let w = "", has = false, i = 0;
	const lookup = (name) => (Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined);
	const dollar = () => {
		// at s[i] === "$"
		const c = s[i + 1];
		if (c === "{") {
			const end = matchBrace(s, i + 1);
			if (end < 0) { i++; return "$"; }
			const inner = s.slice(i + 2, end);
			i = end + 1;
			const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])([\s\S]*))?$/.exec(inner);
			if (!m) return "";
			const v = lookup(m[1]);
			if (!m[2]) return v ?? "";
			const word = words(m[3], vars, { escape, split: false })[0] ?? "";
			const set = m[2].startsWith(":") ? v != null && v !== "" : v != null;
			return m[2].endsWith("-") ? (set ? v : word) : (set ? word : "");
		}
		const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i + 1));
		if (!m) { i++; return "$"; }
		i += 1 + m[0].length;
		return lookup(m[0]) ?? "";
	};
	while (i < s.length) {
		const c = s[i];
		if (c === escape && i + 1 < s.length) {
			w += s[i + 1];
			has = true;
			i += 2;
		} else if (c === "'") {
			const end = s.indexOf("'", i + 1);
			const stop = end < 0 ? s.length : end;
			w += s.slice(i + 1, stop);
			has = true;
			i = stop + 1;
		} else if (c === '"') {
			has = true;
			i++;
			while (i < s.length && s[i] !== '"') {
				if (s[i] === escape && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === escape || s[i + 1] === "$")) { w += s[i + 1]; i += 2; }
				else if (s[i] === "$") w += dollar();
				else w += s[i++];
			}
			i++;
		} else if (c === "$") {
			w += dollar();
			has = true;
		} else if (split && /\s/.test(c)) {
			if (has || w) out.push(w);
			w = "";
			has = false;
			i++;
		} else {
			w += c;
			has = true;
			i++;
		}
	}
	if (has || w || !split) out.push(w);
	return out;
}

function matchBrace(s, open) {
	let depth = 0;
	for (let j = open; j < s.length; j++) {
		if (s[j] === "{") depth++;
		else if (s[j] === "}" && --depth === 0) return j;
	}
	return -1;
}

/** Substitute variables in one instruction's arguments where Docker does. */
export const substitutes = (op) => SUBSTITUTED.has(op);

/** KEY=value pairs (ENV, LABEL, ARG), or the legacy "KEY value" form for ENV/LABEL. */
export function pairs(ins, vars) {
	const args = ins.args;
	if ((ins.op === "ENV" || ins.op === "LABEL") && !/^\s*("[^"]*"|'[^']*'|[^\s="']+)=/.test(args)) {
		const m = /^(\S+)\s+([\s\S]*)$/.exec(args.trim());
		if (!m) throw new Error(`line ${ins.line}: ${ins.op} needs a value`);
		return [[m[1], words(m[2], vars, { escape: ins.escape, split: false })[0].trim()]];
	}
	const out = [];
	for (const w of words(args, vars, { escape: ins.escape })) {
		const eq = w.indexOf("=");
		if (eq < 0) out.push([w, null]);
		else out.push([w.slice(0, eq), w.slice(eq + 1)]);
	}
	return out;
}

/**
 * Split instructions into stages: { index, name, from, platform, ins: [...] },
 * plus the ARGs before the first FROM: [[name, default | null]].
 */
export function stagesOf(instructions) {
	const globals = [];
	const stages = [];
	for (const ins of instructions) {
		if (ins.op === "FROM") {
			const w = ins.args.split(/\s+/).filter(Boolean);
			const as = w.length >= 3 && w[1].toLowerCase() === "as" ? w[2].toLowerCase() : null;
			stages.push({ index: stages.length, name: as, from: w[0] ?? "scratch", platform: ins.flags.platform ?? null, line: ins.line, ins: [] });
		} else if (!stages.length) {
			if (ins.op === "ARG") globals.push(ins);
			else throw new Error(`line ${ins.line}: ${ins.op} before the first FROM`);
		} else stages.at(-1).ins.push(ins);
	}
	if (!stages.length) throw new Error("the Dockerfile has no FROM");
	return { globals, stages };
}

/**
 * Go's filepath.Match, which COPY sources use: * and ? within a path
 * segment, [...] classes, \\ escapes.
 */
export function globMatch(pattern, name) {
	let re = "^";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else if (c === "[") {
			const end = pattern.indexOf("]", i + 1);
			if (end < 0) { re += "\\["; continue; }
			let cls = pattern.slice(i + 1, end);
			if (cls.startsWith("^")) cls = "!" + cls.slice(1);
			re += cls.startsWith("!") ? `[^${cls.slice(1).replace(/\\/g, "\\\\")}]` : `[${cls.replace(/\\/g, "\\\\")}]`;
			i = end;
		} else if (c === "\\" && i + 1 < pattern.length) re += pattern[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
		else re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	}
	try {
		return new RegExp(re + "$").test(name);
	} catch {
		return pattern === name;
	}
}

export const hasGlob = (s) => /[*?[]/.test(s);
