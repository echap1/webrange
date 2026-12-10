// Dockerfile builds in the page: a box's `build:` (a Dockerfile, its build
// context's files, build args, a target stage) becomes a container image
// the box then runs like a pulled one.
//
// A build works the way BuildKit's does, step by step, each step's result
// cached:
//
// - FROM pulls the base image through the registry proxy (oci.js), or
//   starts from an earlier stage, or from nothing (scratch).
// - ENV, ARG, USER, WORKDIR, CMD, ENTRYPOINT, EXPOSE, LABEL, SHELL, ... change
//   the image's config.
// - RUN, COPY, ADD (and WORKDIR's mkdir) change its files: they run in a
//   builder box (an arm64 unkernel box of its own, not in the range) whose
//   root is an overlay over the image so far. What a step changed, the
//   overlay's upper directory, becomes the step's layer (nix/enter/ovltar.c
//   turns it into a tar with Docker's whiteouts), kept in OPFS beside pulled
//   layers (ImageStore.putLayer).
// - Every step has an id: the hash of the id before it and what the step
//   does (its command, the files it copies by content, its environment).
//   A step whose id is in the cache (ImageStore.getStep) isn't run again:
//   its layer is reused, like `docker build` reusing cached layers. The
//   builder box only boots for the first step that isn't cached, so a
//   build that is all cached takes no time.
//
// RUN steps reach the internet through the site's build egress
// (build/net.js, scripts/egress.mjs). The builder box runs foreign
// machines' images (an amd64-only base) through qemu-user, as image boxes do.
// One build runs at a time per range; each boots its own builder box and
// stops it when done.

import { RemoteVm } from "../remote-vm.js";
import { QEMU_BINFMT, normalizeArch } from "../arch.js";
import { Sha256 } from "../sha256.js";
import { fileBytes } from "../range.js";
import { BuildNet, BUILDER_IP } from "./net.js";
import { globMatch, hasGlob, pairs, parseDockerfile, stagesOf, substitutes, words } from "./dockerfile.js";

/** Bump to make every cached build step stale (a change in how steps run). */
const BUILDER_VERSION = 1;
const DISTRO = new URL("../../vendor/distros/alpine.erofs", import.meta.url).href;
const TOOLS = {
	enter: new URL("../../vendor/enter/enter", import.meta.url).href,
	ovltar: new URL("../../vendor/enter/ovltar", import.meta.url).href,
};
const BUILDER_MAC = "02:77:62:75:69:6c";
const ENTER = "/opt/webrange/enter";
const OVLTAR = "/opt/webrange/ovltar";
const R = "/b/root";
/** Where the build context is in the builder. */
const CTX = "/webrange/ctx";

const enc = new TextEncoder();
const sha = (s) => new Sha256().update(typeof s === "string" ? enc.encode(s) : s).hex();
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const clone = (o) => JSON.parse(JSON.stringify(o ?? {}));

