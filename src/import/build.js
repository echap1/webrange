// Building a range spec out of another format's pieces: unique box and
// network names, subnets and addresses picked for what the source leaves
// out, box files from the source's files, challenges with hashed flags, an
// attacker box for the player, and notes on everything that couldn't carry
// over (they end up as comments at the top of the imported config).

import { PALETTE, bytesToBase64, parseSubnet } from "../range.js";
import { hashFlag } from "../ctf.js";

/** Box and network names: lowercase letters, digits and dashes, at most 31. */
export const slug = (s, fallback = "box") => String(s ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 31).replace(/-+$/, "") || fallback;

const ip4 = (s) => s.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
const ip4str = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;

/** Tools on the attacker box an import adds (Nix packages). */
/** The largest file an imported Ansible project carries (bytes). */
export const MAX_ANSIBLE_FILE = 256 << 10;
// netcat-openbsd: GNU netcat 0.7.1 exits at once, having sent nothing, on arm64 boxes.
export const ATTACKER_PACKAGES = ["nmap", "curl", "netcat-openbsd", "tcpdump"];
/**
 * What an arm64 box needs to run another machine's programs: qemu-user,
 * and for x86-64 the glibc and libstdc++ that dynamically linked ones load
 * (pins in flake.nix; box.js links the loader at /lib64).
 */
export const FOREIGN_PACKAGES = { amd64: ["qemu-user", "glibc-x86_64", "gcc-lib-x86_64"] };

export class RangeBuilder {
	constructor(format) {
		this.format = format;
		this.networks = [];
		this.boxes = [];
		this.challenges = [];
		this.notes = [];
		this.ctf = null;
		/** The range's Ansible project (ansibleProject), or null. */
		this.ansible = null;
		/** Files for the player (challenge downloads): put in the attacker box's home. */
		this.handouts = [];
	}

	/** A file handed to players: it goes in ~/<challenge>/ on the attacker box. */
	handout(challenge, name, bytes) {
		const dir = slug(challenge, "files");
		this.handouts.push({ path: `/home/user/${dir}/${name.split("/").pop()}`, bytes });
	}

	note(msg) {
		if (!this.notes.includes(msg)) this.notes.push(msg);
	}

	/** A network (by the source's name; same name, same network), with `cidr` or the next free 10.10.x.0/24. */
	network(name, cidr = null) {
		const n = slug(name, "net");
		const have = this.networks.find((x) => x.name === n);
		if (have) return have.name;
		let subnet = null;
		const sn = cidr && parseSubnet(String(cidr));
		if (sn) subnet = `${ip4str(sn.net)}/${sn.prefix}`;
		else if (cidr) {
			// /30 and smaller, /31, /32 and IPv6: widen to a /24 if IPv4, else pick one.
			const m = /^(\d+\.\d+\.\d+)\.\d+\/(\d+)$/.exec(String(cidr));
			if (m && Number(m[2]) > 29) subnet = `${m[1]}.0/24`;
			this.note(`Network ${n}: subnet ${cidr} isn't a /8–/29 IPv4 subnet; it's ${subnet ?? "a new /24"} here.`);
		}
		if (!subnet || this.networks.some((x) => x.subnet === subnet)) {
			for (let third = 10; ; third += 10) {
				const s = `10.${10 + Math.floor(third / 250)}.${third % 250}.0/24`;
				if (!this.networks.some((x) => x.subnet === s)) { subnet = s; break; }
			}
		}
		this.networks.push({ name: n, subnet });
		return n;
	}

	/** A unique box name from the source's. */
	boxName(name) {
		let base = slug(name), n = base, i = 2;
		while (this.boxes.some((b) => b.name === n)) n = `${base.slice(0, 28)}-${i++}`;
		return n;
	}

	/** Add a box ({ name, ... } with nics as [{ net, ip? }]); returns it (name made unique). */
	box(b) {
		const box = { name: this.boxName(b.name), ...b };
		box.name = this.boxName(b.name);
		box.color ??= PALETTE[this.boxes.length % PALETTE.length];
		box.nics = (b.nics ?? []).slice(0, 4);
		if ((b.nics ?? []).length > 4) this.note(`${box.name}: has ${b.nics.length} networks; boxes have at most 4 network cards, so it's on the first 4.`);
		for (const k of Object.keys(box)) if (box[k] == null || (Array.isArray(box[k]) && !box[k].length && k !== "nics") || (typeof box[k] === "object" && !Array.isArray(box[k]) && !Object.keys(box[k]).length)) delete box[k];
		this.boxes.push(box);
		return box;
	}

