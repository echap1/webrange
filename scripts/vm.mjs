// Smoke test of the helper's own VM (helper/vm.mjs, engine/): boot it the
// way the helper does on this OS, then through its guarded Docker API:
//   - a request without the token is refused;
//   - pull an image, run a container, read its output;
//   - build an image with BuildKit in the VM (a Dockerfile heredoc);
//   - with AMD64=1 (arm64 hosts), run an amd64 image (Rosetta or QEMU in the VM);
//   - stop the VM cleanly, boot it again and find the image still there (its disk).
//
//   WEBRANGE_ENGINE_URL=DIR node scripts/vm.mjs     DIR: engine/build-*.sh output
//
// WEBRANGE_HOME (default: a temp dir) holds the downloads and the VM's disk;
// WEBRANGE_QEMU picks a QEMU; VM_BACKEND forces vfkit, qemu or wsl;
// IMAGE (default alpine:3.22) is what it pulls. CI runs it on Linux and
// Windows (.github/workflows/engine.yml).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";

process.env.WEBRANGE_HOME ??= mkdtempSync(join(tmpdir(), "webrange-vm-"));
const { HelperVm } = await import("../helper/vm.mjs");
const { tarOf } = await import("../helper/docker.mjs");

const IMAGE = process.env.IMAGE ?? "alpine:3.22";
let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};

const vm = new HelperVm({ backend: process.env.VM_BACKEND || undefined, log: (m) => console.log(m) });
process.on("exit", () => vm.kill());
let t = Date.now();
let d = await vm.start((s) => console.log(`  … ${s}`));
check(`the VM is up in ${((Date.now() - t) / 1000).toFixed(0)} s`, true, JSON.stringify(vm.status()));

// Without the token: refused.
const noToken = await new Promise((resolve) => {
	const { headers, text, vm: _, ...conn } = d.ep;
	const r = request({ ...conn, agent: false, method: "GET", path: "/version" }, (res) => {
		res.resume();
		resolve(res.statusCode);
	});
	r.on("error", (e) => resolve(e.message));
	r.end();
});
check("the API refuses requests without the token", noToken === 403, String(noToken));

const runOut = async (image, cmd, platform) => {
	const c = await d.json("POST", `/containers/create${platform ? `?platform=${encodeURIComponent(platform)}` : ""}`, { Image: image, Cmd: ["sh", "-c", cmd] });
	await d.json("POST", `/containers/${c.Id}/start`);
	await d.json("POST", `/containers/${c.Id}/wait`);
	const r = await d.req("GET", `/containers/${c.Id}/logs?stdout=1&stderr=1`);
	await d.req("DELETE", `/containers/${c.Id}?force=1`);
	// Strip the 8-byte stream headers.
	let out = "", b = r.body;
	while (b.length >= 8) {
		const n = b.readUInt32BE(4);
		out += b.subarray(8, 8 + n).toString();
		b = b.subarray(8 + n);
	}
	return out.trim();
};

t = Date.now();
let err = null;
await d.lines("POST", `/images/create?fromImage=${encodeURIComponent(IMAGE)}`, null, (m) => { if (m.error) err = m.error; });
check(`pull ${IMAGE}`, !err, err ?? `${((Date.now() - t) / 1000).toFixed(1)} s`);
let out = await runOut(IMAGE, "echo hello from $(uname -m)");
check("run a container", /^hello from (x86_64|aarch64)$/.test(out), out);

t = Date.now();
const dockerfile = `FROM ${IMAGE}\nRUN <<EOF\necho built-with-buildkit > /built\nEOF\nCMD ["cat", "/built"]\n`;
const tar = tarOf([{ path: "Dockerfile", data: Buffer.from(dockerfile), mode: 0o644, uid: 0, gid: 0 }]);
const lines = [];
let code = null;
const status = await d.textLines("POST", "/webrange/build?t=webrange-smoke:1&dockerfile=Dockerfile", tar, (l) => {
	const x = /^webrange-build-exit (\d+)$/.exec(l);
	if (x) code = Number(x[1]);
	else lines.push(l);
}, { "content-type": "application/x-tar" });
check("build with BuildKit in the VM (a Dockerfile heredoc)", status === 200 && code === 0, code === 0 ? `${((Date.now() - t) / 1000).toFixed(1)} s` : lines.slice(-5).join(" | "));
out = await runOut("webrange-smoke:1", "cat /built");
check("the built image runs", out === "built-with-buildkit", out);

if (process.env.AMD64) {
	await d.lines("POST", `/images/create?fromImage=${encodeURIComponent(IMAGE)}&platform=linux/amd64`, null, () => {});
	out = await runOut(IMAGE, "uname -m", "linux/amd64");
	check(`an amd64 image runs on ${vm.status().arch} (${vm.status().x86})`, out === "x86_64", out);
}

t = Date.now();
await vm.stop();
check("the VM stops cleanly", !vm.proc, `${((Date.now() - t) / 1000).toFixed(1)} s`);
t = Date.now();
d = await vm.start();
const img = await d.json("GET", "/images/webrange-smoke:1/json").catch(() => null);
check("boots again with its disk (the built image is still there)", !!img, `${((Date.now() - t) / 1000).toFixed(0)} s`);
await d.req("DELETE", "/images/webrange-smoke:1?force=1").catch(() => {});
await vm.stop();

console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
