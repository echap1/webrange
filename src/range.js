// The range spec: everything needed to rebuild a range, small enough to live
// in the URL fragment so a link is the whole range (nothing on a server).
//
//   {
//     v: 1,
//     networks: [{ name, subnet }],
//     boxes: [{ name, distro, color, memoryMiB?,
//               arch?: "arm64" | "amd64",     // default arm64 (unkernel); amd64 runs under QEMU (arch.js)
//               nics: [{ net, ip }],          // eth0, eth1, ... one per network (at most MAX_NICS)
//               router?: bool,                // forward between its networks (default: when it has 2+ NICs)
//               init?: "shell script run as root once the network is up",
//               packages?: ["nmap", "python3@3.12.4", "/nix/store/<hash>-name"],
//                 // Nix packages for the box's arch, from the shared store (nix-store.js)
//               image?: "nginx:alpine",       // run a container image as the box (oci.js, box.js)
//               env?: { KEY: "value" },        // for the image's command, terminals and init
//               command?: ["arg", ...] | "sh -c string",   // instead of the image's CMD
//               platform?: "amd64",           // which of its platforms (default: the box's arch, else emulated)
//               build?: { dockerfile: "FROM ...",  // or build the image from a Dockerfile (build/builder.js)
//                         context?: [{ path: "rel/path", content? | base64?, mode? }],  // its build context
//                         args?: { NAME: "value" }, target?: "stage" },
//               files?: [{ path: "/abs/path",  // written at boot, before init (box.js writeFiles)
//                          content?: "text" | base64?: "bytes as base64" | url?: "https://...",  // url: fetched at boot (web-file.js)
//                          mode?: "644", owner?: "user[:group]" }],
//               hostLan?: true | false | ["192.168.1.0/24"] }],   // reach the host's LAN (hostnet.js); overrides the network's
//     networks[].hostLan?: true | ["cidr", ...],  // every box on it reaches the host's LAN through the helper
//     helper?: "ws://127.0.0.1:7655",             // where the local helper listens (hostnet.js)
//     forwards?: [{ port, box, to }],             // 127.0.0.1:port on the host -> box (to: port, or host:port seen from box)
//     ctf?: { title?, description?, challenges: [{ name, flags, ... }] },  // CTF mode (ctf.js)
//     ansible?: { playbook?, files: [{ path, content | base64, mode? }], groups?: { name: [box | group] }, vars? },
//                                                 // provisioning run on the boxes it targets at boot (ansible.js)
//   }
//
// Fragment form: #r=<base64url(deflate-raw(JSON))>. A missing or bad
// fragment falls back to DEFAULT_RANGE.

import { normalizeArch } from "./arch.js";
import { ctfProblems } from "./ctf.js";
import { ansibleProblems } from "./ansible.js";

export const DEFAULT_RANGE = {
	v: 1,
	networks: [{ name: "lan", subnet: "10.10.0.0/24" }],
	boxes: [
		{
			name: "attacker",
			distro: "alpine",
			color: "#d9480f",
			nics: [{ net: "lan", ip: "10.10.0.10" }],
			packages: ["nmap", "tcpdump"],
			init: "echo 'attacker ready'",
		},
		{
			name: "target",
			distro: "alpine",
			color: "#1971c2",
			nics: [{ net: "lan", ip: "10.10.0.20" }],
			// A toy web service on :80 (busybox nc, persistent with -lk -e).
			init: [
				"cat > /usr/local/bin/hello-http <<'END'",
				"#!/bin/sh",
				"while IFS= read -r l && [ -n \"$(printf %s \"$l\" | tr -d '\\r')\" ]; do :; done",
				"printf 'HTTP/1.0 200 OK\\r\\nContent-Type: text/plain\\r\\n\\r\\nhello from target\\n'",
				"END",
				"chmod +x /usr/local/bin/hello-http",
				"nc -lk -p 80 -e /usr/local/bin/hello-http",
			].join("\n"),
		},
	],
};

/** At most this many NICs per box (eth0 + tapvsock cards). */
export const MAX_NICS = 4;
/** vsock port the guest's tapvsock for NIC n (n >= 1) connects to (box-worker.js). */
export const NIC_PORT_BASE = 7700;
/** vsock port the box's tcpvsock listens on: TCP connections out of the box for the page (web browser windows, src/browse/). */
export const TCP_PORT = 7680;
/** vsock port the box's wland relay (wlandr, GUI apps) dials on the page side (box-worker.js). */
export const GUI_PORT = 7690;

