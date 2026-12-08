// The range spec: everything needed to rebuild a range, small enough to live
// in the URL fragment so a link is the whole range (nothing on a server).
//
//   {
//     v: 1,
//     networks: [{ name, subnet }],
//     boxes: [{ name, distro, color, memoryMiB?,
//               nics: [{ net, ip }],          // first NIC only for now (kwnet is one eth0)
//               init?: "shell script run as root once the network is up",
//               packages?: ["nmap", "python3@3.12.4", "/nix/store/<hash>-name"] }],
//                 // Nix packages for aarch64-linux, from the shared store (nix-store.js)
//   }
//
// Fragment form: #r=<base64url(deflate-raw(JSON))>. A missing or bad
// fragment falls back to DEFAULT_RANGE.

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

export function validateRange(spec) {
	if (!spec || spec.v !== 1 || !Array.isArray(spec.networks) || !Array.isArray(spec.boxes)) throw new Error("not a v1 range spec");
	const nets = new Set(spec.networks.map((n) => n.name));
	const names = new Set();
	for (const b of spec.boxes) {
		if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(b.name ?? "")) throw new Error(`bad box name ${JSON.stringify(b.name)}`);
		if (names.has(b.name)) throw new Error(`duplicate box ${b.name}`);
		names.add(b.name);
		for (const n of b.nics ?? []) if (!nets.has(n.net)) throw new Error(`${b.name}: unknown network ${n.net}`);
	}
	return spec;
}

/** A stable, locally administered MAC for box `i` on NIC `j`. */
export function boxMac(i, j = 0) {
	return `52:54:00:57:${(j & 255).toString(16).padStart(2, "0")}:${((i + 1) & 255).toString(16).padStart(2, "0")}`;
}