	/** Bytes as a box files: entry (text as content:, anything else as base64:). */
	static file(path, bytes, mode = null, owner = null) {
		const f = { path };
		const text = asText(bytes);
		if (text != null) {
			if (text) f.content = text;
		} else f.base64 = bytesToBase64(bytes, 76);
		mode ??= bytes.executable || isExecutable(bytes) ? "755" : null;
		if (mode) f.mode = String(mode);
		if (owner) f.owner = String(owner);
		return f;
	}

	/**
	 * The range's Ansible project (ansible.js): `files` a Map of path in the
	 * project -> bytes, `playbook` one of them, `groups` name -> members
	 * (box names as this builder made them, or groups), `vars` extra vars,
	 * `limit` a host pattern. One per range: a second is noted and dropped.
	 * Files over MAX_ANSIBLE_FILE are left out (they'd ride in the link).
	 */
	ansibleProject({ files, playbook, groups = {}, vars = {}, limit = null, from }) {
		if (this.ansible) return this.note(`${from}: a range runs one Ansible project, and ${this.ansible.from} came first; this one isn't imported.`);
		const out = [];
		const big = [];
		for (const [path, bytes] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
			if (bytes.length > MAX_ANSIBLE_FILE) big.push(path);
			else out.push(RangeBuilder.file(path, bytes));
		}
		if (big.length) this.note(`Ansible files over ${MAX_ANSIBLE_FILE >> 10} KiB aren't carried (they'd go in the link): ${big.join(", ")}. Add them in Settings > Ansible if the play needs them.`);
		this.ansible = { from, playbook, files: out, groups, vars, limit };
	}

	/** A challenge: flags are hashed unless they're regexes (given as { regex }) or the source asks to keep them. */
	challenge(c) {
		const ci = !!c.caseInsensitive;
		const flags = [];
		for (const f of c.flags ?? []) {
			if (f == null || f === "") continue;
			if (typeof f === "object" && f.regex != null) flags.push(`regex:${f.regex}`);
			else flags.push(hashFlag(String(f).trim(), ci));
		}
		let name = String(c.name ?? "").trim() || `Challenge ${this.challenges.length + 1}`;
		for (let i = 2; this.challenges.some((x) => x.name === name); i++) name = `${c.name} (${i})`;
		const out = { name };
		if (c.category) out.category = String(c.category);
		if (c.points != null && Number.isFinite(Number(c.points))) out.points = Math.max(0, Math.round(Number(c.points)));
		if (c.description) out.description = String(c.description).trim();
		if (c.box) out.box = c.box;
		if (c.connection) out.connection = String(c.connection);
		out.flags = [...new Set(flags)];
		if (!out.flags.length) this.note(`Challenge "${name}" has no flag in the source: add one in Settings > CTF.`);
		if (ci) out.caseInsensitive = true;
		const hints = (c.hints ?? []).map((x) => (typeof x === "string" ? x : [x?.title, x?.content].filter(Boolean).join(": "))).filter(Boolean);
		if (hints.length) out.hints = hints;
		if (c.requires?.length) out.requires = c.requires.map(String);
		this.challenges.push(out);
		return out;
	}

	/**
	 * An attacker box for the player, on every network (up to 4), unless the
	 * source has one. Nix tools from ATTACKER_PACKAGES.
	 */
	addAttacker() {
		if (this.boxes.some((b) => /attack|kali|parrot|player|client/.test(b.name))) return;
		if (!this.networks.length) this.network("lan");
		const box = this.box({
			name: "attacker",
			color: "#d9480f",
			nics: this.networks.slice(0, 4).map((n) => ({ net: n.name })),
			packages: ATTACKER_PACKAGES,
		});
		// The first box gets the first colour.
		this.boxes.splice(this.boxes.indexOf(box), 1);
		this.boxes.unshift(box);
		this.note("Added an attacker box (nmap, curl, netcat, tcpdump from Nix) on every network, for the player.");
	}

