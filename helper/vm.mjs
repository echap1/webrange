// The helper's own Docker: a small Linux VM (engine/ in the repository) with
// Docker Engine inside, for computers without Docker. Nothing to install and
// no admin rights: the helper downloads the VM (about 100 MB, once) and runs
// it with what the OS offers a normal user:
//
//   macOS    Apple's Virtualization framework, through vfkit (downloaded
//            too). On Apple silicon, Rosetta runs amd64 images when it is
//            installed; else QEMU's user emulator in the VM does (slower).
//   Linux    QEMU: the system's if installed, else a bundled one that runs
//            on any distro. KVM when /dev/kvm is usable (fast), else
//            QEMU's software CPU (slower, still well ahead of the browser).
//   Windows  WSL2 when it is set up (the VM becomes a WSL distro), else the
//            bundled QEMU: with the Windows Hypervisor Platform if it is on,
//            else the software CPU.
//
// The helper talks to the VM's Docker Engine API as to any Docker (docker.mjs),
// through webrange-engine in the VM (engine/proxy), which wants a per-boot
// token on every connection, so other programs on this computer and web
// pages can't use it. The token reaches the VM on a small config disk (QEMU,
// vfkit) or stdin (WSL), never on the kernel command line, which containers
// can read.
//
// Where things go: downloads in the user cache directory (~/.cache/webrange,
// ~/Library/Caches/webrange, %LOCALAPPDATA%\webrange\cache), the VM's disk
// (Docker's images and containers, grows as needed up to --vm-disk) in the
// data directory (~/.local/share/webrange, ~/.webrange,
// %LOCALAPPDATA%\webrange). $WEBRANGE_HOME puts both under one directory.
// The VM starts when a page first needs it and stops with the helper.

