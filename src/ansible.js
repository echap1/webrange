// Ansible provisioning: the range's `ansible:` section, a playbook and the
// files around it (roles, templates, group_vars, ansible.cfg), run on the
// boxes it targets as they boot, the way KYPO and Vagrant ranges set up
// their machines.
//
//   ansible:
//     playbook: site.yml                 # among files (default: site.yml, playbook.yml, main.yml, ...)
//     files: [{ path: "site.yml", content | base64, mode? }]   # paths relative to the project
//     groups: { web: [web1, web2], lab: [web, db] }            # members are boxes or other groups
//     vars: { key: value }               # extra vars (-e), the highest precedence
//     limit: "web:db"                    # only these boxes run it (a host pattern, like --limit)
//
// Each box runs its own part of the play with Ansible on the box itself
// (connection local, `--limit <box>`), against an inventory of the whole
// range made here: every box with its address, the groups above, and a
// group per network. There is no SSH and no controller box; a play that
// targets several hosts runs on each of them, at the same time. Nothing
// here imports the YAML parser, so range.js (and plain node) can use it;
// targetsOf takes one.

/** Where the project goes in a box (an image box: inside the image). */
export const ANSIBLE_DIR = "/etc/webrange/ansible";
/** The Nix package that brings ansible-playbook (ansible-core and the community collections). */
export const ANSIBLE_PACKAGE = "ansible";
/** The run's output, in the box (the image's root for image boxes). */
export const ANSIBLE_LOG = "/var/log/webrange-ansible.log";
/** Playbook names tried, in order, when `playbook:` isn't given. */
const DEFAULT_PLAYBOOKS = ["site.yml", "site.yaml", "playbook.yml", "playbook.yaml", "main.yml", "main.yaml"];

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const REL_PATH_RE = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\0]*[^/\0]$/;

