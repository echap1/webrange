// Vulhub (github.com/vulhub/vulhub): hundreds of vulnerable apps, one folder
// per CVE (<app>/<CVE>/) with a docker-compose.yml and a README that walks
// through the exploit. Its environments.toml lists every one (name, CVEs,
// app, folder, tags), so the whole catalog is one file from the raw host and
// costs no API calls; a README is fetched when one is opened.
//
//   await vulhubCatalog(repo)   -> { tags, environments: [{ name, cve: [], app, path, tags: [] }] }
//   parseToml(text)             -> the subset of TOML environments.toml uses
//   (READMEs render with ui/markdown.js)

/**
 * TOML as environments.toml writes it: `key = value` lines, [table] and
 * [[array of tables]] headers, values that are strings, numbers, booleans,
 * arrays (over several lines too) and inline tables. # comments.
 */
export function parseToml(text) {
	const root = {};
	let cur = root, i = 0;
	const s = String(text);
	const err = (msg) => { throw new Error(`environments.toml: ${msg} (line ${s.slice(0, i).split("\n").length})`); };
	const skip = (nl = true) => {
		for (;;) {
			while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || (nl && s[i] === "\n"))) i++;
			if (s[i] === "#") { while (i < s.length && s[i] !== "\n") i++; continue; }
			return;
		}
	};
	const key = () => {
		skip(false);
		if (s[i] === '"' || s[i] === "'") return str();
		const m = /^[\w-]+/.exec(s.slice(i));
		if (!m) err("expected a key");
		i += m[0].length;
		return m[0];
	};
	const dotted = () => {
		const parts = [key()];
		for (skip(false); s[i] === "."; skip(false)) { i++; parts.push(key()); }
		return parts;
	};
	const str = () => {
		const q = s[i++];
		let out = "";
		while (i < s.length && s[i] !== q) {
			if (q === '"' && s[i] === "\\") {
				const c = s[++i];
				if (c === "u" || c === "U") {
					const n = c === "u" ? 4 : 8;
					out += String.fromCodePoint(parseInt(s.slice(i + 1, i + 1 + n), 16));
					i += n + 1;
					continue;
				}
				out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }[c] ?? c;
				i++;
				continue;
			}
			if (s[i] === "\n") err("unterminated string");
			out += s[i++];
		}
		if (s[i] !== q) err("unterminated string");
		i++;
		return out;
	};
	const value = () => {
		skip(false);
		const c = s[i];
		if (c === '"' || c === "'") return str();
		if (c === "[") {
			i++;
			const out = [];
			for (skip(); s[i] !== "]"; skip()) {
				out.push(value());
				skip();
				if (s[i] === ",") i++;
				else if (s[i] !== "]") err("expected , or ]");
			}
			i++;
			return out;
		}
		if (c === "{") {
			i++;
			const out = {};
			for (skip(false); s[i] !== "}"; skip(false)) {
				const k = dotted();
				skip(false);
				if (s[i++] !== "=") err("expected =");
				setIn(out, k, value());
				skip(false);
				if (s[i] === ",") i++;
				else if (s[i] !== "}") err("expected , or }");
			}
			i++;
			return out;
		}
		const m = /^[^\s,\]}#]+/.exec(s.slice(i));
		if (!m) err("expected a value");
		i += m[0].length;
		if (m[0] === "true" || m[0] === "false") return m[0] === "true";
		const n = Number(m[0].replace(/_/g, ""));
		return Number.isNaN(n) ? m[0] : n;
	};
	const setIn = (obj, path, v) => {
		const last = path.at(-1);
		for (const p of path.slice(0, -1)) obj = obj[p] ??= {};
		obj[last] = v;
	};
	const tableAt = (path, arr) => {
		let obj = root;
		for (const p of path.slice(0, -1)) { obj = obj[p] ??= {}; if (Array.isArray(obj)) obj = obj.at(-1); }
		const last = path.at(-1);
		if (arr) { const t = {}; (obj[last] ??= []).push(t); return t; }
		return obj[last] ??= {};
	};
	for (skip(); i < s.length; skip()) {
		if (s[i] === "[") {
			const arr = s[i + 1] === "[";
			i += arr ? 2 : 1;
			const path = dotted();
			skip(false);
			if (s.slice(i, i + (arr ? 2 : 1)) !== (arr ? "]]" : "]")) err("expected ]");
			i += arr ? 2 : 1;
			cur = tableAt(path, arr);
			continue;
		}
		const k = dotted();
		skip(false);
		if (s[i++] !== "=") err("expected =");
		setIn(cur, k, value());
		skip(false);
		if (i < s.length && s[i] !== "\n") err("expected a new line");
	}
	return root;
}

const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** The catalog of a Vulhub repository (a GitHubRepo), from its environments.toml on the raw host. */
export async function vulhubCatalog(repo) {
	const toml = parseToml(new TextDecoder().decode(await repo.raw("environments.toml")));
	const environments = list(toml.environment)
		.filter((e) => e && typeof e.path === "string")
		.map((e) => ({ name: String(e.name ?? e.path), cve: list(e.cve).map(String), app: String(e.app ?? e.path.split("/")[0]), path: e.path.replace(/^\/+|\/+$/g, ""), tags: list(e.tags).map(String) }))
		.sort((a, b) => a.app.localeCompare(b.app, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path, undefined, { numeric: true }));
	const tags = [...new Set(environments.flatMap((e) => e.tags))].sort();
	return { tags, environments };
}

/** Does an environment match every word of a filter (name, CVE, app, folder or tag)? */
export function vulhubMatch(env, words) {
	const hay = [env.name, env.app, env.path, ...env.cve, ...env.tags].join(" ").toLowerCase();
	return words.every((w) => hay.includes(w));
}