/** Whether a box forwards packets between its networks. */
export const isRouter = (b) => b.router ?? (b.nics?.length ?? 0) > 1;

/**
 * Static routes for box `name` to every network it is not on: breadth-first
 * through routers (multi-homed boxes), so each route's next hop is a router
 * on one of the box's own networks. Returns [{ subnet, via, dev }]; networks
 * no router path reaches are left out.
 */
export function routesFor(spec, name) {
	const me = spec.boxes.find((b) => b.name === name);
	if (!me?.nics?.length) return [];
	const subnetOf = new Map(spec.networks.map((n) => [n.name, n.subnet]));
	const routers = spec.boxes.filter((b) => b.name !== name && isRouter(b));
	// net -> { via, dev } for the first hop that reaches it
	const reach = new Map();
	const queue = [];
	me.nics.forEach((nic, i) => {
		reach.set(nic.net, null);
		queue.push([nic.net, null]);
	});
	while (queue.length) {
		const [net, hop] = queue.shift();
		for (const r of routers) {
			const here = r.nics.findIndex((c) => c.net === net);
			if (here < 0) continue;
			for (const c of r.nics) {
				if (reach.has(c.net)) continue;
				// The first hop: this router itself when it is on one of my networks.
				const first = hop ?? { via: r.nics[here].ip, dev: `eth${me.nics.findIndex((m) => m.net === net)}` };
				reach.set(c.net, first);
				queue.push([c.net, first]);
			}
		}
	}
	const out = [];
	for (const [net, hop] of reach) if (hop && subnetOf.has(net)) out.push({ subnet: canonical(subnetOf.get(net)), ...hop });
	return out;
}

function canonical(cidr) {
	const sn = parseSubnet(cidr);
	return sn ? `${ip4str(sn.net)}/${sn.prefix}` : cidr;
}

