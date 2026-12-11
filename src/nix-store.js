// The range's shared Nix store, page side: resolve package names, walk
// their closures on cache.nixos.org, check signatures and NAR hashes, and
// unpack each store path once into the origin private file system (OPFS),
// where every box's worker reads it (store-fs.js) and every later visit
// finds it. Resolving, the closure walk, signature and hash checks and NAR
// parsing are Trynix's own modules (vendor/trynix, MIT).
//
// OPFS may be unavailable (private windows, blocked site data) or fill up.
// Then paths are kept in memory for this page load and handed to the
// boxes' workers directly; nothing persists, everything still works.

import { digestOf, walkClosure } from "../vendor/trynix/closure.js";
import { readSubstituters, verify } from "../vendor/trynix/substituters.js";
import { parseNar } from "../vendor/trynix/nar.js";
import { verifyHash } from "../vendor/trynix/hash.js";
import { bootable, indexFile, mergeVersions, shardOf } from "../vendor/trynix/multiverse.js";
import { MULTIVERSE_URL } from "../vendor/trynix/config.js";
import { XzReadableStream, ZstdDecompress } from "../vendor/deps/dist/deps.mjs";
import { MANIFEST, fileName, openStoreDir, toManifest } from "./store-layout.js";
import { usage } from "./opfs-usage.js";

const STORE_PREFIX = "/nix/store/";
const NAR_CONCURRENCY = 4;
// A NAR download that arrives short, garbled or failing its hash is fetched
// again, the later tries past the browser's HTTP cache (a cache entry left by
// an interrupted download is the usual way the same bad bytes come back).
const NAR_ATTEMPTS = 4;
// A download that sends nothing for this long is dropped and tried again.
const NAR_STALL_MS = 60_000;
const basenameOf = (storePath) => storePath.slice(STORE_PREFIX.length).split("/")[0];
const DEFAULT_SYSTEM = "aarch64-linux";

const metaShards = new Map();
/**
 * Every version of `attr` Hydra built for `system`, newest first: Trynix's
 * versionsOf, for a system other than the one its config.js names
 * (amd64 boxes want x86_64-linux).
 */
export async function versionsFor(attr, system = DEFAULT_SYSTEM) {
	const key = `meta-${system}/${shardOf(attr)}`;
	const meta = await indexFile(metaShards, key, `${MULTIVERSE_URL}/${key}.json`, { missing: { attrs: {} } });
	return mergeVersions(attr, undefined, meta.attrs?.[attr]).filter(bootable);
}

/** Trynix's versionRowsOf for `system`: every version nixpkgs shipped, those without a build for `system` storePath-less. */
export async function versionRowsFor(attr, system = DEFAULT_SYSTEM) {
	const shard = shardOf(attr);
	const [meta, all] = await Promise.all([
		indexFile(metaShards, `meta-${system}/${shard}`, `${MULTIVERSE_URL}/meta-${system}/${shard}.json`, { missing: { attrs: {} } }),
		indexFile(metaShards, `versions/${shard}`, `${MULTIVERSE_URL}/versions/${shard}.json`, { missing: { attrs: {} } }),
	]);
	return mergeVersions(attr, all.attrs?.[attr], meta.attrs?.[attr]);
}

export class NixStore {
	/** Open the store: OPFS when the browser gives it, memory otherwise. */
	static async open({ log = () => {} } = {}) {
		const store = new NixStore(log);
		usage.log = log;
		store.dir = await openStoreDir();
		if (store.dir && !(await store.probeWrite())) store.dir = null;
		store.mode = store.dir ? "opfs" : "memory";
		// Ask the browser not to evict the store under storage pressure.
		// Chrome decides silently (usually yes for sites in use); Firefox may ask.
		store.persisted = store.dir ? await navigator.storage.persist?.().catch(() => false) ?? false : false;
		return store;
	}

	constructor(log) {
		this.log = log;
		this.dir = null;
		/** The OPFS directory after writes to it failed (quota): still read, no longer written. */
		this.oldDir = null;
		this.mode = "memory";
		this.persisted = false;
		/** basename -> { manifest, files } for paths kept in memory. */
		this.memory = new Map();
		/** basename -> Promise of the path being present. */
		this.installing = new Map();
		/** Called with { basename, manifest, files } for each path kept in memory. */
		this.onMemoryPath = () => {};
		/** How NARs are downloaded (tests swap in a flaky one). */
		this.narFetch = (url, init) => fetch(url, init);
		this.stallMs = NAR_STALL_MS;
	}

	/** Whether a small file can be written (OPFS can exist and still refuse writes). */
	async probeWrite() {
		try {
			const h = await this.dir.getFileHandle(".probe", { create: true });
			const w = await h.createWritable();
			await w.write(new Uint8Array([1]));
			await w.close();
			return true;
		} catch {
			return false;
		}
	}

