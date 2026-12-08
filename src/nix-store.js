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
import { XzReadableStream, zstdDecompress } from "../vendor/deps/dist/deps.mjs";
import { MANIFEST, fileName, openStoreDir, toManifest } from "./store-layout.js";

const STORE_PREFIX = "/nix/store/";
const NAR_CONCURRENCY = 4;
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
		this.mode = "memory";
		this.persisted = false;
		/** basename -> { manifest, files } for paths kept in memory. */
		this.memory = new Map();
		/** basename -> Promise of the path being present. */
		this.installing = new Map();
		/** Called with { basename, manifest, files } for each path kept in memory. */
		this.onMemoryPath = () => {};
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
		if (!this.dir) return false;
		try {
			const d = await this.dir.getDirectoryHandle(basename);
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
		const missing = [];
		for (const info of infos) if (!(await this.has(basenameOf(info.storePath)))) missing.push(info);
		let done = 0, bytes = 0;
		const total = missing.length;
		const totalBytes = missing.reduce((n, i) => n + (i.fileSize || 0), 0);
		onProgress({ phase: "fetch", done, total, bytes, totalBytes });
		const queue = [...missing];
		await Promise.all(Array.from({ length: Math.min(NAR_CONCURRENCY, queue.length) }, async () => {
			for (let info; (info = queue.shift());) {
				await this.installOne(info);
				bytes += info.fileSize || 0;
				onProgress({ phase: "fetch", done: ++done, total, bytes, totalBytes, name: info.storePath });
			}
		}));
		return infos.map((i) => i.storePath);
	}

	installOne(info) {
		const base = basenameOf(info.storePath);
		let p = this.installing.get(base);
		if (!p) {
			p = this.fetchAndStore(info, base).finally(() => this.installing.delete(base));
			this.installing.set(base, p);
		}
		return p;
	}

	async fetchAndStore(info, base) {
		const signed = await verify(info, readSubstituters());
		if (signed === false) throw new Error(`${info.storePath}: no trusted signature`);
		if (signed === null) this.log(`[nix] ${base}: this browser cannot check Ed25519 signatures; relying on the NAR hash`);
		const res = await fetch(`${info.substituter}/${info.url}`);
		if (!res.ok) throw new Error(`${info.storePath}: NAR HTTP ${res.status}`);
		const nar = await decompress(res, info.compression);
		if ((await verifyHash(nar, info.narHash)) === false) throw new Error(`${info.storePath}: NAR hash mismatch`);
		const { manifest, files } = toManifest(parseNar(nar));
		if (this.dir) {
			try {
				await this.writeOpfs(base, manifest, files);
				return;
			} catch (e) {
				// Out of quota, or storage revoked mid-session: keep going in memory.
				this.log(`[nix] OPFS write failed (${e?.name ?? e}); keeping the store in memory from here on`);
				this.dir = null;
				this.mode = "memory";
			}
		}
		this.memory.set(base, { manifest, files });
		this.onMemoryPath({ basename: base, manifest, files });
	}

	async writeOpfs(base, manifest, files) {
		const d = await this.dir.getDirectoryHandle(base, { create: true });
		for (const [i, bytes] of files.entries()) {
			const w = await (await d.getFileHandle(fileName(i), { create: true })).createWritable();
			await w.write(bytes);
			await w.close();
		}
		const w = await (await d.getFileHandle(MANIFEST, { create: true })).createWritable();
		await w.write(JSON.stringify(manifest));
		await w.close();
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

async function decompress(res, compression) {
	switch (compression) {
		case "none":
			return new Uint8Array(await res.arrayBuffer());
		case "zstd":
			return zstdDecompress(new Uint8Array(await res.arrayBuffer()));
		case "xz":
			return new Uint8Array(await new Response(new XzReadableStream(res.body)).arrayBuffer());
		default:
			throw new Error(`NAR compression ${compression} is not supported yet`);
	}
}