import { spawn, execFile, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { arch as hostArch, cpus, homedir, platform, totalmem } from "node:os";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { Docker } from "./docker.mjs";

/** The release the VM's files come from (GitHub release of the repository; CI builds it from engine/). Bump with incompatible changes to engine/. */
export const ENGINE_RELEASE = "engine-v1";
const ENGINE_URL = process.env.WEBRANGE_ENGINE_URL ?? `https://github.com/echap1/webrange/releases/download/${ENGINE_RELEASE}`;
const VFKIT_VERSION = "v0.6.4";
const VFKIT_URL = `https://github.com/crc-org/vfkit/releases/download/${VFKIT_VERSION}/vfkit`;
/** The VM's API port inside it (QEMU forwards a free 127.0.0.1 port to it; vfkit maps it to a socket). */
const GUEST_PORT = 2375;
const ROSETTA = "/Library/Apple/usr/libexec/oah/libRosettaRuntime";
const WSL_NAME = "webrange-engine";

/** Where downloads and the VM's disk live. */
export function vmDirs() {
	const h = homedir(), p = platform();
	if (process.env.WEBRANGE_HOME) return { cache: path.join(process.env.WEBRANGE_HOME, "cache"), data: process.env.WEBRANGE_HOME };
	if (p === "win32") {
		const b = path.join(process.env.LOCALAPPDATA ?? path.join(h, "AppData", "Local"), "webrange");
		return { cache: path.join(b, "cache"), data: b };
	}
	// macOS: no spaces in the paths (vfkit's device options are comma lists).
	if (p === "darwin") return { cache: path.join(h, "Library", "Caches", "webrange"), data: path.join(h, ".webrange") };
	return {
		cache: path.join(process.env.XDG_CACHE_HOME || path.join(h, ".cache"), "webrange"),
		data: path.join(process.env.XDG_DATA_HOME || path.join(h, ".local", "share"), "webrange"),
	};
}

const guestArch = () => (hostArch() === "arm64" ? "aarch64" : "x86_64");
const mb = (n) => `${Math.round(n / 1e6)} MB`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A free TCP port on 127.0.0.1. */
function freePort() {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.on("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
}

/** A program on $PATH, or null. */
function which(name) {
	const exts = platform() === "win32" ? ["", ".exe"] : [""];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		for (const e of exts) {
			const f = path.join(dir, name + e);
			try {
				fs.accessSync(f, fs.constants.X_OK);
				if (fs.statSync(f).isFile()) return f;
			} catch {}
		}
	}
	return null;
}

/** Unpack a .tar.gz (regular files, directories, symlinks; ustar, GNU long names, pax) into dest. */
export async function untar(file, dest) {
	fs.mkdirSync(dest, { recursive: true });
	const root = path.resolve(dest);
	const inside = (name) => {
		const p = path.resolve(root, name);
		if (p !== root && !p.startsWith(root + path.sep)) throw new Error(`bad path in archive: ${name}`);
		return p;
	};
	const str = (b, o, n) => b.subarray(o, o + n).toString("utf8").replace(/\0.*$/s, "");
	const num = (b, o, n) => parseInt(str(b, o, n).trim() || "0", 8);
	let buf = Buffer.alloc(0);
	let cur = null; // { type, name, mode, link, left, pad, fd?, meta?: Buffer[] }
	let pax = null, longName = null;
	const begin = (h) => {
		let name = str(h, 0, 100);
		const prefix = str(h, 345, 155);
		if (prefix) name = `${prefix}/${name}`;
		if (pax?.path) name = pax.path;
		if (longName) name = longName;
		const size = pax?.size != null ? Number(pax.size) : num(h, 124, 12);
		const e = { type: String.fromCharCode(h[156] || 48), name: name.replace(/^\.\//, ""), mode: num(h, 100, 8) & 0o777, link: pax?.linkpath ?? str(h, 157, 100), left: size, pad: (512 - (size % 512)) % 512 };
		if (e.type === "x" || e.type === "g" || e.type === "L") { e.meta = []; return e; }
		pax = longName = null;
		if (!e.name || e.name === ".") return e;
		const p = inside(e.name);
		if (e.type === "5") fs.mkdirSync(p, { recursive: true });
		else {
			fs.mkdirSync(path.dirname(p), { recursive: true });
			if (e.type === "2") {
				fs.rmSync(p, { force: true });
				try { fs.symlinkSync(e.link, p); } catch {}
			} else if (e.type === "0" || e.type === "7") {
				fs.rmSync(p, { force: true });
				e.fd = fs.openSync(p, "w", e.mode || 0o644);
			}
		}
		return e;
	};
	const end = (e) => {
		if (e.fd != null) {
			fs.closeSync(e.fd);
			if (platform() !== "win32") fs.chmodSync(inside(e.name), e.mode || 0o644);
		}
		if (!e.meta) return;
		const data = Buffer.concat(e.meta).toString("utf8");
		if (e.type === "L") longName = data.replace(/\0.*$/s, "");
		else if (e.type === "x") {
			pax = {};
			for (const line of data.split("\n")) {
				const m = /^\d+ ([^=]+)=(.*)$/s.exec(line);
				if (m) pax[m[1]] = m[2];
			}
		}
	};
	for await (const d of fs.createReadStream(file).pipe(createGunzip())) {
		buf = buf.length ? Buffer.concat([buf, d]) : d;
		for (;;) {
			if (!cur) {
				if (buf.length < 512) break;
				const h = buf.subarray(0, 512);
				buf = buf.subarray(512);
				if (h.every((x) => x === 0)) continue;
				cur = begin(h);
			}
			if (cur.left) {
				const n = Math.min(cur.left, buf.length);
				if (!n) break;
				const part = buf.subarray(0, n);
				if (cur.fd != null) fs.writeSync(cur.fd, part);
				else if (cur.meta) cur.meta.push(Buffer.from(part));
				buf = buf.subarray(n);
				cur.left -= n;
				if (cur.left) break;
			}
			if (cur.pad) {
				const n = Math.min(cur.pad, buf.length);
				buf = buf.subarray(n);
				cur.pad -= n;
				if (cur.pad) break;
			}
			end(cur);
			cur = null;
		}
	}
	if (cur) throw new Error(`${file}: archive ends early`);
}

/**
 * The helper's VM. One per helper; every page that picks it shares it.
 * status() is what pages see; start() boots it (once) and resolves its Docker.
 */
export class HelperVm {
	constructor({ cpus: n, memoryMiB, diskGiB, backend, log = console.log, onStatus } = {}) {
		const cores = cpus().length || 2;
		this.cpus = n || Math.max(1, Math.min(4, Math.floor(cores / 2) || 1));
		this.memoryMiB = memoryMiB || Math.max(1024, Math.min(4096, Math.floor(totalmem() / 4 / 2 ** 20)));
		this.diskGiB = diskGiB || 64;
		this.forced = backend;
		this.log = log;
		this.onStatus = onStatus;
		this.dirs = vmDirs();
		this.vmDir = path.join(this.dirs.data, "vm");
		this.state = "off";
		this.error = null;
		this.docker = null;
		this.proc = null;
		this.starting = null;
		this.backend = null;
		this.detail = null;
		this.progress = null;
		this.progressWaiters = new Set();
	}

	/** What pages see: { state: off|starting|ready|failed, backend, arch, os, version, x86, error, progress }. */
	status() {
		const p = platform();
		const backend = this.backend ?? (this.forced || (p === "darwin" ? "vfkit" : p === "win32" ? "wsl or qemu" : "qemu"));
		const x86 = guestArch() === "x86_64" ? "native" : p === "darwin" && fs.existsSync(ROSETTA) ? "Rosetta" : "QEMU (slower)";
		return {
			state: this.state, backend, detail: this.detail, arch: guestArch() === "x86_64" ? "amd64" : "arm64", os: "linux", x86,
			cpus: this.cpus, memoryMiB: this.memoryMiB, version: this.version ?? null, error: this.error ?? undefined, progress: this.progress ?? undefined,
		};
	}

	setProgress(text) {
		this.progress = text;
		for (const f of this.progressWaiters) f(text);
		this.onStatus?.();
	}

	/** Boot the VM if it isn't up: resolves its Docker. onProgress(text) while it starts. */
	async start(onProgress) {
		if (this.state === "ready" && this.docker) return this.docker;
		if (onProgress) {
			this.progressWaiters.add(onProgress);
			if (this.progress) onProgress(this.progress);
		}
		try {
			this.starting ??= this.boot().finally(() => (this.starting = null));
			return await this.starting;
		} finally {
			if (onProgress) this.progressWaiters.delete(onProgress);
		}
	}

	async boot() {
		this.state = "starting";
		this.error = null;
		this.onStatus?.();
		const t0 = Date.now();
		try {
			await fsp.mkdir(this.vmDir, { recursive: true });
			await fsp.mkdir(this.dirs.cache, { recursive: true });
			await this.killStale();
			const p = platform();
			let backend = this.forced;
			if (!backend) backend = p === "darwin" ? "vfkit" : p === "win32" ? ((await this.wslUsable()) ? "wsl" : "qemu") : "qemu";
			this.backend = backend;
			this.token = randomBytes(24).toString("hex");
			let ep;
			if (backend === "wsl") {
				try {
					ep = await this.bootWsl();
				} catch (e) {
					if (this.forced) throw e;
					this.log(`  the helper's VM: WSL2 didn't work (${e.message}); using QEMU instead`);
					this.backend = backend = "qemu";
				}
			}
			if (backend === "qemu") ep = await this.bootQemu();
			else if (backend === "vfkit") ep = await this.bootVfkit();
			else if (!ep) throw new Error(`unknown VM backend ${backend} (vfkit, qemu or wsl)`);
			this.setProgress("Starting Docker in the VM");
			const docker = (this.api = new Docker({ ...ep, headers: { "x-webrange-token": this.token }, vm: true }));
			const limit = this.slow ? 600000 : 180000;
			for (;;) {
				const st = await docker.check();
				if (!st.error) {
					this.version = st.version;
					break;
				}
				if (this.exited) throw new Error(`the VM stopped while starting (${this.exitText ?? "?"})${this.consoleTail() || `\n${readTail(path.join(this.vmDir, "hypervisor.log"))}`}`);
				if (Date.now() - t0 > limit) throw new Error(`the VM didn't start in ${limit / 60000} minutes (${st.error})${this.consoleTail()}`);
				await sleep(500);
			}
			this.docker = docker;
			this.state = "ready";
			this.progress = null;
			this.log(`  the helper's VM is up in ${((Date.now() - t0) / 1000).toFixed(0)} s: Docker ${this.version}, ${this.backend}${this.detail ? ` (${this.detail})` : ""}, ${this.cpus} CPUs, ${this.memoryMiB} MiB`);
			this.onStatus?.();
			return docker;
		} catch (e) {
			this.state = "failed";
			this.error = e.message;
			this.progress = null;
			this.log(`  the helper's VM failed: ${e.message}`);
			this.kill();
			this.onStatus?.();
			throw e;
		}
	}

	consoleTail() {
		try {
			const t = fs.readFileSync(path.join(this.vmDir, "console.log"), "utf8").trim().split("\n").slice(-8).join("\n");
			return t ? `\n${t}` : "";
		} catch {
			return "";
		}
	}

	// --- Downloads ---------------------------------------------------------

	/** The release's manifest ({ files: { name: { sha256, size } } }), or null offline. */
	async manifest() {
		if (this.man !== undefined) return this.man;
		const local = !/^https?:/.test(ENGINE_URL);
		try {
			const text = local ? await fsp.readFile(path.join(ENGINE_URL, "manifest.json"), "utf8") : await (async () => {
				const r = await fetch(`${ENGINE_URL}/manifest.json`);
				if (!r.ok) throw new Error(`HTTP ${r.status}`);
				return r.text();
			})();
			this.man = JSON.parse(text);
		} catch (e) {
			this.log(`  the helper's VM: no manifest from ${ENGINE_URL} (${e.message}); using what is downloaded`);
			this.man = null;
		}
		return this.man;
	}

	/** A file of the release, downloaded (or updated) into the cache: its path and hash. */
	async asset(name, label) {
		const man = await this.manifest();
		const want = man?.files?.[name];
		const dest = path.join(this.dirs.cache, name);
		const hashFile = `${dest}.sha256`;
		const have = await fsp.readFile(hashFile, "utf8").catch(() => null);
		if (have && fs.existsSync(dest) && (!want || want.sha256 === have.trim())) return { file: dest, sha256: have.trim() };
		if (!man && !/^https?:/.test(ENGINE_URL) && fs.existsSync(path.join(ENGINE_URL, name))) {
			// A local build without a manifest: use it as it is.
			const sha256 = await sha256File(path.join(ENGINE_URL, name));
			if (have?.trim() !== sha256 || !fs.existsSync(dest)) {
				await fsp.copyFile(path.join(ENGINE_URL, name), dest);
				await fsp.writeFile(hashFile, sha256);
			}
			return { file: dest, sha256 };
		}
		if (!want) throw new Error(`can't download ${name} (${man ? "not in the release" : `no connection to ${ENGINE_URL}`})`);
		await this.download(/^https?:/.test(ENGINE_URL) ? `${ENGINE_URL}/${name}` : path.join(ENGINE_URL, name), dest, want, label);
		await fsp.writeFile(hashFile, want.sha256);
		return { file: dest, sha256: want.sha256 };
	}

	/** Download url to dest (via a temp file), checking size and sha256 when given. */
	async download(url, dest, want, label) {
		const tmp = `${dest}.part`;
		const h = createHash("sha256");
		let got = 0, last = 0;
		const total = want?.size ?? 0;
		this.log(`  downloading ${url}`);
		if (!/^https?:/.test(url)) {
			await fsp.copyFile(url, tmp);
			h.update(await fsp.readFile(tmp));
		} else {
			const r = await fetch(url);
			if (!r.ok || !r.body) throw new Error(`downloading ${url}: HTTP ${r.status}`);
			const size = total || Number(r.headers.get("content-length")) || 0;
			const out = fs.createWriteStream(tmp);
			for await (const chunk of r.body) {
				h.update(chunk);
				got += chunk.length;
				if (!out.write(chunk)) await new Promise((res) => out.once("drain", res));
				if (Date.now() - last > 300) {
					last = Date.now();
					this.setProgress(`Downloading ${label}: ${mb(got)}${size ? ` of ${mb(size)}` : ""}`);
				}
			}
			await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
		}
		const sum = h.digest("hex");
		if (want?.sha256 && sum !== want.sha256) {
			await fsp.rm(tmp, { force: true });
			throw new Error(`downloading ${url}: checksum mismatch`);
		}
		await fsp.rename(tmp, dest);
		return sum;
	}

	/** The VM's kernel, initrd and root, unpacked: { kernel, initrd, rootfs }. */
	async engineFiles() {
		const name = `engine-${guestArch()}.tar.gz`;
		const { file, sha256 } = await this.asset(name, "the helper's VM");
		const dir = path.join(this.dirs.cache, `engine-${guestArch()}`);
		const stamp = path.join(dir, ".sha256");
		if ((await fsp.readFile(stamp, "utf8").catch(() => "")) !== sha256) {
			this.setProgress("Unpacking the VM");
			await fsp.rm(dir, { recursive: true, force: true });
			await untar(file, dir);
			await fsp.writeFile(stamp, sha256);
		}
		return { kernel: path.join(dir, "kernel"), initrd: path.join(dir, "initrd.img"), rootfs: path.join(dir, "rootfs.img"), dir };
	}

	/** The config disk: the token (and the host's proxy settings) for the VM, read once at boot. */
	async configDisk(extra = {}) {
		const lines = ["WEBRANGE", `token=${this.token}`, `port=${GUEST_PORT}`];
		for (const k of ["https_proxy", "http_proxy", "no_proxy"]) {
			const v = process.env[k] ?? process.env[k.toUpperCase()];
			if (v) lines.push(`${k}=${v}`);
		}
		// Extra CA certificates the host trusts (a TLS-inspecting proxy's), for pulls.
		const ca = process.env.WEBRANGE_VM_CA ?? process.env.NODE_EXTRA_CA_CERTS;
		if (ca) {
			try {
				lines.push(`ca=${(await fsp.readFile(ca)).toString("base64")}`);
			} catch {}
		}
		for (const [k, v] of Object.entries(extra)) lines.push(`${k}=${v}`);
		const text = Buffer.from(lines.join("\n") + "\n");
		const size = Math.max(4096, Math.ceil(text.length / 4096) * 4096);
		const buf = Buffer.alloc(size);
		text.copy(buf);
		const file = path.join(this.vmDir, "config.img");
		await fsp.writeFile(file, buf, { mode: 0o600 });
		return file;
	}

	/** The data disk (Docker's images and containers): a sparse raw file, or qcow2 where files aren't sparse (Windows). */
	async dataDisk(qemuImg) {
		const raw = path.join(this.vmDir, "data.img"), qcow = path.join(this.vmDir, "data.qcow2");
		if (fs.existsSync(qcow)) return { file: qcow, format: "qcow2" };
		if (fs.existsSync(raw)) return { file: raw, format: "raw" };
		if (platform() === "win32" && qemuImg) {
			const r = spawnSync(qemuImg, ["create", "-q", "-f", "qcow2", qcow, `${this.diskGiB}G`], { windowsHide: true });
			if (r.status === 0) return { file: qcow, format: "qcow2" };
		}
		const fh = await fsp.open(raw, "w");
		await fh.truncate(this.diskGiB * 2 ** 30);
		await fh.close();
		return { file: raw, format: "raw" };
	}

	// --- Running it -----------------------------------------------------------

	/** Run the hypervisor; its output goes to vm/hypervisor.log. */
	spawnVm(cmd, args, opts = {}) {
		const logFile = path.join(this.vmDir, "hypervisor.log");
		const out = fs.openSync(logFile, "w");
		this.log(`  the helper's VM: ${[cmd, ...args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
		const p = spawn(cmd, args, { stdio: [opts.stdin ?? "ignore", out, out], windowsHide: true, env: { ...process.env, ...opts.env } });
		fs.closeSync(out);
		this.proc = p;
		this.exited = false;
		p.on("error", (e) => {
			this.exited = true;
			this.error = e.message;
		});
		p.on("exit", (code, sig) => {
			this.exited = true;
			// (Windows: 3221225781 = 0xC0000135, a DLL is missing.)
			this.exitText = sig ?? `exit ${code}${code > 0x7fffffff ? ` = 0x${code.toString(16).toUpperCase()}` : ""}`;
			if (this.proc === p) this.proc = null;
			fs.rmSync(path.join(this.vmDir, "pid"), { force: true });
			if (this.state === "ready") {
				this.state = "failed";
				this.error = `the VM stopped (${sig ?? `exit ${code}`})${this.consoleTail() || readTail(logFile)}`;
				this.docker = null;
				this.log(`  ${this.error}`);
				this.onStatus?.();
			}
		});
		if (p.pid) fs.writeFileSync(path.join(this.vmDir, "pid"), JSON.stringify({ pid: p.pid, backend: this.backend }));
		return p;
	}

	/** A VM an earlier helper left running (it crashed or was killed) holds the disk: stop it. */
	async killStale() {
		let old;
		try {
			old = JSON.parse(fs.readFileSync(path.join(this.vmDir, "pid"), "utf8"));
		} catch {
			return;
		}
		const pid = Number(old.pid);
		if (!pid) return;
		let ours = false;
		try {
			process.kill(pid, 0);
			if (platform() === "linux") ours = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(this.vmDir);
			else if (platform() === "darwin") ours = (await run("ps", ["-o", "command=", "-p", String(pid)])).includes(this.vmDir);
			else ours = /qemu-system/i.test(await run("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"]));
		} catch {}
		if (ours) {
			this.log(`  stopping the VM an earlier helper left running (pid ${pid})`);
			try { process.kill(pid, "SIGKILL"); } catch {}
			await sleep(500);
		}
		fs.rmSync(path.join(this.vmDir, "pid"), { force: true });
	}

	/** QEMU: Linux (system or bundled QEMU, KVM or not), Windows (bundled, WHPX or not). */
	async bootQemu() {
		const q = await this.qemu();
		const { kernel, initrd, rootfs } = await this.engineFiles();
		const data = await this.dataDisk(q.img);
		const config = await this.configDisk();
		const port = await freePort();
		const ga = guestArch();
		const consoleLog = path.join(this.vmDir, "console.log");
		const kvm = platform() === "linux" && (() => {
			try { fs.accessSync("/dev/kvm", fs.constants.R_OK | fs.constants.W_OK); return true; } catch { return false; }
		})();
		const base = [
			...(ga === "x86_64" ? ["-machine", "q35"] : ["-machine", "virt,gic-version=max"]),
			"-smp", String(this.cpus), "-m", String(this.memoryMiB),
			"-nodefaults", "-no-user-config", "-display", "none", "-no-reboot",
			...(q.share ? ["-L", q.share] : []),
			"-serial", `file:${consoleLog}`,
			"-kernel", kernel, "-initrd", initrd,
			"-append", `console=${ga === "x86_64" ? "ttyS0" : "ttyAMA0"} panic=-1 quiet`,
			"-drive", `if=virtio,format=raw,readonly=on,file=${rootfs}`,
			"-drive", `if=virtio,format=${data.format},file=${data.file}`,
			"-drive", `if=virtio,format=raw,readonly=on,file=${config}`,
			"-netdev", `user,id=n0,hostfwd=tcp:127.0.0.1:${port}-:${GUEST_PORT}`,
			"-device", "virtio-net-pci,netdev=n0,romfile=",
			"-device", "virtio-rng-pci",
		];
		const tries = platform() === "win32"
			? [{ accel: ["-accel", "whpx,kernel-irqchip=off", "-cpu", "max"], detail: "Windows Hypervisor Platform" }, { accel: ["-accel", "tcg,thread=multi,tb-size=512", "-cpu", "max"], detail: "software CPU: turn on the Windows Hypervisor Platform for speed", slow: true }]
			: kvm ? [{ accel: ["-accel", "kvm", "-cpu", "host"], detail: "KVM" }]
			: [{ accel: ["-accel", "tcg,thread=multi,tb-size=512", "-cpu", "max"], detail: fs.existsSync("/dev/kvm") ? "software CPU: no access to /dev/kvm (add yourself to the kvm group for speed)" : "software CPU: no KVM here", slow: true }];
		for (const [i, t] of tries.entries()) {
			this.detail = `${q.label}, ${t.detail}`;
			this.slow = !!t.slow;
			this.setProgress(`Booting the VM (${t.detail.replace(/:.*/, "")})`);
			await fsp.rm(consoleLog, { force: true });
			const p = this.spawnVm(q.cmd, [...q.pre, ...base, ...t.accel], { env: q.env });
			if (i === tries.length - 1) break;
			// A hypervisor that isn't there makes QEMU exit at once: try the next way.
			const quit = await Promise.race([new Promise((r) => p.once("exit", () => r(true))), sleep(4000).then(() => false)]);
			if (!quit) break;
			this.log(`  QEMU with ${t.detail} didn't start (${this.exitText}): ${readTail(path.join(this.vmDir, "hypervisor.log"))}`);
		}
		return { host: "127.0.0.1", port, text: `the helper's VM (QEMU, 127.0.0.1:${port})` };
	}

	/** Which QEMU: $WEBRANGE_QEMU, the system's, else the bundle: { cmd, pre, env, share, img, label }. */
	async qemu() {
		const ga = guestArch();
		const exe = `qemu-system-${ga}`;
		const sys = process.env.WEBRANGE_QEMU || which(exe) || (platform() === "win32" && [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "qemu", `${exe}.exe`)].find((f) => fs.existsSync(f)));
		if (sys) {
			const img = path.join(path.dirname(sys), platform() === "win32" ? "qemu-img.exe" : "qemu-img");
			return { cmd: sys, pre: [], env: {}, share: null, img: fs.existsSync(img) ? img : which("qemu-img"), label: "QEMU" };
		}
		if (platform() === "win32") {
			if (ga !== "x86_64") throw new Error("Windows on Arm needs WSL2 for the helper's VM (wsl --install)");
			const { file, sha256 } = await this.asset("qemu-windows-x86_64.tar.gz", "QEMU");
			const dir = await this.unpacked(file, sha256, "qemu-windows-x86_64");
			const b = path.join(dir, "qemu");
			return { cmd: path.join(b, "qemu-system-x86_64.exe"), pre: [], env: {}, share: path.join(b, "share"), img: path.join(b, "qemu-img.exe"), label: "bundled QEMU" };
		}
		if (platform() !== "linux") throw new Error(`no QEMU for ${platform()}`);
		const { file, sha256 } = await this.asset(`qemu-linux-${ga}.tar.gz`, "QEMU");
		const dir = await this.unpacked(file, sha256, `qemu-linux-${ga}`);
		const b = path.join(dir, "qemu");
		// Alpine's QEMU through its own musl loader: runs on any distro.
		return {
			cmd: path.join(b, "lib", `ld-musl-${ga}.so.1`), pre: ["--library-path", path.join(b, "lib"), path.join(b, "bin", exe)],
			env: { QEMU_MODULE_DIR: path.join(b, "lib", "qemu") }, share: path.join(b, "share", "qemu"), img: null, label: "bundled QEMU",
		};
	}

	async unpacked(file, sha256, name) {
		const dir = path.join(this.dirs.cache, name);
		const stamp = path.join(dir, ".sha256");
		if ((await fsp.readFile(stamp, "utf8").catch(() => "")) !== sha256) {
			this.setProgress(`Unpacking ${name}`);
			await fsp.rm(dir, { recursive: true, force: true });
			await untar(file, dir);
			await fsp.writeFile(stamp, sha256);
		}
		return dir;
	}

	/** macOS: Virtualization.framework through vfkit; the API on a vsock port vfkit maps to a socket here. */
	async bootVfkit() {
		const vfkit = process.env.WEBRANGE_VFKIT || which("vfkit") || (await this.vfkit());
		const { kernel, initrd, rootfs } = await this.engineFiles();
		const data = await this.dataDisk();
		const config = await this.configDisk();
		const sock = path.join(this.vmDir, "docker.sock");
		await fsp.rm(sock, { force: true });
		const consoleLog = path.join(this.vmDir, "console.log");
		await fsp.rm(consoleLog, { force: true });
		const arm = guestArch() === "aarch64";
		this.detail = `Virtualization framework${arm ? (fs.existsSync(ROSETTA) ? ", Rosetta for amd64" : ", QEMU for amd64 (install Rosetta for speed: softwareupdate --install-rosetta)") : ""}`;
		this.setProgress("Booting the VM");
		this.spawnVm(vfkit, [
			"--cpus", String(this.cpus), "--memory", String(this.memoryMiB),
			"--bootloader", `linux,kernel=${kernel},initrd=${initrd},cmdline="console=hvc0 panic=-1 quiet"`,
			"--device", `virtio-blk,path=${rootfs}`,
			"--device", `virtio-blk,path=${data.file}`,
			"--device", `virtio-blk,path=${config}`,
			"--device", "virtio-net,nat",
			"--device", `virtio-vsock,port=${GUEST_PORT},socketURL=${sock},connect`,
			"--device", `virtio-serial,logFilePath=${consoleLog}`,
			"--device", "virtio-rng",
			...(arm ? ["--device", "rosetta,mountTag=rosetta,ignoreIfMissing"] : []),
		]);
		return { socketPath: sock, text: `the helper's VM (vfkit, ${sock})` };
	}

	/** vfkit (Apache-2.0, signed for the Virtualization framework), downloaded once. */
	async vfkit() {
		const f = path.join(this.dirs.cache, `vfkit-${VFKIT_VERSION}`);
		if (!fs.existsSync(f)) {
			await this.download(VFKIT_URL, f, null, "vfkit");
			await fsp.chmod(f, 0o755);
		}
		return f;
	}

	/** Whether WSL is installed (it runs the VM's distro as WSL2). */
	async wslUsable() {
		if (platform() !== "win32") return false;
		try {
			await run("wsl.exe", ["--status"], 15000);
			return true;
		} catch {
			return false;
		}
	}

	/** Windows with WSL2: the VM's root as a WSL distro of its own (imported once, again when it changes). */
	async bootWsl() {
		const name = `wsl-${guestArch()}.tar.gz`;
		const { file, sha256 } = await this.asset(name, "the helper's VM");
		const dir = path.join(this.vmDir, "wsl");
		const stamp = path.join(dir, ".sha256");
		const list = wslText(spawnSync("wsl.exe", ["-l", "-q"], { windowsHide: true }).stdout);
		const have = list.split(/\r?\n/).some((l) => l.trim() === WSL_NAME);
		if (!have || (await fsp.readFile(stamp, "utf8").catch(() => "")) !== sha256) {
			this.setProgress("Setting up the VM in WSL");
			if (have) spawnSync("wsl.exe", ["--unregister", WSL_NAME], { windowsHide: true });
			await fsp.mkdir(dir, { recursive: true });
			const r = spawnSync("wsl.exe", ["--import", WSL_NAME, dir, file, "--version", "2"], { windowsHide: true });
			if (r.status !== 0) throw new Error(`wsl --import: ${wslText(r.stdout).trim() || wslText(r.stderr).trim() || `exit ${r.status}`}`);
			await fsp.writeFile(stamp, sha256);
		}
		const port = await freePort();
		this.detail = "WSL2";
		this.setProgress("Booting the VM (WSL2)");
		const p = this.spawnVm("wsl.exe", ["-d", WSL_NAME, "-u", "root", "--exec", "/bin/sh", "/etc/webrange/start.sh", "wsl", String(port)], { stdin: "pipe" });
		p.stdin.on("error", () => {});
		p.stdin.write(`${this.token}\n`);
		this.wslStdin = p.stdin;
		return { host: "127.0.0.1", port, text: `the helper's VM (WSL2, 127.0.0.1:${port})` };
	}

	/** Stop the VM: Docker shuts down cleanly, then the hypervisor goes. */
	async stop() {
		const p = this.proc, api = this.api;
		this.state = "off";
		this.docker = null;
		if (!p) return;
		await api?.req("POST", "/webrange/shutdown", { timeout: 3000 }).catch(() => {});
		this.wslStdin?.end();
		const gone = p.exitCode != null || await Promise.race([new Promise((r) => p.once("exit", () => r(true))), sleep(8000).then(() => false)]);
		if (!gone) this.kill();
		if (this.backend === "wsl") spawnSync("wsl.exe", ["--terminate", WSL_NAME], { windowsHide: true });
	}

	/** Kill the hypervisor now (the helper is exiting). */
	kill() {
		try { this.proc?.kill("SIGKILL"); } catch {}
		this.proc = null;
	}
}

/** wsl.exe writes UTF-16LE. */
function wslText(b) {
	if (!b?.length) return "";
	const s = b.includes(0) ? b.toString("utf16le") : b.toString("utf8");
	return s.replace(/\0/g, "");
}

function readTail(file) {
	try {
		return fs.readFileSync(file, "utf8").trim().split("\n").slice(-5).join("\n");
	} catch {
		return "";
	}
}

function run(cmd, args, timeout = 10000) {
	return new Promise((resolve, reject) => execFile(cmd, args, { timeout, windowsHide: true }, (e, out) => (e ? reject(e) : resolve(String(out)))));
}

async function sha256File(f) {
	const h = createHash("sha256");
	for await (const c of fs.createReadStream(f)) h.update(c);
	return h.digest("hex");
}