	async has(basename) {
		if (this.memory.has(basename)) return true;
		const dir = this.dir ?? this.oldDir;
		if (!dir) return false;
		try {
			const d = await dir.getDirectoryHandle(basename);
			await d.getFileHandle(MANIFEST);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Resolve a package spec to a store path for `system` (a box's Nix
	 * system, arch.js): "/nix/store/<hash>-<name>" as is; "attr" from the
	 * site's pins (vendor/pins.json, the flake's nixpkgs), else the newest
	 * build for `system` in the nixpkgs-multiverse index; "attr@version"
	 * through the multiverse.
	 */
	async resolve(spec, system = DEFAULT_SYSTEM) {
		if (spec.startsWith(STORE_PREFIX)) return STORE_PREFIX + basenameOf(spec);
		const [attr, version] = spec.split("@");
		// Names pinned by the site's own nixpkgs (flake.nix) need no index lookup.
		if (!version) {
			const pinned = (await this.pinnedPackages(system))[attr];
			if (pinned) return pinned;
		}
		const versions = await versionsFor(attr, system);
		const hit = version ? versions.find((v) => v.version === version) : versions[0];
		if (!hit) throw new Error(`${spec}: no ${system} build in the nixpkgs multiverse`);
		return hit.storePath;
	}

	/**
	 * Make the closures of `storePaths` present. onProgress({ phase, done, total, name }).
	 * Resolves to the list of every store path in the closures.
	 */
	async install(storePaths, onProgress = () => {}) {
		const closure = new Map();
		for (const p of storePaths) {
			const more = await walkClosure(digestOf(basenameOf(p)), (n, info) => onProgress({ phase: "walk", done: closure.size + n, name: info.storePath }), closure);
			for (const [d, info] of more) closure.set(d, info);
		}
		const infos = [...closure.values()];
		// In use from now: never evicted from under this tab's boxes (opfs-usage.js).
		if (this.dir) usage.touch(infos.map((i) => `nix/${basenameOf(i.storePath)}`));
		const missing = [];
		for (const info of infos) if (!(await this.has(basenameOf(info.storePath)))) missing.push(info);
		let done = 0, bytes = 0;
		const total = missing.length;
		const totalBytes = missing.reduce((n, i) => n + (i.fileSize || 0), 0);
		onProgress({ phase: "fetch", done, total, bytes, totalBytes });
		const queue = [...missing];
		// Bytes of NARs still downloading, so one big NAR shows progress as it
		// arrives rather than jumping at the end (at most 4 updates a second).
		let partial = 0, lastTick = 0;
		const onBytes = (n, name) => {
			partial += n;
			const now = performance.now();
			if (now - lastTick < 250) return;
			lastTick = now;
			onProgress({ phase: "fetch", done, total, bytes: bytes + partial, totalBytes, name });
		};
		await Promise.all(Array.from({ length: Math.min(NAR_CONCURRENCY, queue.length) }, async () => {
			for (let info; (info = queue.shift());) {
				let mine = 0;
				await this.installOne(info, (n) => {
					mine += n;
					onBytes(n, info.storePath);
				}).finally(() => (partial -= mine));
				bytes += info.fileSize || 0;
				onProgress({ phase: "fetch", done: ++done, total, bytes: bytes + partial, totalBytes, name: info.storePath });
			}
		}));
		return infos.map((i) => i.storePath);
	}

	installOne(info, onBytes = () => {}) {
		const base = basenameOf(info.storePath);
		let p = this.installing.get(base);
		if (!p) {
			p = this.fetchAndStore(info, base, onBytes).finally(() => this.installing.delete(base));
			this.installing.set(base, p);
		}
		return p;
	}

	async fetchAndStore(info, base, onBytes = () => {}) {
		const signed = await verify(info, readSubstituters());
		if (signed === false) throw new Error(`${info.storePath}: no trusted signature`);
		if (signed === null) this.log(`[nix] ${base}: this browser cannot check Ed25519 signatures; relying on the NAR hash`);
		const nar = await this.fetchNar(info, base, onBytes);
		const { manifest, files } = toManifest(parseNar(nar));
		if (this.dir) {
			try {
				await this.writeOpfs(base, manifest, files);
				usage.touch([`nix/${base}`], files.reduce((n, f) => n + f.byteLength, 0));
				return;
			} catch (e) {
				// Out of quota, storage revoked mid-session, or files stored wrong: keep going in memory.
				this.log(`[nix] OPFS write failed (${e?.message ?? e?.name ?? e}); keeping the store in memory from here on`);
				// What OPFS already holds stays readable (readPath, has): boxes on your computer read paths from here.
				if (this.dir) this.oldDir = this.dir; // (other paths failing at the same time find it gone)
				this.dir = null;
				this.mode = "memory";
			}
		}
		this.memory.set(base, { manifest, files });
		this.onMemoryPath({ basename: base, manifest, files });
	}

	/**
	 * The NAR of `info`, decompressed as it downloads and checked against
	 * the narinfo's FileSize, NarSize and NarHash. onBytes(n) hears the
	 * compressed bytes as they arrive (negative when a failed try's bytes
	 * are taken back). A bad or stalled download is retried, the later
	 * tries with cache: "reload" so the browser refetches rather than
	 * handing back the same cached bytes; a 404/403/410 is not.
	 */
	async fetchNar(info, base, onBytes = () => {}) {
		const url = `${info.substituter}/${info.url}`;
		let last;
		for (let attempt = 1; attempt <= NAR_ATTEMPTS; attempt++) {
			let got = 0;
			const counted = (n) => {
				got += n;
				onBytes(n);
			};
			try {
				const nar = await this.fetchNarOnce(url, info, attempt > 1, counted);
				if ((await verifyHash(nar, info.narHash)) === false) throw new Error("NAR hash mismatch");
				if (attempt > 1) this.log(`[nix] ${base}: fetched on try ${attempt}`);
				return nar;
			} catch (e) {
				onBytes(-got);
				last = e;
				if (e?.final || attempt === NAR_ATTEMPTS) break;
				this.log(`[nix] ${base}: ${e?.message ?? e}; fetching it again (try ${attempt + 1} of ${NAR_ATTEMPTS})`);
				await new Promise((r) => setTimeout(r, 400 * 2 ** (attempt - 1)));
			}
		}
		throw new Error(`${info.storePath}: ${last?.message ?? last}`);
	}

	/** One try of fetchNar: stream the body through the decompressor into one buffer. */
	async fetchNarOnce(url, info, reload, onBytes) {
		const abort = new AbortController();
		const res = await this.narFetch(url, { signal: abort.signal, ...(reload ? { cache: "reload" } : {}) });
		if (!res.ok) throw Object.assign(new Error(`NAR HTTP ${res.status}`), { final: [403, 404, 410].includes(res.status) });
		const out = new NarSink(info.narSize);
		const dec = decompressor(info.compression, (chunk) => out.push(chunk));
		const reader = res.body.getReader();
		let got = 0;
		const head = new Uint8Array(16);
		const fail = (msg) => new Error(`${msg} (${got} bytes starting ${describe(head.subarray(0, Math.min(got, 16)))})`);
		try {
			for (;;) {
				let timer;
				const stalled = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`NAR download stalled for ${this.stallMs / 1000} s`)), this.stallMs)));
				const { done, value } = await Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
				if (done) break;
				if (got < 16) head.set(value.subarray(0, 16 - got), got);
				got += value.length;
				onBytes(value.length);
				if (info.fileSize && got > info.fileSize) throw fail(`NAR download is longer than ${info.fileSize} bytes`);
				if (got >= 4 && info.compression === "zstd" && !ZSTD_MAGIC.every((b, i) => head[i] === b)) throw fail("NAR download is not zstd data");
				try {
					await dec.push(value);
				} catch (e) {
					throw fail(`NAR ${info.compression}: ${e?.message ?? e}`);
				}
			}
			if (info.fileSize && got !== info.fileSize) throw fail(`NAR download was ${got} bytes, expected ${info.fileSize}`);
			try {
				await dec.end();
			} catch (e) {
				throw fail(`NAR ${info.compression}: ${e?.message ?? e}`);
			}
		} catch (e) {
			abort.abort();
			reader.cancel().catch(() => {});
			throw e;
		}
		const nar = out.bytes();
		if (info.narSize && nar.length !== info.narSize) throw new Error(`NAR unpacked to ${nar.length} bytes, expected ${info.narSize}`);
		return nar;
	}

	async writeOpfs(base, manifest, files) {
		const root = this.dir;
		const d = await root.getDirectoryHandle(base, { create: true });
		for (const [i, bytes] of files.entries()) {
			const h = await d.getFileHandle(fileName(i), { create: true });
			const w = await h.createWritable();
			// bytes is a view into the whole NAR. Safari's write() of a view
			// stores the start of its buffer instead (iPhone boxes got the NAR's
			// header as every program: "syntax error", "invalid ELF header");
			// a Blob of the view holds exactly its bytes in every browser.
			await w.write(new Blob([bytes]));
			await w.close();
			// A browser that stores something else (the Safari bug above wrote
			// the whole NAR into every file: gigabytes the storage limit never
			// saw) gets this path dropped and the store kept in memory instead.
			const stored = (await h.getFile()).size;
			if (stored !== bytes.byteLength) {
				await root.removeEntry(base, { recursive: true }).catch(() => {});
				throw new Error(`OPFS stored ${stored} bytes for a ${bytes.byteLength}-byte file`);
			}
		}
		const w = await (await d.getFileHandle(MANIFEST, { create: true })).createWritable();
		await w.write(JSON.stringify(manifest));
		await w.close();
	}

	/**
	 * A store path as this store keeps it (store-layout.js): { manifest,
	 * file(n) -> Promise<Uint8Array> }, for sending it elsewhere (boxes on
	 * your computer, local.js).
	 */
	async readPath(base) {
		const m = this.memory.get(base);
		if (m) return { manifest: m.manifest, file: async (n) => new Uint8Array(m.files[n]) };
		const dir = this.dir ?? this.oldDir;
		if (!dir) throw new Error(`${base} is not in the Nix store`);
		const d = await dir.getDirectoryHandle(base).catch(() => {
			throw new Error(`${base} is not in the Nix store`);
		});
		const manifest = JSON.parse(await (await (await d.getFileHandle(MANIFEST)).getFile()).text());
		return { manifest, file: async (n) => new Uint8Array(await (await (await d.getFileHandle(fileName(n))).getFile()).arrayBuffer()) };
	}

	/** What the store holds, for the UI: { mode, persisted, paths, usage, quota }. */
	async info() {
		let paths = this.memory.size;
		if (this.dir) for await (const [, h] of this.dir.entries()) if (h.kind === "directory") paths++;
		const est = (await navigator.storage.estimate?.().catch(() => null)) ?? {};
		return { mode: this.mode, persisted: this.persisted, paths, usage: est.usage ?? null, quota: est.quota ?? null };
	}

	/** Ask again for persistent storage (Firefox asks the user, so call it from a click). */
	async requestPersist() {
		this.persisted = (await navigator.storage.persist?.().catch(() => false)) ?? false;
		return this.persisted;
	}

	/** Delete every store path kept in OPFS (boxes keep what they have mounted until reload). */
	async clear() {
		if (!this.dir) return;
		for await (const [name] of this.dir.entries()) await this.dir.removeEntry(name, { recursive: true }).catch(() => {});
		await usage.settle();
	}

	/** Package names the site pins (vendor/pins.json), for suggestions. */
	async pinnedNames() {
		return Object.keys(await this.pinnedPackages());
	}

	/** attr -> store path for `system`, for the names this site pins (vendor/pins.json). */
	async pinnedPackages(system = DEFAULT_SYSTEM) {
		this.pins ??= fetch(new URL("../vendor/pins.json", import.meta.url)).then((r) => (r.ok ? r.json() : { packages: {} })).catch(() => ({ packages: {} }));
		const pins = await this.pins;
		if (system === (pins.system ?? DEFAULT_SYSTEM)) return pins.packages ?? {};
		return pins.bySystem?.[system] ?? {};
	}
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