	/** Fill in addresses the source didn't give, drop requires: that point nowhere, and return the spec. */
	spec({ attacker = true } = {}) {
		if (attacker) this.addAttacker();
		if (!this.networks.length && this.boxes.some((b) => !b.nics?.length)) this.network("lan");
		// Boxes with no network go on the first one.
		for (const b of this.boxes) if (!b.nics?.length && this.networks.length) b.nics = [{ net: this.networks[0].name }];
		const used = new Map(this.networks.map((n) => [n.name, new Set()]));
		for (const b of this.boxes) for (const c of b.nics) {
			const sn = parseSubnet(this.networks.find((n) => n.name === c.net)?.subnet);
			if (c.ip && sn && ip4(c.ip) >= sn.first && ip4(c.ip) <= sn.last && !used.get(c.net).has(c.ip)) used.get(c.net).add(c.ip);
			else {
				if (c.ip) this.note(`${b.name}: ${c.ip} doesn't fit ${c.net} (${sn ? `${ip4str(sn.first)}–${ip4str(sn.last)}` : "?"}); it got another address.`);
				c.ip = null;
			}
		}
		for (const b of this.boxes) for (const c of b.nics) {
			if (c.ip) continue;
			const sn = parseSubnet(this.networks.find((n) => n.name === c.net).subnet);
			const u = used.get(c.net);
			for (let ip = sn.first + 9; ip <= sn.last; ip++) if (!u.has(ip4str(ip))) { c.ip = ip4str(ip); break; }
			c.ip ??= ip4str(sn.first);
			u.add(c.ip);
		}
		for (const b of this.boxes) b.nics = b.nics.map(({ net, ip }) => ({ net, ip }));
		if (this.handouts.length) {
			const a = this.boxes.find((b) => /attack|kali|parrot|player|client/.test(b.name)) ?? this.boxes[0];
			if (a) {
				a.files = [...(a.files ?? []), ...this.handouts.map((h) => RangeBuilder.file(h.path, h.bytes, null, "user"))];
				this.note(`Challenge downloads are in ${a.name}'s home folder (/home/user/<challenge>/).`);
				// Handed-out programs for another machine (x86-64 binaries on the arm64 box): run them through qemu-user.
				const own = a.arch && /amd64|x86/.test(a.arch) ? "amd64" : "arm64";
				const foreign = [...new Set(this.handouts.map((h) => elfArch(h.bytes)).filter((x) => x && x !== own))];
				if (foreign.length && !a.image) {
					a.packages = [...new Set([...(a.packages ?? []), ...foreign.flatMap((x) => FOREIGN_PACKAGES[x] ?? ["qemu-user"])])];
					this.note(`Some downloads are ${foreign.join(", ")} programs: ${a.name} runs them through qemu-user${foreign.includes("amd64") ? ", with x86-64 glibc and libstdc++" : ""} (run them as usual, e.g. ./chall).`);
				}
			}
		}
		const spec = { v: 1, networks: this.networks, boxes: this.boxes };
		if (this.ansible) {
			const { from, playbook, files, groups, vars, limit } = this.ansible;
			const names = new Set(this.boxes.map((b) => b.name));
			const g = Object.fromEntries(Object.entries(groups).map(([k, m]) => [k, [...new Set(m)].filter((x) => names.has(x) || (Object.hasOwn(groups, x) && x !== k))]));
			spec.ansible = { playbook, files };
			if (Object.keys(g).length) spec.ansible.groups = g;
			if (Object.keys(vars).length) spec.ansible.vars = vars;
			if (limit) spec.ansible.limit = limit;
			this.note(`${from}: its playbook runs on the boxes it targets as they boot (Settings > Ansible), with Ansible from Nix, connection local. Modules that install packages (apt, yum, apk, package) or manage services (systemd, service) won't work on Alpine boxes without apk or a service manager: give those boxes Nix packages and start services in a startup script.`);
		}
		if (this.challenges.length || this.ctf) {
			const names = new Set(this.challenges.map((c) => c.name));
			for (const c of this.challenges) if (c.requires) {
				const bad = c.requires.filter((r) => !names.has(r));
				if (bad.length) this.note(`Challenge "${c.name}" requires ${bad.join(", ")}, which wasn't imported; dropped.`);
				c.requires = c.requires.filter((r) => names.has(r) && r !== c.name);
				if (!c.requires.length) delete c.requires;
			}
			spec.ctf = { ...(this.ctf ?? {}), challenges: this.challenges };
			for (const k of ["title", "description"]) if (!spec.ctf[k]) delete spec.ctf[k];
		}
		return spec;
	}
}

/** Bytes as text, if UTF-8 with no NULs; else null. */
export function asText(bytes) {
	if (bytes.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

/** ELF e_machine -> Docker architecture. */
const ELF_ARCH = { 0x3e: "amd64", 0xb7: "arm64", 0x03: "386", 0x28: "arm", 0xf3: "riscv64", 0x15: "ppc64le", 0x16: "s390x" };

/** A file's architecture if it's an ELF program or library, else null. */
export function elfArch(b) {
	if (!b || b.length < 20 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) return null;
	if (b[4] !== 1 && b[4] !== 2) return null;
	const m = b[5] === 2 ? (b[18] << 8) | b[19] : b[18] | (b[19] << 8);
	return ELF_ARCH[m] ?? null;
}

const isExecutable = (b) => (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) || (b[0] === 0x23 && b[1] === 0x21);