const b64url = {
	enc: (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
	dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
};

async function pipe(bytes, stream) {
	return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

export async function encodeRange(spec) {
	const json = new TextEncoder().encode(JSON.stringify(spec));
	return "r=" + b64url.enc(await pipe(json, new CompressionStream("deflate-raw")));
}

export async function decodeRange(fragment) {
	const m = /(?:^#?|&)r=([A-Za-z0-9_-]+)/.exec(fragment ?? "");
	if (!m) return null;
	const json = await pipe(b64url.dec(m[1]), new DecompressionStream("deflate-raw"));
	return validateRange(JSON.parse(new TextDecoder().decode(json)));
}

const ip4 = (s) => s.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
const ip4str = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
const IP_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** "10.10.0.0/24" -> { net, mask, prefix, first, last } (first/last usable; the bridge takes last+1), or null. */
export function parseSubnet(cidr) {
	const m = /^([\d.]+)\/(\d{1,2})$/.exec(cidr ?? "");
	if (!m || !IP_RE.test(m[1])) return null;
	const prefix = Number(m[2]);
	if (prefix < 8 || prefix > 29) return null;
	const mask = (0xffffffff << (32 - prefix)) >>> 0;
	const net = (ip4(m[1]) & mask) >>> 0;
	const bcast = (net | ~mask) >>> 0;
	return { net, mask, prefix, first: net + 1, last: bcast - 2, bridge: ip4str(bcast - 1) };
}

/** Every problem with a spec, as human-readable strings (empty: valid). */
export function rangeProblems(spec) {
	const out = [];
	if (!spec || spec.v !== 1 || !Array.isArray(spec.networks) || !Array.isArray(spec.boxes)) return ["not a v1 range spec"];
	const nets = new Map();
	for (const n of spec.networks) {
		if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(n.name ?? "")) out.push(`network name ${JSON.stringify(n.name)}: use lowercase letters, digits and dashes`);
		else if (nets.has(n.name)) out.push(`two networks are named ${n.name}`);
		const sn = parseSubnet(n.subnet);
		if (!sn) out.push(`network ${n.name}: subnet ${JSON.stringify(n.subnet)} is not a CIDR between /8 and /29`);
		nets.set(n.name, sn);
		out.push(...lanProblems(n.hostLan, `network ${n.name}`));
	}
	if (spec.helper != null && !/^wss?:\/\/[^\s/]+(\/\S*)?$/.test(spec.helper)) out.push(`helper ${JSON.stringify(spec.helper)}: expected a ws:// address like ws://127.0.0.1:7655`);
	const names = new Set(), ips = new Set();
	for (const b of spec.boxes) {
		if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(b.name ?? "")) out.push(`box name ${JSON.stringify(b.name)}: use lowercase letters, digits and dashes`);
		else if (names.has(b.name)) out.push(`two boxes are named ${b.name}`);
		names.add(b.name);
		if ((b.nics?.length ?? 0) > MAX_NICS) out.push(`${b.name}: at most ${MAX_NICS} network cards`);
		const onNets = new Set();
		for (const nic of b.nics ?? []) {
			if (onNets.has(nic.net)) out.push(`${b.name}: two network cards on ${nic.net}`);
			onNets.add(nic.net);
			if (!nets.has(nic.net)) { out.push(`${b.name}: unknown network ${nic.net}`); continue; }
			const sn = nets.get(nic.net);
			if (!IP_RE.test(nic.ip ?? "")) { out.push(`${b.name}: ${JSON.stringify(nic.ip)} is not an IPv4 address`); continue; }
			const ip = ip4(nic.ip);
			if (sn && (ip < sn.first || ip > sn.last)) out.push(`${b.name}: ${nic.ip} is outside ${nic.net}'s usable range ${ip4str(sn.first)}–${ip4str(sn.last)} (${sn.bridge} is the network's own)`);
			const key = `${nic.net}/${nic.ip}`;
			if (ips.has(key)) out.push(`${nic.ip} is used twice on ${nic.net}`);
			ips.add(key);
		}
		if (b.memoryMiB != null && !(b.memoryMiB >= 64 && b.memoryMiB <= 4096)) out.push(`${b.name}: memory must be 64–4096 MiB`);
		if (!normalizeArch(b.arch)) out.push(`${b.name}: arch ${JSON.stringify(b.arch)} is not arm64 or amd64`);
		if (b.image != null && !/^[^\s]+$/.test(b.image)) out.push(`${b.name}: image ${JSON.stringify(b.image)} is not an image reference`);
		if (b.build) {
			if (b.image != null) out.push(`${b.name}: give image or build, not both`);
			if (!String(b.build.dockerfile ?? "").trim()) out.push(`${b.name}: build needs a dockerfile`);
			else if (!/^\s*FROM\s/im.test(b.build.dockerfile)) out.push(`${b.name}: build's dockerfile has no FROM line`);
			const ctx = new Set();
			for (const f of b.build.context ?? []) {
				const where = `${b.name}: build context file ${JSON.stringify(f.path ?? "")}`;
				const p = String(f.path ?? "").replace(/^\.\//, "");
				if (!p || p.startsWith("/") || p.endsWith("/") || p.split("/").includes("..")) out.push(`${where}: path must be relative to the context, like app.py or src/main.c`);
				else if (ctx.has(p)) out.push(`${where}: context lists it twice`);
				ctx.add(p);
				if (f.content != null && f.base64 != null) out.push(`${where}: give content or base64, not both`);
				if (f.base64 != null && !isBase64(f.base64)) out.push(`${where}: base64 is not valid base64`);
				if (f.mode != null && !/^[0-7]{3,4}$/.test(String(f.mode))) out.push(`${where}: mode ${JSON.stringify(f.mode)} is not an octal mode like 644 or 0755`);
			}
			for (const k of Object.keys(b.build.args ?? {})) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) out.push(`${b.name}: build arg ${JSON.stringify(k)} isn't a variable name`);
		}
		const paths = new Set();
		for (const f of b.files ?? []) {
			const where = `${b.name}: file ${JSON.stringify(f.path ?? "")}`;
			if (!FILE_PATH_RE.test(f.path ?? "")) out.push(`${where}: path must be absolute, like /etc/motd (no trailing /)`);
			else if (paths.has(f.path)) out.push(`${where}: files lists it twice`);
			paths.add(f.path);
			if ([f.content, f.base64, f.url].filter((x) => x != null).length > 1) out.push(`${where}: give one of content, base64 or url`);
			if (f.base64 != null && !isBase64(f.base64)) out.push(`${where}: base64 is not valid base64`);
			if (f.url != null && !/^https?:\/\/[^\s/]+\/?\S*$/.test(String(f.url))) out.push(`${where}: url ${JSON.stringify(f.url)} is not an http(s) address`);
			if (f.mode != null && !/^[0-7]{3,4}$/.test(String(f.mode))) out.push(`${where}: mode ${JSON.stringify(f.mode)} is not an octal mode like 644 or 0755`);
			if (f.owner != null && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/.test(f.owner)) out.push(`${where}: owner ${JSON.stringify(f.owner)} is not user or user:group`);
		}
		out.push(...lanProblems(b.hostLan, b.name));
		for (const k of Object.keys(b.env ?? {})) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) out.push(`${b.name}: env name ${JSON.stringify(k)} isn't a variable name`);
	}
	const fwdPorts = new Set();
	for (const f of spec.forwards ?? []) {
		const where = `forward ${f.port}`;
		if (!(Number.isInteger(Number(f.port)) && f.port >= 1 && f.port <= 65535)) out.push(`${where}: port must be 1–65535`);
		else if (fwdPorts.has(Number(f.port))) out.push(`${where}: forwards lists port ${f.port} twice`);
		fwdPorts.add(Number(f.port));
		if (!names.has(f.box)) out.push(`${where}: unknown box ${JSON.stringify(f.box ?? "")}`);
		const m = /^(?:(.+):)?(\d+)$/.exec(String(f.to ?? ""));
		if (!m || !(m[2] >= 1 && m[2] <= 65535)) out.push(`${where}: to ${JSON.stringify(f.to ?? "")} is not a port or host:port`);
	}
	out.push(...ctfProblems(spec));
	out.push(...ansibleProblems(spec));
	return out;
}