/**
 * A streaming decompressor: push(chunk) and end(), handing out what it
 * decodes to `onData`. zstd goes through fzstd's streaming decoder: its
 * one-shot decompress() garbles inputs past 256 MiB ("invalid zstd data"
 * on jdk's 407 MB NAR), the streaming one reads them right.
 */
function decompressor(compression, onData) {
	switch (compression) {
		case "none":
			return { push: onData, end() {} };
		case "zstd": {
			const dec = new ZstdDecompress((chunk) => chunk.length && onData(chunk));
			return { push: (c) => dec.push(c), end: () => dec.push(new Uint8Array(0), true) };
		}
		case "xz": {
			// xz NARs are rare now (cache.nixos.org serves zstd): decode once whole.
			const parts = [];
			return {
				push: (c) => parts.push(c),
				async end() {
					const reader = new XzReadableStream(new Blob(parts).stream()).getReader();
					for (let r; !(r = await reader.read()).done;) onData(r.value);
				},
			};
		}
		default:
			throw Object.assign(new Error(`NAR compression ${compression} is not supported yet`), { final: true });
	}
}

/** Collects a NAR: into one buffer of the narinfo's NarSize, or in parts when that is unknown. */
class NarSink {
	constructor(size) {
		this.buf = size ? new Uint8Array(size) : null;
		this.parts = [];
		this.length = 0;
	}

	push(chunk) {
		if (this.buf) {
			if (this.length + chunk.length > this.buf.length) throw new Error(`NAR unpacks to more than ${this.buf.length} bytes`);
			this.buf.set(chunk, this.length);
		} else {
			this.parts.push(chunk.slice());
		}
		this.length += chunk.length;
	}

	bytes() {
		if (this.buf) return this.length === this.buf.length ? this.buf : this.buf.subarray(0, this.length);
		const out = new Uint8Array(this.length);
		let at = 0;
		for (const p of this.parts) {
			out.set(p, at);
			at += p.length;
		}
		return out;
	}
}

function describe(bytes) {
	const text = new TextDecoder().decode(bytes);
	return /^[\x20-\x7e\s]+$/.test(text) ? JSON.stringify(text) : [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
}
