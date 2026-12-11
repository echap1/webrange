// CTF jail images: an image whose command sandboxes the challenge with
// nsjail. redpwn's pwn.red/jail (also published as redpwn/jail) runs
// /jail/run, which starts nsjail on JAIL_PORT (5000) with the system under
// /srv as each connection's root and /app/run in /app as its program, as
// uid 1000, with the JAIL_* limits. kCTF's images start nsjail from their
// command line.
//
// nsjail makes namespaces (user, pid, net, mount, cgroup), mounts cgroup2
// and applies a seccomp filter, so a jail needs what Docker gives it with
// --privileged. Where boxes run:
//   - amd64 boxes (a whole x86 PC under QEMU): the image's command runs in a
//     mount namespace whose root is the image itself (enter -n; a chrooted
//     process can't make user namespaces) and in a cgroup of its own with
//     its own cgroup namespace, as root: the jail runs as written.
//   - boxes on your computer (Docker through the helper): the container is
//     privileged, as the jail's own instructions ask.
//   - arm64 boxes, which run an amd64 jail through qemu-user: nsjail can't
//     work there (qemu-user can't emulate its namespaces), so the box runs
//     the challenge the way the jail would without it: socat on the jail's
//     port, /app/run in /app inside /srv as uid 1000, with the JAIL_ENV_
//     variables (jailFallback).

/** The image's command line (ENTRYPOINT + CMD) as a list. */
function argvOf(config) {
	return [...(config?.Entrypoint ?? []), ...(config?.Cmd ?? [])].map(String);
}

/** An image config's environment as an object. */
export function envOf(config) {
	const out = {};
	for (const e of config?.Env ?? []) {
		const s = String(e), i = s.indexOf("=");
		if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
	}
	return out;
}

/**
 * Whether an image (its config) runs a jail, and which: { kind: "redpwn",
 * port, env } for pwn.red/jail (env: the JAIL_ENV_ variables, without the
 * prefix, that its challenge gets), { kind: "nsjail" } for another command
 * that starts nsjail (kCTF). `env` is the box's own environment, which wins
 * over the image's. Null for anything else, or when the box replaces the
 * image's command (`command:`).
 */
export function jailOfImage(config, { command = null, env = {} } = {}) {
	if (command != null) return null;
	const argv = argvOf(config);
	const all = { ...envOf(config), ...env };
	if (argv.some((a) => a === "/jail/run")) {
		const jenv = {};
		for (const [k, v] of Object.entries(all)) if (k.startsWith("JAIL_ENV_")) jenv[k.slice(9)] = String(v);
		return { kind: "redpwn", port: Number(all.JAIL_PORT ?? 5000) || 5000, env: jenv };
	}
	if (argv.some((a) => /(^|\/|\s)nsjail(\s|$)/.test(a))) return { kind: "nsjail" };
	return null;
}

/**
 * The jail's work without the jail, for a box where nsjail can't run: a
 * socat argv (socat at `socat`) listening on the jail's port, each
 * connection running /app/run in /app inside the jailed system (`root`, the
 * image's /srv as the box sees it) through `enter` as uid 1000, with the
 * JAIL_ENV_ variables. Null for jails other than pwn.red/jail's.
 */
export function jailFallback(jail, { socat, enter, root }) {
	if (jail?.kind !== "redpwn") return null;
	// socat splits EXEC's command line at spaces and takes quotes: values with
	// either are left out rather than mangled.
	const plain = (s) => /^[^\s'"\\,:!]*$/.test(s);
	const envArgs = Object.entries(jail.env).filter(([k, v]) => plain(k) && plain(v)).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
	const exec = [enter, "-r", root, "-u", "1000", "-w", "/app", ...envArgs, "--", "/app/run"].join(" ");
	return [socat, `TCP-LISTEN:${jail.port},reuseaddr,fork`, `EXEC:${exec},stderr`];
}