const CIDR_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}(\/([0-9]|[12]\d|3[0-2]))?$/;
/** Problems with a hostLan: value (true, false, or a list of IPv4 CIDRs). */
function lanProblems(v, where) {
	if (v == null || typeof v === "boolean") return [];
	if (!Array.isArray(v)) return [`${where}: hostLan must be true, false or a list of CIDRs`];
	return v.filter((c) => !CIDR_RE.test(String(c))).map((c) => `${where}: hostLan ${JSON.stringify(c)} is not an IPv4 CIDR like 192.168.1.0/24`);
}

const FILE_PATH_RE = /^\/[^\0]*[^/\0]$/;
const isBase64 = (s) => {
	const t = String(s).replace(/\s+/g, "");
	return t.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(t);
};

/** A `files:` entry's bytes: its base64 decoded, or its content as UTF-8 (or, for a url: entry, `bytes` once fetched: web-file.js). */
export function fileBytes(f) {
	if (f.bytes instanceof Uint8Array) return f.bytes;
	if (f.base64 != null) {
		const bin = atob(String(f.base64).replace(/\s+/g, ""));
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}
	return new TextEncoder().encode(f.content ?? "");
}

/** A `files:` entry's mode for chmod (default 644). */
export const fileMode = (f) => String(f.mode ?? "644");

/** Bytes as base64 (wrapped every `wrap` characters when given, as in the config). */
export function bytesToBase64(bytes, wrap = 0) {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	const b = btoa(s);
	return wrap ? b.replace(new RegExp(`.{1,${wrap}}`, "g"), "$&\n").trimEnd() : b;
}

export function validateRange(spec) {
	const problems = rangeProblems(spec);
	if (problems.length) throw new Error(problems[0]);
	return spec;
}

/** The lowest usable address of `net` no box in `spec` has. */
export function nextFreeIp(spec, netName) {
	const n = spec.networks.find((x) => x.name === netName);
	const sn = n && parseSubnet(n.subnet);
	if (!sn) return "";
	const used = new Set(spec.boxes.flatMap((b) => (b.nics ?? []).filter((c) => c.net === netName).map((c) => c.ip)));
	for (let ip = sn.first + 9; ip <= sn.last; ip++) if (!used.has(ip4str(ip))) return ip4str(ip);
	for (let ip = sn.first; ip <= sn.last; ip++) if (!used.has(ip4str(ip))) return ip4str(ip);
	return "";
}

/** Window/label colours for new boxes, in order. */
export const PALETTE = ["#d9480f", "#1971c2", "#2f9e44", "#9c36b5", "#e8590c", "#0c8599", "#c2255c", "#5f3dc4", "#66a80f", "#868e96"];

/** A stable, locally administered MAC for box `i` on NIC `j`. */
export function boxMac(i, j = 0) {
	return `52:54:00:57:${(j & 255).toString(16).padStart(2, "0")}:${((i + 1) & 255).toString(16).padStart(2, "0")}`;
}