/** A build context file's path, relative, without ./ or a leading slash. */
const relPath = (p) => String(p).replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "").replace(/\/\.\//g, "/");

/**
 * The build spec's identity: what the image will be for `want`. A built
 * image is kept under it (images/<key>.json), so the same build is never
 * run twice.
 */
export async function buildKey(build, want) {
	const ctx = (build.context ?? []).map((f) => [relPath(f.path), String(f.mode ?? ""), sha(fileBytes(f))]).sort();
	return sha(JSON.stringify({ v: BUILDER_VERSION, dockerfile: build.dockerfile ?? "", ctx, args: build.args ?? {}, target: build.target ?? null, want: want ?? null })).slice(0, 32);
}

/** One per running range: builds run one at a time; the same build asked twice runs once. */
export class Builds {
	constructor(range) {
		this.range = range;
		this.chain = Promise.resolve();
		this.jobs = new Map();
		this.current = null;
	}

	/**
	 * The image for a box's `build:` on platform `want`, built or from the
	 * cache: { image (as ImageStore.pull gives), log: [lines], cached }.
	 * onStatus({ step, total, text, cached, output }) while it builds.
	 */
	async build(build, want, { name = "box", onStatus = () => {} } = {}) {
		const images = this.range.images;
		const key = await buildKey(build, want);
		const hit = await images.builtImage(key);
		if (hit) return { image: hit, cached: true, log: ["The image was built before: nothing to do."] };
		let job = this.jobs.get(key);
		if (!job) {
			const run = () => {
				this.current = new Build(this.range, build, want, key, { name, onStatus });
				return this.current.run().finally(() => (this.current = null));
			};
			job = this.chain.then(run, run);
			this.chain = job.catch(() => {});
			this.jobs.set(key, job);
			job.then(() => this.jobs.delete(key), () => this.jobs.delete(key));
		}
		return job;
	}

	/** The range stops: so does a build in progress. */
	stop() {
		this.current?.stop();
	}
}

/** The builder box: an arm64 box on its own network, with /webrange/io for files in and out. */
class BuilderBox {
	static async start(range, log) {
		const b = new BuilderBox();
		b.net = await BuildNet.create();
		const port = await b.net.switch.addPort("builder/eth0", BUILDER_MAC, BUILDER_IP);
		await b.net.switch.ready();
		b.vm = new RemoteVm({
			name: "builder", arch: "arm64", distro: DISTRO, mac: BUILDER_MAC, macs: [BUILDER_MAC], ports: [port],
			tools: TOOLS, memoryMiB: 2048, io: true, log,
		});
		for (const [basename, p] of range.store.memory) b.vm.addStorePath({ basename, ...p });
		await b.vm.booted;
		const bridge = b.net.bridgeIp;
		const r = await b.sh([
			"/usr/lib/kw/net wait",
			`echo nameserver ${bridge} > /etc/resolv.conf`,
			"mkdir -p /b && mount -t tmpfs -o size=90%,mode=0755 webrange-build /b",
			`echo nameserver ${bridge} > /b/resolv.conf`,
			`printf '127.0.0.1\\tlocalhost\\n::1\\tlocalhost ip6-localhost ip6-loopback\\n${BUILDER_IP}\\tbuildkitsandbox\\n' > /b/hosts`,
			"echo buildkitsandbox > /b/hostname",
			"mkdir -p /b/empty",
		].join("\n"));
		if (r.exitCode) throw new Error(`starting the builder: ${r.stderr.trim()}`);
		// The egress answers (or not) within a few seconds; RUN steps wait for that.
		const t0 = Date.now();
		while (b.net.gateway.link.state === "connecting" && Date.now() - t0 < 8000) await new Promise((res) => setTimeout(res, 100));
		return b;
	}

	sh(cmd) {
		return this.vm.exec("sh", ["-c", cmd], { user: "root" });
	}

	stop() {
		this.vm?.terminate();
		this.net?.stop();
	}
}

/** One stage's image as the build goes: its layers, config and step id, and where it is in the builder. */
class StageState {
	constructor({ layers = [], config = {}, platform, id, size = 0 }) {
		this.layers = [...layers];
		this.size = size;
		this.config = clone(config);
		this.platform = platform;
		this.id = id;
		/** In the builder: lower directories, bottom first, and how many of `layers` they hold. */
		this.lowers = null;
		this.held = 0;
		/** Build args declared in this stage: name -> value. */
		this.args = {};
		this.cmdSet = false;
	}

	get env() {
		const out = {};
		for (const e of this.config.Env ?? []) {
			const i = e.indexOf("=");
			if (i > 0) out[e.slice(0, i)] = e.slice(i + 1);
		}
		return out;
	}

	setEnv(k, v) {
		const env = (this.config.Env ?? []).filter((e) => !e.startsWith(`${k}=`));
		env.push(`${k}=${v}`);
		this.config.Env = env;
	}
}

class Build {
	constructor(range, build, want, key, { name, onStatus }) {
		this.range = range;
		this.images = range.images;
		this.spec = build;
		this.want = want ?? "arm64";
		this.key = key;
		this.name = name;
		this.onStatus = onStatus;
		this.lines = [];
		this.box = null;
		this.mounts = 0;
		this.steps = 0;
		this.emulated = new Set();
		this.stopped = false;
		this.context = new Map(); // rel path -> { bytes, mode }
		for (const f of build.context ?? []) {
			const p = relPath(f.path);
			if (p) this.context.set(p, { bytes: fileBytes(f), mode: f.mode != null ? parseInt(String(f.mode), 8) : null });
		}
		this.ctxStaged = false;
	}

	log(line) {
		this.lines.push(line);
		console.debug(`[build ${this.name}] ${line}`);
	}

	stop() {
		this.stopped = true;
		this.box?.stop();
	}

	async run() {
		try {
			return await this.runSteps();
		} finally {
			this.box?.stop();
			this.box = null;
		}
	}

	async runSteps() {
		const ins = parseDockerfile(this.spec.dockerfile ?? "");
		const { globals, stages } = stagesOf(ins);
		const arch = normalizeArch(String(this.want).split("/").filter((x) => x !== "linux")[0]) ?? "arm64";
		const platformArgs = {
			TARGETPLATFORM: `linux/${arch}`, TARGETOS: "linux", TARGETARCH: arch, TARGETVARIANT: "",
			BUILDPLATFORM: "linux/arm64", BUILDOS: "linux", BUILDARCH: "arm64", BUILDVARIANT: "",
		};
		const given = Object.fromEntries(Object.entries(this.spec.args ?? {}).map(([k, v]) => [k, String(v ?? "")]));
		// Global ARGs (before the first FROM): for FROM lines, and as defaults for a stage's ARG NAME.
		const global = { ...platformArgs };
		for (const g of globals) for (const [k, v] of pairs(g, global)) global[k] = given[k] ?? v ?? global[k] ?? "";
		for (const s of stages) {
			s.from = words(s.from, global)[0] ?? "scratch";
			if (s.platform) s.platform = words(s.platform, global)[0];
		}
		const byName = (ref) => {
			const r = String(ref).toLowerCase();
			return stages.find((s) => s.name === r) ?? (/^\d+$/.test(r) ? stages[Number(r)] : null);
		};
		const target = this.spec.target ? byName(this.spec.target) : stages.at(-1);
		if (!target) throw new Error(`no stage named ${this.spec.target}`);
		// The stages the target needs, in order.
		const needed = new Set();
		const need = (s) => {
			if (needed.has(s)) return;
			needed.add(s);
			const base = byName(s.from);
			if (base && base.index < s.index) need(base);
			for (const i of s.ins) if ((i.op === "COPY" || i.op === "ADD") && i.flags.from) {
				const f = byName(words(String(i.flags.from), global)[0]);
				if (f && f.index < s.index) need(f);
			}
		};
		need(target);
		const order = stages.filter((s) => needed.has(s));
		const total = order.reduce((n, s) => n + 1 + s.ins.length, 0);
		const results = new Map();
		let step = 0;
		for (const s of order) {
			step++;
			this.status(step, total, `FROM ${s.from}${s.name ? ` AS ${s.name}` : ""}`, false);
			const st = await this.from(s, byName, results);
			for (const i of s.ins) {
				if (this.stopped) throw new Error("the build was stopped");
				step++;
				await this.instruction(i, st, { global, given, platformArgs, byName, results, step, total });
			}
			results.set(s, st);
		}
		const st = results.get(target);
		const image = {
			v: 1,
			ref: `build:${this.name}`,
			want: this.want,
			digest: `sha256:${st.id}`,
			platform: st.platform,
			config: st.config,
			layers: st.layers,
			size: st.size,
			pulledAt: Date.now(),
			built: true,
		};
		this.log(`Built: ${st.layers.length} layers.`);
		return { image: await this.images.putBuiltImage(this.key, image), cached: false, log: this.lines };
	}

	status(step, total, text, cached, output = null) {
		this.onStatus({ step, total, text, cached, output });
	}

	/** A stage's starting point: an earlier stage, nothing, or a pulled image. */
	async from(s, byName, results) {
		const base = byName(s.from);
		if (base && base.index < s.index) {
			const r = results.get(base);
			const st = new StageState({ layers: r.layers, config: r.config, platform: r.platform, id: r.id, size: r.size });
			this.log(`FROM ${s.from} (stage)`);
			return st;
		}
		if (/^scratch$/i.test(s.from)) {
			const arch = normalizeArch(String(s.platform ?? this.want).split("/").filter((x) => x !== "linux")[0]) ?? "arm64";
			return new StageState({ platform: { os: "linux", architecture: arch }, id: sha(`webrange-build ${BUILDER_VERSION}\nscratch\n${arch}`) });
		}
		const want = s.platform ? s.platform.replace(/^linux\//, "") : this.want;
		this.log(`FROM ${s.from}`);
		const img = await this.images.pull(s.from, want, (pr) => {
			if (pr.totalBytes) this.onStatus({ text: `FROM ${s.from}: ${Math.round((pr.bytes / pr.totalBytes) * 100)}%` });
		});
		const st = new StageState({
			layers: img.layers, config: img.config, platform: img.platform, size: img.size ?? 0,
			id: sha(`webrange-build ${BUILDER_VERSION}\nfrom\n${img.digest}\n${img.layers.join(",")}`),
		});
		if (img.config?.OnBuild?.length) this.log(`FROM ${s.from}: its ONBUILD triggers are not run.`);
		st.config.OnBuild = null;
		return st;
	}

	/** One instruction: a config change, or a step that makes a layer (cached by its id). */
	async instruction(i, st, ctx) {
		const { step, total } = ctx;
		const label = labelOf(i);
		const vars = { ...st.args, ...st.env };
		const sub = (s) => (substitutes(i.op) ? words(s, vars, { escape: i.escape }) : [s]);
		const one = (s) => words(s, vars, { escape: i.escape, split: false })[0] ?? "";
		const config = (desc) => {
			st.id = sha(`${st.id}\n${JSON.stringify(desc)}`);
			this.status(step, total, label, true);
		};
		const shellForm = (cmd) => [...(st.config.Shell ?? ["/bin/sh", "-c"]), cmd];
		switch (i.op) {
			case "ARG": {
				for (const [k, v] of pairs(i, vars)) {
					st.args[k] = ctx.given[k] ?? v ?? ctx.global[k] ?? ctx.platformArgs[k] ?? "";
				}
				return config({ op: "ARG", args: st.args });
			}
			case "ENV":
				for (const [k, v] of pairs(i, vars)) st.setEnv(k, v ?? "");
				return config({ op: "ENV", env: st.config.Env });
			case "LABEL":
				st.config.Labels = { ...(st.config.Labels ?? {}) };
				for (const [k, v] of pairs(i, vars)) st.config.Labels[k] = v ?? "";
				return config({ op: "LABEL", labels: st.config.Labels });
			case "MAINTAINER":
				return config({ op: "MAINTAINER" });
			case "USER":
				st.config.User = one(i.args).trim();
				return config({ op: "USER", user: st.config.User });
			case "EXPOSE":
				st.config.ExposedPorts = { ...(st.config.ExposedPorts ?? {}) };
				for (const p of sub(i.args)) st.config.ExposedPorts[/\//.test(p) ? p : `${p}/tcp`] = {};
				return config({ op: "EXPOSE", ports: st.config.ExposedPorts });
			case "VOLUME":
				st.config.Volumes = { ...(st.config.Volumes ?? {}) };
				for (const v of i.json ?? sub(i.args)) st.config.Volumes[v] = {};
				return config({ op: "VOLUME", v: st.config.Volumes });
			case "STOPSIGNAL":
				st.config.StopSignal = one(i.args).trim();
				return config({ op: "STOPSIGNAL", s: st.config.StopSignal });
			case "SHELL":
				if (!i.json?.length) throw new Error(`line ${i.line}: SHELL needs the JSON form, e.g. SHELL ["/bin/bash", "-c"]`);
				st.config.Shell = i.json;
				return config({ op: "SHELL", shell: i.json });
			case "CMD":
				st.config.Cmd = i.json ?? shellForm(i.args);
				st.cmdSet = true;
				return config({ op: "CMD", cmd: st.config.Cmd });
			case "ENTRYPOINT":
				st.config.Entrypoint = i.json ?? shellForm(i.args);
				// Like Docker: a new ENTRYPOINT drops the CMD it inherited.
				if (!st.cmdSet) st.config.Cmd = null;
				return config({ op: "ENTRYPOINT", ep: st.config.Entrypoint });
			case "HEALTHCHECK":
				return config({ op: "HEALTHCHECK", args: i.args });
			case "ONBUILD":
				this.log(`line ${i.line}: ONBUILD is recorded but never run.`);
				st.config.OnBuild = [...(st.config.OnBuild ?? []), i.args];
				return config({ op: "ONBUILD", args: i.args });
			case "WORKDIR": {
				const d = one(i.args).trim();
				const wd = d.startsWith("/") ? d : `${(st.config.WorkingDir || "/").replace(/\/$/, "")}/${d}`;
				st.config.WorkingDir = normalize(wd);
				return this.layerStep(st, { op: "WORKDIR", dir: st.config.WorkingDir }, step, total, label,
					() => `d=$(resolve_dir ${shq(st.config.WorkingDir)})`);
			}
			case "RUN":
				return this.runStep(i, st, ctx);
			case "COPY":
			case "ADD":
				return this.copy(i, st, ctx, label, vars);
			default:
				throw new Error(`line ${i.line}: ${i.op} is not a Dockerfile instruction`);
		}
	}

	/** The environment a RUN step sees: the image's, plus the build args in scope that ENV doesn't set. */
	runEnv(st) {
		const env = st.env;
		const out = Object.entries(st.args).filter(([k]) => !(k in env)).map(([k, v]) => `${k}=${v}`);
		return [...out, ...(st.config.Env ?? [])];
	}

	async runStep(i, st, ctx) {
		const label = labelOf(i);
		let argv;
		if (i.json) argv = i.json;
		else if (i.heredocs.length) {
			// RUN <<EOF alone: the heredoc is the script. Otherwise the shell gets the line and its heredocs.
			const bare = i.args.replace(/<<-?(["']?)[A-Za-z_][\w.-]*\1/g, "").trim() === "";
			const shell = st.config.Shell ?? ["/bin/sh", "-c"];
			argv = bare && i.heredocs.length === 1 ? [...shell, i.heredocs[0].body]
				: [...shell, `${i.args}\n${i.heredocs.map((h) => `${h.body}${h.name}`).join("\n")}\n`];
		} else argv = [...(st.config.Shell ?? ["/bin/sh", "-c"]), i.args];
		if (i.flags.mount) this.log(`line ${i.line}: RUN --mount is ignored (no cache or secret mounts here).`);
		const env = this.runEnv(st);
		const user = st.config.User || "";
		const wd = st.config.WorkingDir || "/";
		const desc = { op: "RUN", argv, env, user, wd, network: i.flags.network ?? null };
		return this.layerStep(st, desc, ctx.step, ctx.total, label, () => {
			const args = [ENTER, "-r", R];
			if (user) args.push("-u", user);
			args.push("-w", wd);
			for (const e of env) args.push("-e", e);
			args.push("--", ...argv);
			return `${args.map(shq).join(" ")} </dev/null >/webrange/io/step.log 2>&1 || { echo "exit $?" > /webrange/io/step.exit; exit 0; }`;
		}, { run: true, network: i.flags.network !== "none" });
	}

	/** COPY and ADD: from the build context, another stage or image (--from), or a URL (ADD). */
	async copy(i, st, ctx, label, vars) {
		const w = i.json ? i.json.map((x) => words(x, vars, { escape: i.escape, split: false })[0]) : words(i.args, vars, { escape: i.escape });
		const heredocFiles = i.heredocs.length ? i.heredocs : null;
		if (w.length < 2 && !heredocFiles) throw new Error(`line ${i.line}: ${i.op} needs a source and a destination`);
		let dest = w.at(-1);
		const srcs = w.slice(0, -1);
		const wd = st.config.WorkingDir || "/";
		if (!dest.startsWith("/")) dest = `${wd.replace(/\/$/, "")}/${dest}`;
		const intoDir = dest.endsWith("/") || srcs.length > 1 || srcs.some(hasGlob);
		const chown = i.flags.chown ? words(String(i.flags.chown), vars)[0] : null;
		const chmod = i.flags.chmod ? String(i.flags.chmod) : null;
		if (chmod && !/^[0-7]{3,4}$/.test(chmod)) throw new Error(`line ${i.line}: --chmod=${chmod}: only octal modes are supported`);
		const ops = [];
		const desc = { op: i.op, dest, intoDir, chown, chmod, wd, srcs: [] };
		const from = i.flags.from != null ? words(String(i.flags.from), ctx.global)[0] : null;
		let fromRoot = null;
		if (heredocFiles) {
			// COPY <<EOF /path: the heredoc's text is the file.
			for (const h of heredocFiles) {
				ops.push({ heredoc: h.name, bytes: enc.encode(h.body), name: h.name });
				desc.srcs.push({ heredoc: h.name, sha: sha(h.body) });
			}
		} else if (from) {
			const stage = ctx.byName(from);
			let img;
			if (stage && ctx.results.has(stage)) img = ctx.results.get(stage);
			else {
				this.log(`${i.op} --from=${from}: pulling`);
				const pulled = await this.images.pull(from, this.want);
				img = { layers: pulled.layers, id: pulled.digest };
			}
			desc.from = img.id;
			fromRoot = img.layers;
			for (const s of srcs) {
				const rel = relPath(s);
				ops.push({ glob: rel, from: true });
				desc.srcs.push({ path: rel });
			}
		} else {
			for (const s of srcs) {
				if (/^https?:\/\//.test(s)) {
					if (i.op !== "ADD") throw new Error(`line ${i.line}: COPY can't take a URL (${s}); ADD can`);
					const name = decodeURIComponent(new URL(s).pathname.split("/").filter(Boolean).pop() ?? "download");
					ops.push({ url: s, name });
					desc.srcs.push({ url: s });
					continue;
				}
				const rel = relPath(s);
				const matched = this.contextMatch(rel);
				if (!matched.length) throw new Error(`line ${i.line}: ${i.op} ${s}: not in the build context (${this.context.size} files)`);
				for (const m of matched) {
					const isDir = m.dir;
					const files = isDir ? [...this.context.keys()].filter((p) => m.path === "" || p.startsWith(`${m.path}/`)) : [m.path];
					const archive = i.op === "ADD" && !isDir && isArchive(this.context.get(m.path).bytes);
					ops.push({ ctx: m.path, dir: isDir, archive, name: m.path.split("/").pop() });
					desc.srcs.push({ path: m.path, dir: isDir, archive, files: files.map((p) => [p, this.context.get(p).mode, sha(this.context.get(p).bytes)]) });
				}
			}
		}
		return this.layerStep(st, desc, ctx.step, ctx.total, label, async (box) => {
			if (ops.some((o) => o.ctx != null)) await this.stageContext(box);
			let hd = null;
			if (ops.some((o) => o.heredoc)) {
				hd = `/webrange/in/${++this.mounts}`;
				await box.vm.mountFiles(hd, ops.filter((o) => o.heredoc).map((o) => ({ path: `/${o.name}`, data: o.bytes })));
				(this.mountedFrom ??= []).push(hd);
			}
			let srcRoot = null;
			if (fromRoot) {
				srcRoot = `/webrange/l/${++this.mounts}`;
				await box.vm.mountImage(srcRoot, this.images.withMemory({ layers: fromRoot }));
				(this.mountedFrom ??= []).push(srcRoot);
			}
			const lines = [
				`DEST=${shq(dest)} INTO=${intoDir ? 1 : 0} MODE=${chmod ?? ""}`,
				ownerLines(chown),
			];
			for (const o of ops) {
				if (o.url) lines.push(`fetch_url ${shq(o.url)} ${shq(o.name)}`);
				else if (o.from) {
					const pat = globShell(o.glob);
					lines.push(`found=0; for s in ${shq(srcRoot)}/${pat}; do [ -e "$s" ] || [ -L "$s" ] || continue; found=1; copy_any "$s" "\${s##*/}"; done`,
						`[ $found = 1 ] || { echo ${shq(`${i.op} --from=${from}: ${o.glob} not found`)} >&2; exit 1; }`);
				} else if (o.archive) lines.push(`extract ${shq(`${CTX}/${o.ctx}`)}`);
				else if (o.ctx != null) lines.push(`copy_any ${shq(o.ctx ? `${CTX}/${o.ctx}` : CTX)} ${shq(o.name || ".")}`);
				else lines.push(`copy_any ${shq(`${hd}/${o.name}`)} ${shq(o.name)}`);
			}
			return lines.join("\n");
		}, { after: () => this.unmountAll() });
	}

	/** Context paths matching a COPY source: the whole context, a directory, a file, or a glob. */
	contextMatch(rel) {
		if (rel === "" || rel === ".") return [{ path: "", dir: true }];
		if (this.context.has(rel)) return [{ path: rel, dir: false }];
		const out = [];
		const prefix = `${rel}/`;
		if ([...this.context.keys()].some((p) => p.startsWith(prefix))) out.push({ path: rel, dir: true });
		if (!out.length && hasGlob(rel)) {
			const depth = rel.split("/").length;
			const seen = new Set();
			for (const p of this.context.keys()) {
				const parts = p.split("/");
				if (parts.length < depth) continue;
				const head = parts.slice(0, depth).join("/");
				if (seen.has(head) || !globMatch(rel, head)) continue;
				seen.add(head);
				out.push({ path: head, dir: parts.length > depth || !this.context.has(head) });
			}
		}
		return out;
	}

	/** The build context's files in the builder (once), read-only at CTX. */
	async stageContext(box) {
		if (this.ctxStaged) return;
		await box.vm.mountFiles(CTX, [...this.context].map(([p, f]) => ({ path: `/${p}`, data: f.bytes, mode: f.mode ?? 0o644 })));
		this.ctxStaged = true;
	}

	async unmountAll() {
		for (; this.mountedFrom?.length;) await this.box.vm.unmount(this.mountedFrom.pop()).catch(() => {});
	}

	/** The builder box, booted on the first step that isn't cached. */
	async builder() {
		if (!this.box) {
			this.onStatus({ text: "Starting the builder" });
			this.box = await BuilderBox.start(this.range, () => {});
			if (this.stopped) throw new Error("the build was stopped");
			this.log(this.box.net.online ? "Builder up; RUN steps reach the internet through the site's egress." : "Builder up, with no internet: this site has no build egress (README: Dockerfile builds). RUN steps that download will fail.");
		}
		return this.box;
	}

	/** The stage's image so far as the builder's lower directories. */
	async ensureRoot(box, st) {
		if (st.lowers && st.held === st.layers.length) return;
		const n = ++this.mounts;
		if (st.layers.length) {
			await box.vm.mountImage(`/webrange/l/${n}`, this.images.withMemory({ layers: st.layers }));
			st.lowers = [`/webrange/l/${n}`];
		} else st.lowers = ["/b/empty"];
		st.held = st.layers.length;
		const arch = st.platform?.architecture;
		if (arch && normalizeArch(arch) !== "arm64") await this.emulate(box, arch);
	}

	/** Run another machine's binaries (an amd64 base image) through qemu-user from the Nix store. */
	async emulate(box, arch) {
		if (this.emulated.has(arch)) return;
		const fmt = QEMU_BINFMT[arch];
		if (!fmt) throw new Error(`the image is built for ${arch}, which the builder can't run`);
		const [qarch, magic, mask] = fmt;
		const store = this.range.store;
		this.onStatus({ text: `Installing qemu-user for ${arch} steps` });
		const qemu = await store.resolve("qemu-user");
		await store.install([qemu]);
		for (const [basename, p] of store.memory) box.vm.addStorePath({ basename, ...p });
		box.vm.refreshStore();
		const d = "/proc/sys/fs/binfmt_misc";
		const r = await box.sh([
			"sleep 1.1",
			`[ -e ${d}/${qarch} ] && echo -1 > ${d}/${qarch}`,
			`[ -e ${d}/webrange-${qarch} ] || printf '%s\\n' ':webrange-${qarch}:M::${magic}:${mask}:${qemu}/bin/qemu-${qarch}:FP' > ${d}/register`,
			`cat ${d}/webrange-${qarch} >/dev/null`,
		].join("\n"));
		if (r.exitCode) throw new Error(`setting up qemu-${qarch}: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
		this.emulated.add(arch);
		this.log(`${arch} steps run through qemu-user.`);
	}

	/**
	 * A step that changes files: from the cache if its id is there, else run
	 * `body` (shell, with the helpers below) in the builder over the stage's
	 * image, and keep what it changed as a layer.
	 */
	async layerStep(st, desc, step, total, label, body, { run = false, network = true, after = null } = {}) {
		const id = sha(`${st.id}\n${JSON.stringify(desc)}`);
		const hit = await this.images.getStep(id);
		if (hit) {
			if (hit.layer) st.layers.push(hit.layer);
			st.size += hit.size ?? 0;
			st.id = id;
			this.log(`CACHED ${label}`);
			this.status(step, total, label, true);
			return;
		}
		this.status(step, total, label, false);
		this.log(label);
		const box = await this.builder();
		await this.ensureRoot(box, st);
		this.status(step, total, label, false);
		const k = ++this.steps;
		const U = `/b/s${k}`;
		const mount = await box.sh(mountScript(st.lowers, U, network, this.emulated.size > 0));
		if (mount.exitCode) throw new Error(`${label}: preparing the step failed: ${mount.stderr.trim()}`);
		let failed = null;
		try {
			const script = typeof body === "function" ? await body(box) : body;
			let polling = run;
			const poll = run ? (async () => {
				while (polling) {
					await new Promise((r) => setTimeout(r, 1000));
					if (!polling) break;
					const out = await box.vm.ioRead("/step.log").catch(() => null);
					if (out?.length) this.status(step, total, label, false, tail(new TextDecoder().decode(out.subarray(Math.max(0, out.length - 4096))), 3));
				}
			})() : null;
			const r = await box.sh(`set -e\nR=${R}\n${HELPERS}\n${script}`);
			polling = false;
			await poll;
			let output = "";
			if (run) {
				output = new TextDecoder().decode(await box.vm.ioRead("/step.log").catch(() => new Uint8Array(0)));
				for (const l of output.replace(/\n$/, "").split("\n")) if (l) this.lines.push(`  ${l}`);
				const ex = await box.vm.ioRead("/step.exit").catch(() => null);
				if (ex) failed = `${label}\nfailed with ${new TextDecoder().decode(ex).trim()}${output ? `:\n${tail(output, 12)}` : ""}`;
			}
			if (r.exitCode && !failed) failed = `${label}\nfailed: ${tail(r.stderr || r.stdout, 12) || `exit ${r.exitCode}`}`;
		} finally {
			const u = await box.sh(unmountScript(U));
			if (u.exitCode && !failed) failed = `${label}: cleaning up the step failed: ${u.stderr.trim()}`;
			await after?.();
		}
		if (failed) {
			this.log(failed);
			throw new Error(failed);
		}
		// What the step changed, as a layer.
		const t = await box.sh(`${OVLTAR} ${U}/u > /webrange/io/layer.tar`);
		if (t.exitCode) throw new Error(`${label}: reading what it changed failed: ${t.stderr.trim()}`);
		const tar = await box.vm.ioRead("/layer.tar");
		let layer = null;
		if (tar.some((b) => b !== 0)) {
			const put = await this.images.putLayer(tar);
			layer = put.hex;
			st.layers.push(layer);
			st.size += tar.length;
			st.lowers.push(`${U}/u`);
			st.held = st.layers.length;
			this.log(`  -> layer ${layer.slice(0, 12)} (${fmtBytes(tar.length)})`);
		} else await box.sh(`rm -rf ${U}`);
		st.id = id;
		await this.images.putStep(id, { layer, size: layer ? tar.length : 0, at: Date.now() });
	}
}

/** An instruction as the build log shows it: as written, on one line. */
const labelOf = (i) => {
	const t = i.raw.replace(/\s+/g, " ");
	return t.length > 120 ? `${t.slice(0, 119)}…` : t;
};
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);
const tail = (s, n) => String(s ?? "").replace(/\n+$/, "").split("\n").slice(-n).join("\n");

function normalize(p) {
	const out = [];
	for (const c of p.split("/")) {
		if (!c || c === ".") continue;
		if (c === "..") out.pop();
		else out.push(c);
	}
	return `/${out.join("/")}`;
}

/** gzip, bzip2, xz or a plain tar: what ADD unpacks. */
function isArchive(b) {
	if (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b) return true;
	if (b.length > 3 && b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68) return true;
	if (b.length > 6 && b[0] === 0xfd && b[1] === 0x37 && b[2] === 0x7a && b[3] === 0x58 && b[4] === 0x5a && b[5] === 0) return true;
	return b.length > 262 && String.fromCharCode(...b.subarray(257, 262)) === "ustar";
}

/** A COPY --from source pattern as a shell word: literal parts quoted, glob characters not. */
function globShell(p) {
	return p.split(/([*?]|\[[^\]]*\])/).map((part, i) => (i % 2 ? part : part ? shq(part) : "")).join("");
}

/** OWN (uid:gid) for --chown, looked up in the image's own passwd and group. */
function ownerLines(chown) {
	if (!chown) return "OWN=";
	return [
		`o=${shq(chown)}; u=\${o%%:*}; g=; case $o in *:*) g=\${o#*:};; esac`,
		`uid=$(awk -F: -v n="$u" '$1==n{print $3; exit}' $R/etc/passwd 2>/dev/null); pg=$(awk -F: -v n="$u" '$1==n{print $4; exit}' $R/etc/passwd 2>/dev/null)`,
		`[ -n "$uid" ] || case $u in *[!0-9]*) echo "--chown: no user $u in the image" >&2; exit 1;; *) uid=$u;; esac`,
		`if [ -n "$g" ]; then gid=$(awk -F: -v n="$g" '$1==n{print $3; exit}' $R/etc/group 2>/dev/null); [ -n "$gid" ] || case $g in *[!0-9]*) echo "--chown: no group $g in the image" >&2; exit 1;; *) gid=$g;; esac; else gid=\${pg:-$uid}; fi`,
		`OWN=$uid:$gid`,
	].join("\n");
}

/** The step's root: an overlay over the lowers with a fresh upper, with /proc, /sys, /dev and the resolver inside. */
function mountScript(lowers, U, network, nix = false) {
	const lowerdir = [...lowers].reverse().join(":");
	return [
		"set -e",
		`R=${R} U=${U}`,
		"mkdir -p $U/u $U/w $R",
		`mount -t overlay webrange-step -o lowerdir=${lowerdir},upperdir=$U/u,workdir=$U/w $R`,
		": > /b/made",
		"for d in proc sys dev tmp; do [ -d $R/$d ] || [ -L $R/$d ] || { mkdir -p $R/$d; echo $d >> /b/made; }; done",
		"grep -qx tmp /b/made && chmod 1777 $R/tmp",
		"[ -L $R/proc ] || mount -t proc proc $R/proc",
		"[ -L $R/sys ] || mount --rbind /sys $R/sys",
		"[ -L $R/dev ] || mount --rbind /dev $R/dev",
		// Foreign (amd64) steps: qemu-user and the libraries it loads are in the Nix store, which the
		// kernel's binfmt handler looks for inside the step's root.
		...(nix ? [
			"[ -d $R/nix ] || { mkdir -p $R/nix; echo nix >> /b/made; }",
			"[ -d $R/nix/store ] || { mkdir -p $R/nix/store; echo nix/store >> /b/made; }",
			"mount --bind /nix/store $R/nix/store",
		] : []),
		"[ -d $R/etc ] || [ -L $R/etc ] || { mkdir -p $R/etc; echo etc >> /b/made; }",
		"for f in resolv.conf hosts hostname; do",
		"  [ -L $R/etc/$f ] && continue",
		"  [ -e $R/etc/$f ] || { : > $R/etc/$f; echo etc/$f >> /b/made; }",
		`  ${network ? "" : "[ $f = resolv.conf ] && continue; "}mount --bind /b/$f $R/etc/$f`,
		"done",
		"rm -f /webrange/io/step.log /webrange/io/step.exit /webrange/io/layer.tar",
	].join("\n");
}

function unmountScript(U) {
	return [
		`R=${R} U=${U}`,
		// Anything the step left running (a daemon) goes first.
		"for p in /proc/[0-9]*; do r=$(readlink $p/root 2>/dev/null) || continue; case $r in $R|$R/*) kill -9 ${p#/proc/} 2>/dev/null;; esac; done",
		"for f in resolv.conf hosts hostname; do umount $R/etc/$f 2>/dev/null; done",
		"umount -l $R/dev 2>/dev/null; umount -l $R/sys 2>/dev/null; umount $R/proc 2>/dev/null; umount -l $R/nix/store 2>/dev/null",
		"umount $R 2>/dev/null || umount -l $R",
		// Mount points and files made only to run the step don't belong in its layer.
		"sort -r /b/made | while read p; do case $p in etc/*) [ -s $U/u/$p ] || rm -f $U/u/$p;; *) rmdir $U/u/$p 2>/dev/null;; esac; done; :",
		"rm -rf $U/w",
	].join("\n");
}

/**
 * Shell helpers for a step's body: resolve_dir (a directory inside $R,
 * symlinks followed inside the root, made if missing), copy_any (COPY's
 * rules for one source), extract (ADD's archives) and fetch_url (ADD's
 * URLs). They read DEST, INTO (1: DEST is a directory), OWN and MODE.
 */
const HELPERS = `
resolve_dir() {
	rest=\${1#/} cur= n=0
	while [ -n "$rest" ]; do
		c=\${rest%%/*}; case $rest in */*) rest=\${rest#*/};; *) rest=;; esac
		case $c in ''|.) continue;; ..) cur=\${cur%/*}; continue;; esac
		if [ -L "$R$cur/$c" ]; then
			n=$((n+1)); [ $n -lt 40 ] || { echo "too many symlinks in $1" >&2; return 1; }
			t=$(readlink "$R$cur/$c"); case $t in /*) cur=;; esac; rest=$t/$rest
		else
			cur=$cur/$c
			[ -d "$R$cur" ] || mkdir -p "$R$cur"
		fi
	done
	echo "$R$cur"
}
fix() {
	[ -n "$OWN" ] && chown -Rh "$OWN" "$1"
	[ -n "$MODE" ] && chmod -R "$MODE" "$1"
	:
}
target() {
	if [ "$INTO" = 1 ]; then d=$(resolve_dir "$DEST"); echo "$d/$1"; return; fi
	case $DEST in */*) p=\${DEST%/*};; *) p=/;; esac
	d=$(resolve_dir "\${p:-/}"); t=$d/\${DEST##*/}
	if [ -d "$t" ] && [ ! -L "$t" ]; then t=$t/$1; fi
	echo "$t"
}
copy_any() {
	if [ -d "$1" ] && [ ! -L "$1" ]; then
		d=$(resolve_dir "$DEST")
		for e in "$1"/* "$1"/.[!.]* "$1"/..?*; do
			[ -e "$e" ] || [ -L "$e" ] || continue
			t=$d/\${e##*/}
			if [ -d "$e" ] && [ ! -L "$e" ] && [ -d "$t" ] && [ ! -L "$t" ]; then cp -a "$e"/. "$t"/; else rm -rf "$t"; cp -a "$e" "$t"; fi
			fix "$t"
		done
	else
		t=$(target "$2")
		rm -f "$t"
		cp -a "$1" "$t"
		[ -n "$OWN" ] || chown -h 0:0 "$t"
		fix "$t"
	fi
}
extract() {
	d=$(resolve_dir "$DEST")
	tar -xf "$1" -C "$d"
}
fetch_url() {
	t=$(target "$2")
	wget -q -O "$t" "$1" || { echo "ADD: downloading $1 failed" >&2; exit 1; }
	chmod 600 "$t"
	fix "$t"
}
`;