/** The playbook path the section runs, or null when there is none. */
export function playbookOf(ans) {
	if (!ans) return null;
	if (ans.playbook) return String(ans.playbook).replace(/^\.\//, "");
	const paths = (ans.files ?? []).map((f) => f.path);
	return DEFAULT_PLAYBOOKS.find((p) => paths.includes(p)) ?? paths.find((p) => /^[^/]+\.ya?ml$/.test(p) && !/^(requirements|galaxy)\.ya?ml$/.test(p)) ?? null;
}

/** A network's group name: dashes become underscores (Ansible warns about dashes in group names). */
export const netGroup = (name) => String(name).replace(/-/g, "_");

/**
 * Group name -> Set of box names: the config's groups (members that are
 * groups expand), one per network, `all`, and `ungrouped`.
 */
export function groupsOf(spec) {
	const ans = spec.ansible ?? {};
	const boxes = (spec.boxes ?? []).map((b) => b.name);
	const out = new Map([["all", new Set(boxes)]]);
	for (const n of spec.networks ?? []) out.set(netGroup(n.name), new Set(spec.boxes.filter((b) => (b.nics ?? []).some((c) => c.net === n.name)).map((b) => b.name)));
	const own = ans.groups ?? {};
	const expand = (g, seen) => {
		const set = new Set();
		for (const m of own[g] ?? []) {
			if (Object.hasOwn(own, m) && !boxes.includes(m)) {
				if (!seen.has(m)) for (const x of expand(m, new Set([...seen, m]))) set.add(x);
			} else set.add(String(m));
		}
		return set;
	};
	for (const g of Object.keys(own)) out.set(g, expand(g, new Set([g])));
	const grouped = new Set(Object.keys(own).flatMap((g) => [...out.get(g)]));
	out.set("ungrouped", new Set(boxes.filter((b) => !grouped.has(b))));
	return out;
}

/**
 * The inventory every box gets (YAML inventory, written as JSON): each box
 * with ansible_host (its first address), run locally with the Python
 * Ansible itself runs on; the config's groups as groups (with children for
 * member groups); a group per network.
 */
export function inventoryOf(spec) {
	const own = spec.ansible?.groups ?? {};
	const boxes = spec.boxes ?? [];
	const names = new Set(boxes.map((b) => b.name));
	const hosts = Object.fromEntries(boxes.map((b) => [b.name, b.nics?.[0]?.ip ? { ansible_host: b.nics[0].ip } : {}]));
	const children = {};
	for (const n of spec.networks ?? []) {
		const members = boxes.filter((b) => (b.nics ?? []).some((c) => c.net === n.name)).map((b) => b.name);
		if (!Object.hasOwn(own, netGroup(n.name))) children[netGroup(n.name)] = { hosts: Object.fromEntries(members.map((m) => [m, {}])) };
	}
	for (const [g, members] of Object.entries(own)) {
		const list = (members ?? []).map(String);
		const sub = list.filter((m) => !names.has(m) && Object.hasOwn(own, m) && m !== g);
		children[g] = {
			...(list.some((m) => names.has(m)) ? { hosts: Object.fromEntries(list.filter((m) => names.has(m)).map((m) => [m, {}])) } : {}),
			...(sub.length ? { children: Object.fromEntries(sub.map((m) => [m, {}])) } : {}),
		};
	}
	return JSON.stringify({
		all: {
			hosts,
			vars: { ansible_connection: "local", ansible_python_interpreter: "{{ ansible_playbook_python }}" },
			children,
		},
	}, null, 1);
}

/**
 * The boxes a host pattern names (Ansible's rules: `,` or `:` between
 * terms, `!` excludes, `&` intersects, `*` wildcards, `~` regexes,
 * `[i]` / `[i:j]` subscripts). Anything it can't follow (templates,
 * subscripts' exact slices) errs towards more boxes: --limit skips the rest.
 */
export function matchPattern(pattern, groups) {
	const all = groups.get("all");
	const pats = (Array.isArray(pattern) ? pattern : [pattern]).map((p) => String(p ?? "")).join(",");
	if (/\{\{|\{%/.test(pats)) return new Set(all);
	const terms = pats.split(/,|:(?![^[]*\])/).map((t) => t.trim()).filter(Boolean);
	const one = (t) => {
		t = t.replace(/\[[^\]]*\]$/, "");
		if (t === "all" || t === "*") return new Set(all);
		if (t.startsWith("~")) {
			let re;
			try { re = new RegExp(t.slice(1)); } catch { return new Set(all); }
			const out = new Set([...all].filter((h) => re.test(h)));
			for (const [g, m] of groups) if (re.test(g)) for (const h of m) out.add(h);
			return out;
		}
		if (/[*?]/.test(t)) {
			const re = new RegExp(`^${t.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
			const out = new Set([...all].filter((h) => re.test(h)));
			for (const [g, m] of groups) if (re.test(g)) for (const h of m) out.add(h);
			return out;
		}
		if (groups.has(t)) return new Set(groups.get(t));
		return new Set(all.has(t) ? [t] : []);
	};
	let out = new Set();
	const pos = terms.filter((t) => !/^[!&]/.test(t));
	for (const t of pos) for (const h of one(t)) out.add(h);
	if (!pos.length) out = new Set(all);
	for (const t of terms.filter((t) => t.startsWith("&"))) {
		const keep = one(t.slice(1));
		out = new Set([...out].filter((h) => keep.has(h)));
	}
	for (const t of terms.filter((t) => t.startsWith("!"))) for (const h of one(t.slice(1))) out.delete(h);
	return out;
}

/**
 * The boxes the playbook runs on: the hosts of each of its plays, through
 * import_playbook into the project's other files. `parse` is a YAML
 * parser (text -> value). When a play can't be read, every box: the run
 * itself (--limit) is the exact answer, this only spares boxes the
 * download.
 */
export function targetsOf(spec, parse) {
	const ans = spec.ansible;
	const groups = groupsOf(spec);
	const all = groups.get("all");
	const main = playbookOf(ans);
	if (!main) return new Set();
	const files = new Map((ans.files ?? []).map((f) => [f.path, f]));
	const out = new Set();
	const seen = new Set();
	const walk = (path) => {
		if (seen.has(path)) return true;
		seen.add(path);
		const f = files.get(path);
		if (!f) return false;
		let doc;
		try {
			doc = parse(f.base64 != null ? new TextDecoder().decode(Uint8Array.from(atob(String(f.base64).replace(/\s+/g, "")), (c) => c.charCodeAt(0))) : f.content ?? "");
		} catch {
			return false;
		}
		if (!Array.isArray(doc)) return false;
		const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
		for (const play of doc) {
			if (!play || typeof play !== "object") return false;
			const imp = play.import_playbook ?? play["ansible.builtin.import_playbook"];
			if (imp != null) {
				if (/\{\{/.test(String(imp)) || !walk(normalize(dir + String(imp)))) return false;
				continue;
			}
			if (play.hosts == null) return false;
			for (const h of matchPattern(play.hosts, groups)) out.add(h);
		}
		return true;
	};
	const hit = walk(normalize(main)) ? out : new Set(all);
	if (ans.limit == null || String(ans.limit).trim() === "") return hit;
	const only = matchPattern(String(ans.limit), groups);
	return new Set([...hit].filter((b) => only.has(b)));
}

/** a/./b/../c -> a/c */
function normalize(path) {
	const out = [];
	for (const p of path.split("/")) {
		if (p === "" || p === ".") continue;
		if (p === "..") out.pop();
		else out.push(p);
	}
	return out.join("/");
}

/**
 * The shell command a box runs its part of the play with, in `dir`:
 * output to `log`, exit status as ansible-playbook's. Vars go in as
 * extra vars from a JSON file (`-e @file`).
 */
export function runCommand(spec, box, { dir = ANSIBLE_DIR, log = ANSIBLE_LOG } = {}) {
	const ans = spec.ansible;
	const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
	const vars = ans.vars && Object.keys(ans.vars).length ? ` -e @${q(`${dir}/.webrange-vars.json`)}` : "";
	return [
		`cd ${q(dir)}`,
		// Plain output in the log; no retry files, no cows; a UTF-8 locale (Ansible insists).
		"export HOME=${HOME:-/root} LANG=C.UTF-8 LC_ALL=C.UTF-8 ANSIBLE_NOCOLOR=1 ANSIBLE_FORCE_COLOR=0 ANSIBLE_NOCOWS=1 ANSIBLE_RETRY_FILES_ENABLED=0 ANSIBLE_HOST_KEY_CHECKING=0 ANSIBLE_PIPELINING=1 ANSIBLE_DEPRECATION_WARNINGS=0 ANSIBLE_LOCALHOST_WARNING=0 ANSIBLE_INVENTORY_UNPARSED_WARNING=0 ANSIBLE_STDOUT_CALLBACK=default",
		`mkdir -p ${q(log.slice(0, log.lastIndexOf("/")))}`,
		`PATH=/usr/local/bin:$PATH ansible-playbook -i .webrange-inventory.json --limit ${q(box)}${vars} ${q(playbookOf(ans))} > ${q(log)} 2>&1`,
	].join("\n");
}

/** Problems with the ansible: section (range.js rangeProblems). */
export function ansibleProblems(spec) {
	const ans = spec.ansible;
	if (ans == null) return [];
	if (typeof ans !== "object" || Array.isArray(ans)) return ["ansible must be a section (playbook, files, groups, vars, limit)"];
	const out = [];
	const paths = new Set();
	for (const f of ans.files ?? []) {
		const where = `ansible file ${JSON.stringify(f?.path ?? "")}`;
		if (!f || typeof f.path !== "string" || !REL_PATH_RE.test(f.path)) out.push(`${where}: the path must be relative to the project, like roles/web/tasks/main.yml (no leading /, no ..)`);
		else if (paths.has(f.path)) out.push(`${where}: listed twice`);
		else paths.add(f.path);
		if (f?.content != null && f?.base64 != null) out.push(`${where}: has both content and base64`);
		if (f?.mode != null && !/^[0-7]{3,4}$/.test(String(f.mode))) out.push(`${where}: mode ${JSON.stringify(f.mode)} is not an octal mode like 644 or 0755`);
	}
	const main = playbookOf(ans);
	if (!main) out.push("ansible: no playbook (add one to its files, or name it in playbook:)");
	else if (!paths.has(main)) out.push(`ansible: playbook ${JSON.stringify(main)} isn't among its files`);
	const boxes = new Set((spec.boxes ?? []).map((b) => b.name));
	const own = ans.groups ?? {};
	if (typeof own !== "object" || Array.isArray(own)) out.push("ansible groups must be a map of group name to members");
	else for (const [g, members] of Object.entries(own)) {
		if (!NAME_RE.test(g)) out.push(`ansible group ${JSON.stringify(g)}: letters, digits, _ and -, not starting with a digit`);
		if (boxes.has(g)) out.push(`ansible group ${g}: a box has that name`);
		if (["all", "ungrouped"].includes(g)) out.push(`ansible group ${g}: Ansible makes that group itself`);
		if (!Array.isArray(members)) { out.push(`ansible group ${g}: members must be a list of boxes and groups`); continue; }
		for (const m of members) if (!boxes.has(String(m)) && !Object.hasOwn(own, String(m))) out.push(`ansible group ${g}: no box or group ${JSON.stringify(m)}`);
	}
	if (ans.limit != null && /\{\{/.test(String(ans.limit))) out.push("ansible limit: a host pattern of box and group names, without templates");
	if (ans.vars != null && (typeof ans.vars !== "object" || Array.isArray(ans.vars))) out.push("ansible vars must be a map of name to value");
	else for (const k of Object.keys(ans.vars ?? {})) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) out.push(`ansible var ${JSON.stringify(k)} isn't a variable name`);
	return out;
}
