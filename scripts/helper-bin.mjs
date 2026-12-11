// The helper as one file per OS, nothing else to install (no Node): Bun
// compiles helper/ with its runtime into a single executable, for every
// target from any machine.
//
//   bun scripts/helper-bin.mjs OUTDIR [target...]
//
// Targets (default all): linux-x64 linux-arm64 darwin-arm64 darwin-x64 windows-x64.
// Writes OUTDIR/webrange-helper-TARGET[.exe]. CI (.github/workflows/engine.yml)
// publishes them with the VM.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const out = resolve(process.argv[2] ?? "dist");
const targets = process.argv.slice(3).length ? process.argv.slice(3) : ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64"];
mkdirSync(out, { recursive: true });
// agent.py goes in as a string (docker.mjs reads WEBRANGE_AGENT_PY before the file).
const tmp = mkdtempSync(join(root, "helper", ".bin-"));
try {
	writeFileSync(join(tmp, "agent.mjs"), `globalThis.WEBRANGE_AGENT_PY = ${JSON.stringify(readFileSync(join(root, "helper", "agent.py"), "utf8"))};\n`);
	writeFileSync(join(tmp, "entry.mjs"), `import "./agent.mjs";\nimport "../webrange-helper.mjs";\n`);
	for (const t of targets) {
		const file = join(out, `webrange-helper-${t}${t.startsWith("windows") ? ".exe" : ""}`);
		const r = spawnSync("bun", ["build", "--compile", "--minify-syntax", `--target=bun-${t}`, join(tmp, "entry.mjs"), "--outfile", file], { stdio: "inherit" });
		if (r.status !== 0) process.exit(r.status ?? 1);
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