/**
 * A command's argument list as one line of text, quoted like a shell would
 * need it (the Settings form shows an image box's `command` list this way).
 */
export function joinArgs(args) {
	return args.map((a) => (a !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** The arguments in a line of text: split on spaces, with '…', "…" and \ quoting (joinArgs's inverse). */
export function splitArgs(text) {
	const out = [];
	let cur = null, i = 0;
	const s = String(text);
	while (i < s.length) {
		const c = s[i++];
		if (/\s/.test(c)) {
			if (cur != null) out.push(cur), (cur = null);
		} else if (c === "'") {
			const j = s.indexOf("'", i);
			cur = (cur ?? "") + s.slice(i, j < 0 ? s.length : j);
			i = j < 0 ? s.length : j + 1;
		} else if (c === '"') {
			cur ??= "";
			while (i < s.length && s[i] !== '"') {
				if (s[i] === "\\" && /["\\$`]/.test(s[i + 1] ?? "")) i++;
				cur += s[i++];
			}
			i++;
		} else if (c === "\\" && i < s.length) cur = (cur ?? "") + s[i++];
		else cur = (cur ?? "") + c;
	}
	if (cur != null) out.push(cur);
	return out;
}

/** The range's names, as hosts file lines ("ip<TAB>name"), as every box gets them at boot. */
export function hostsLines(spec) {
	return spec.boxes.flatMap((b) => (b.nics ?? []).map((n) => `${n.ip}\t${b.name}`));
}

/** JSON with keys sorted and undefined left out (two specs that say the same thing compare equal). */
export function canon(v) {
	const norm = (o) => (Array.isArray(o) ? o.map(norm) : o && typeof o === "object"
		? Object.fromEntries(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, norm(o[k])])) : o);
	return JSON.stringify(norm(v));
}

/**
 * What a box's running instance was made from: its own entry, the networks
 * it is on and the routes it got. What a running box takes on in place is
 * left out: packages (installed and removed live), its color, host LAN
 * rules (hostnet.js reads them as frames pass) and the hosts file
 * (Box.updateHosts). `extra` adds what else decides how it runs (main.js:
 * where it runs, the Ansible play it gets).
 */
export function boxFingerprint(spec, name, extra = {}) {
	const b = spec.boxes.find((x) => x.name === name);
	if (!b) return null;
	const { packages, color, hostLan, ...own } = b;
	const nets = (b.nics ?? []).map((c) => {
		const { hostLan: _, ...net } = spec.networks.find((n) => n.name === c.net) ?? { name: c.net };
		return net;
	});
	return canon({ own, nets, routes: routesFor(spec, name), extra });
}

/**
 * How to go from running `before` to `after` (Settings > Apply): `full`
 * (a reason) when only a restart of the whole range will do, else which
 * boxes start (added), stop (removed) and restart (their fingerprint
 * changed), which networks must be made again (changed or removed), and
 * whether the hosts file changed. `extra(spec, name)` as for
 * boxFingerprint.
 */
export function planChanges(before, after, extra = () => ({})) {
	if (canon(before.v) !== canon(after.v)) return { full: "the config version changed" };
	if (canon(before.helper) !== canon(after.helper)) return { full: "the helper's address changed" };
	const had = new Map(before.boxes.map((b) => [b.name, b]));
	const has = new Set(after.boxes.map((b) => b.name));
	const added = after.boxes.filter((b) => !had.has(b.name)).map((b) => b.name);
	const removed = before.boxes.filter((b) => !has.has(b.name)).map((b) => b.name);
	const restart = new Set(after.boxes.filter((b) => had.has(b.name) &&
		boxFingerprint(before, b.name, extra(before, b.name)) !== boxFingerprint(after, b.name, extra(after, b.name))).map((b) => b.name));
	const netOf = (spec, name) => {
		const n = spec.networks.find((x) => x.name === name);
		if (!n) return null;
		const { hostLan, ...rest } = n;
		return canon(rest);
	};
	const netsChanged = new Set(before.networks.filter((n) => netOf(before, n.name) !== netOf(after, n.name)).map((n) => n.name));
	return {
		full: null, added, removed, restart, netsChanged,
		hostsChanged: canon(hostsLines(before)) !== canon(hostsLines(after)),
	};
}
