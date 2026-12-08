// Copy the runtime files the static page loads into ./vendor:
// the unkernel SDK and kernel, xterm.js, and the Alpine distro image
// (downloaded once from unkernel's GitHub release and checked against its
// distros.json). Run after `npm install`; the result is plain static files.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const nm = join(root, "node_modules");
const out = join(root, "vendor");
mkdirSync(out, { recursive: true });

const ukPkg = JSON.parse(readFileSync(join(nm, "unkernel/package.json"), "utf8"));
cpSync(join(nm, "unkernel/dist"), join(out, "unkernel"), {
	recursive: true,
	filter: (p) => !/\.d\.mts$|node\.mjs$|cli\.mjs$|cli-imports\.mjs$/.test(p),
});
mkdirSync(join(out, "xterm"), { recursive: true });
cpSync(join(nm, "@xterm/xterm/lib/xterm.mjs"), join(out, "xterm/xterm.mjs"));
cpSync(join(nm, "@xterm/xterm/css/xterm.css"), join(out, "xterm/xterm.css"));
cpSync(join(nm, "@xterm/addon-fit/lib/addon-fit.mjs"), join(out, "xterm/addon-fit.mjs"));

const base = `https://github.com/pithings/unkernel/releases/download/v${ukPkg.version}/`;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const index = await (await fetch(base + "distros.json")).json();
mkdirSync(join(out, "distros"), { recursive: true });
for (const name of (process.env.DISTROS ?? "alpine").split(",")) {
	const d = index.distros.find((x) => x.name === name);
	if (!d) throw new Error(`no distro ${name} in ${base}distros.json`);
	const dest = join(out, "distros", d.file);
	if (existsSync(dest) && sha(readFileSync(dest)) === d.sha256) continue;
	console.log(`downloading ${d.file} (${(d.size / 1e6).toFixed(1)} MB)`);
	const bytes = Buffer.from(await (await fetch(base + d.file)).arrayBuffer());
	if (bytes.length !== d.size || sha(bytes) !== d.sha256) throw new Error(`${d.file}: size or sha256 mismatch`);
	writeFileSync(dest, bytes);
}
console.log(`vendor/ ready (unkernel ${ukPkg.version})`);
