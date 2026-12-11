// Container images as boxes, page side: pull an OCI / Docker image from a
// registry, check every blob against its digest, and keep each layer once
// in the origin private file system (OPFS), where the box's worker serves
// the merged image into the guest (oci-fs.js).
//
// Registries (Docker Hub, ghcr.io, quay.io, ECR Public, ...) send no CORS
// headers, so a page can't read them directly. Requests go through a
// pass-through proxy that adds them: the site's own (`scripts/serve.mjs`
// serves one at /_registry/, `proxy/registry-proxy.js` is the same as a
// Cloudflare Worker), named by <meta name="webrange-registry-proxy"> in
// index.html. The proxy only relays; digests are checked here.
//
// OPFS layout, under OCI_DIR:
//
//   layers/<sha256 hex>/layer.tar      the layer, decompressed, byte for byte
//   layers/<sha256 hex>/manifest.json  written last: its members (see below)
//   images/<key>.json                  a pulled ref: platform, config, layer digests
//                                      (or a built image: a box's `build:`, src/build/)
//   builds/<step id>.json              a build step's result: { layer: hex | null } (build cache)
//
// Built layers are keyed by the SHA-256 of their (uncompressed) tar, pulled
// ones by their registry digest: both are content addresses.
//
// A layer manifest is { v: 1, entries: [...] } with one record per tar
// member, in order, paths relative to / ("" is the root):
//   { p, t: "d" | "f" | "l" | "h" | "w" | "o", m: mode, u: uid, g: gid,
//     s: size, o: offset of the data in layer.tar, l: link target }
// "h" is a hard link to path l, "w" a whiteout of p, "o" marks p opaque.
// When OPFS is missing or full, layers stay in memory for the page load.

import { Sha256 } from "./sha256.js";
import { TarIndexer } from "./tar.js";
import { ZstdDecompress } from "../vendor/deps/dist/deps.mjs";
import { OCI_DIR, LAYER_MANIFEST, LAYER_TAR } from "./oci-fs.js";
import { usage } from "./opfs-usage.js";

const MANIFEST_TYPES = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** Docker's platform names for the machines a box can be. */
export const ARCH_ALIASES = { aarch64: "arm64", arm64: "arm64", x86_64: "amd64", amd64: "amd64", x86: "amd64", arm: "arm64" };

/**
 * Split an image reference the way docker does:
 * "nginx" -> docker.io library/nginx:latest, "ghcr.io/o/r@sha256:..", "localhost:5000/x:1".
 */
export function parseRef(ref) {
	const s = String(ref ?? "").trim();
	if (!s || /\s/.test(s)) throw new Error(`"${s}" is not an image reference`);
	let rest = s, registry = "docker.io";
	const slash = rest.indexOf("/");
	if (slash > 0) {
		const first = rest.slice(0, slash);
		if (first.includes(".") || first.includes(":") || first === "localhost") {
			registry = first;
			rest = rest.slice(slash + 1);
		}
	}
	let digest = null, tag = null;
	const at = rest.indexOf("@");
	if (at >= 0) {
		digest = rest.slice(at + 1);
		rest = rest.slice(0, at);
		if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${s}: only sha256 digests are supported`);
	}
	const colon = rest.lastIndexOf(":");
	if (colon > 0) {
		tag = rest.slice(colon + 1);
		rest = rest.slice(0, colon);
	}
	if (!/^[a-z0-9]+([._-]+[a-z0-9]+)*(\/[a-z0-9]+([._-]+[a-z0-9]+)*)*$/.test(rest)) throw new Error(`${s}: bad repository name "${rest}"`);
	if (tag !== null && !/^[\w][\w.-]{0,127}$/.test(tag)) throw new Error(`${s}: bad tag "${tag}"`);
	if (registry === "docker.io" && !rest.includes("/")) rest = `library/${rest}`;
	if (!tag && !digest) tag = "latest";
	const host = registry === "docker.io" ? "registry-1.docker.io" : registry;
	return { registry, host, repo: rest, tag, digest, reference: digest ?? tag };
}

/** The site's registry proxy: an absolute URL ending in "/", or "" for direct requests. */
export function registryProxy() {
	const meta = globalThis.document?.querySelector('meta[name="webrange-registry-proxy"]')?.content?.trim();
	if (!meta) return "";
	return new URL(meta.endsWith("/") ? meta : `${meta}/`, location.href).href;
}

const hexOf = (digest) => digest.replace(/^sha256:/, "");
const hexOfBytes = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
/** Layers downloaded at once. */
const LAYER_CONCURRENCY = 4;
/** Bytes per OPFS write (each write() has a fixed cost; decompression yields ~64 KB chunks). */
const WRITE_BATCH = 4 << 20;
/** Layers up to this size are hashed at the end with SubtleCrypto; bigger ones as they stream. */
const HASH_IN_MEMORY = 512 << 20;

/** Registry API v2 over the proxy, with anonymous bearer tokens. */
export class RegistryClient {
	constructor(ref, { proxy = registryProxy(), fetchFn = (...a) => fetch(...a) } = {}) {
		this.ref = ref;
		this.proxy = proxy;
		this.fetch = fetchFn;
		this.token = null;
	}

	url(abs) {
		if (!this.proxy) return abs;
		const u = new URL(abs);
		return `${this.proxy}${u.host}${u.pathname}${u.search}`;
	}

	async get(path, accept) {
		const target = `https://${this.ref.host}/v2/${this.ref.repo}/${path}`;
		const headers = accept ? { accept } : {};
		let res = await this.request(target, headers);
		if (res.status === 401) {
			await this.authenticate(res.headers.get("www-authenticate"));
			res = await this.request(target, headers);
		}
		if (!res.ok) {
			let why = "";
			try { why = (await res.json()).errors?.map((e) => e.message || e.code).join("; ") ?? ""; } catch {}
			const hint = res.status === 401 || res.status === 404 ? " (private images and typos look the same to a registry)" : "";
			throw new Error(`${this.ref.registry}/${this.ref.repo}: HTTP ${res.status}${why ? ` ${why}` : ""}${hint}`);
		}
		return res;
	}

	async request(target, headers) {
		const h = { ...headers };
		if (this.token) h.authorization = `Bearer ${this.token}`;
		try {
			return await this.fetch(this.url(target), { headers: h });
		} catch (e) {
			throw new Error(this.proxy
				? `can't reach ${this.ref.registry} through the registry proxy (${e.message})`
				: `can't reach ${this.ref.registry} (${e.message}); registries send no CORS headers, so this site needs a registry proxy (README: Container images)`);
		}
	}

	async authenticate(header) {
		const m = /^Bearer\s+(.*)$/i.exec(header ?? "");
		if (!m) throw new Error(`${this.ref.registry}: unsupported auth challenge "${header}"${this.proxy ? "" : " (or no CORS: see README, Container images)"}`);
		const params = {};
		for (const [, k, v] of m[1].matchAll(/(\w+)="([^"]*)"/g)) params[k] = v;
		const u = new URL(params.realm);
		if (params.service) u.searchParams.set("service", params.service);
		u.searchParams.set("scope", `repository:${this.ref.repo}:pull`);
		const res = await this.fetch(this.url(u.href));
		if (!res.ok) throw new Error(`${this.ref.registry}: token HTTP ${res.status}`);
		const body = await res.json();
		this.token = body.token ?? body.access_token;
		if (!this.token) throw new Error(`${this.ref.registry}: no token in the auth reply`);
	}

	/** A manifest or index by tag or digest, checked when asked for by digest. */
	async manifest(reference) {
		const res = await this.get(`manifests/${reference}`, MANIFEST_TYPES);
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (reference.startsWith("sha256:")) {
			const got = new Sha256().update(bytes).hex();
			if (got !== hexOf(reference)) throw new Error(`${this.ref.repo}@${reference}: manifest digest mismatch`);
		}
		const json = JSON.parse(new TextDecoder().decode(bytes));
		json.mediaType ??= res.headers.get("content-type")?.split(";")[0];
		return json;
	}

	blob(digest) {
		return this.get(`blobs/${digest}`);
	}
}

const isIndex = (m) => Array.isArray(m.manifests);
const platformName = (p) => [p.os, p.architecture, p.variant].filter(Boolean).join("/");

/**
 * Pick the image for a machine from an index: `want` ("amd64", "arm64", or
 * "linux/arm/v7") if offered, else for arm64 boxes arm64 then amd64, else
 * the first linux image. Attestations ("unknown/unknown") never qualify.
 */
export function choosePlatform(index, want) {
	const linux = index.manifests.filter((m) => m.platform && m.platform.os === "linux" && m.platform.architecture !== "unknown");
	const match = (spec) => {
		const [a, b, c] = spec.split("/");
		const [arch, variant] = a === "linux" ? [b, c] : [a, b];
		return linux.find((m) => m.platform.architecture === arch && (!variant || m.platform.variant === variant));
	};
	const order = [want, "arm64", "amd64"].filter(Boolean);
	for (const w of order) {
		const hit = match(w);
		if (hit) return hit;
	}
	if (linux[0]) return linux[0];
	throw new Error(`no linux image (offered: ${index.manifests.map((m) => platformName(m.platform ?? {})).join(", ") || "none"})`);
}

/** Decompress a layer stream by its media type. */
function decompress(stream, mediaType) {
	if (/gzip/.test(mediaType)) return stream.pipeThrough(new DecompressionStream("gzip"));
	if (/zstd/.test(mediaType)) {
		let dec;
		return stream.pipeThrough(new TransformStream({
			start(ctl) {
				dec = new ZstdDecompress((chunk) => ctl.enqueue(chunk));
			},
			transform(chunk) {
				dec.push(chunk);
			},
			flush() {
				dec.push(new Uint8Array(0), true);
			},
		}));
	}
	if (mediaType.endsWith(".tar")) return stream;
	throw new Error(`layer type ${mediaType} is not supported`);
}

/** tar members -> layer manifest records (see the top of this file). */
export function layerRecord(e) {
	let p = e.name.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
	if (p === ".") p = "";
	const slash = p.lastIndexOf("/");
	const base = p.slice(slash + 1);
	const dir = slash < 0 ? "" : p.slice(0, slash);
	if (base === ".wh..wh..opq") return { p: dir, t: "o" };
	if (base.startsWith(".wh.")) return { p: (dir ? `${dir}/` : "") + base.slice(4), t: "w" };
	const own = { m: e.mode, u: e.uid, g: e.gid };
	switch (e.type) {
		case "5": return { p, t: "d", ...own };
		case "0": return { p, t: "f", ...own, s: e.size, o: e.offset };
		case "2": return { p, t: "l", ...own, l: e.linkname };
		case "1": return { p, t: "h", l: e.linkname.replace(/^(\.\/|\/)+/, "") };
		default: return null; // devices and fifos: the box's /dev is its own
	}
}

/** Where pulled images and their layers live: OPFS, or memory for this page load. */
export class ImageStore {
	static async open({ log = () => {} } = {}) {
		const s = new ImageStore(log);
		try {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle(OCI_DIR, { create: true });
			s.layersDir = await dir.getDirectoryHandle("layers", { create: true });
			s.imagesDir = await dir.getDirectoryHandle("images", { create: true });
			s.buildsDir = await dir.getDirectoryHandle("builds", { create: true });
			const probe = await (await dir.getFileHandle(".probe", { create: true })).createWritable();
			await probe.write(new Uint8Array([1]));
			await probe.close();
			s.mode = "opfs";
		} catch {
			s.layersDir = s.imagesDir = s.buildsDir = null;
		}
		return s;
	}

	constructor(log) {
		this.log = log;
		this.mode = "memory";
		this.layersDir = null;
		this.imagesDir = null;
		/** hex -> { manifest, tar: Uint8Array } for layers kept in memory. */
		this.memory = new Map();
		this.images = new Map(); // key -> image record (this page load)
		this.pulling = new Map(); // key -> Promise
		this.layerJobs = new Map(); // hex -> Promise
		this.buildsDir = null;
		this.steps = new Map(); // build step id -> { layer } (this page load)
	}

	static key(ref, want) {
		return new Sha256().update(new TextEncoder().encode(`${ref}\n${want ?? ""}`)).hex().slice(0, 32);
	}

	async hasLayer(hex) {
		if (this.memory.has(hex)) return true;
		if (!this.layersDir) return false;
		try {
			await (await this.layersDir.getDirectoryHandle(hex)).getFileHandle(LAYER_MANIFEST);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * The image `ref` for a machine `want` ("arm64" | "amd64" | "linux/arm/v7"),
	 * pulled once and then read from storage. onProgress({ done, total, bytes, totalBytes }).
	 * Resolves to { ref, digest, platform, config, layers: [hex], memory }.
	 */
	pull(ref, want, onProgress = () => {}) {
		const key = ImageStore.key(ref, want);
		let p = this.pulling.get(key);
		if (!p) {
			p = this.pullOnce(ref, want, key, onProgress).finally(() => this.pulling.delete(key));
			this.pulling.set(key, p);
		}
		return p;
	}

	async pullOnce(ref, want, key, onProgress) {
		const cached = this.images.get(key) ?? (await this.readImage(key));
		if (cached && (await Promise.all(cached.layers.map((h) => this.hasLayer(h)))).every(Boolean)) return this.withMemory(cached);
		const r = parseRef(ref);
		const client = new RegistryClient(r);
		let manifest = await client.manifest(r.reference);
		let digest = r.digest;
		if (isIndex(manifest)) {
			const pick = choosePlatform(manifest, want);
			digest = pick.digest;
			manifest = await client.manifest(pick.digest);
		}
		if (!manifest.layers || !manifest.config) throw new Error(`${ref}: unsupported manifest (${manifest.mediaType ?? `schema ${manifest.schemaVersion}`})`);
		const configBytes = new Uint8Array(await (await client.blob(manifest.config.digest)).arrayBuffer());
		if (new Sha256().update(configBytes).hex() !== hexOf(manifest.config.digest)) throw new Error(`${ref}: config digest mismatch`);
		const config = JSON.parse(new TextDecoder().decode(configBytes));
		const layers = manifest.layers.filter((l) => !/foreign|nondistributable/.test(l.mediaType ?? ""));
		const missing = [];
		for (const l of layers) if (!(await this.hasLayer(hexOf(l.digest)))) missing.push(l);
		const have = layers.filter((l) => !missing.includes(l)).map((l) => hexOf(l.digest)).filter((h) => !this.memory.has(h));
		if (this.layersDir && have.length) usage.touch(have.map((h) => `oci/${h}`));
		const totalBytes = missing.reduce((n, l) => n + (l.size || 0), 0);
		let done = 0, bytes = 0;
		onProgress({ done, total: missing.length, bytes, totalBytes });
		// A few layers at a time: one stream rarely fills the link, and each
		// layer's decompression and writes overlap the others' downloads.
		const inFlight = new Map(); // digest -> bytes so far
		const report = () => onProgress({ done, total: missing.length, bytes: bytes + [...inFlight.values()].reduce((a, b) => a + b, 0), totalBytes });
		const queue = [...missing];
		await Promise.all(Array.from({ length: Math.min(LAYER_CONCURRENCY, queue.length) }, async () => {
			for (let l; (l = queue.shift());) {
				inFlight.set(l.digest, 0);
				await this.fetchLayer(client, l, (n) => {
					inFlight.set(l.digest, n);
					report();
				});
				inFlight.delete(l.digest);
				bytes += l.size || 0;
				done++;
				report();
			}
		}));
		const image = {
			v: 1,
			ref,
			want: want ?? null,
			digest,
			platform: { os: config.os, architecture: config.architecture, variant: config.variant },
			config: config.config ?? {},
			layers: layers.map((l) => hexOf(l.digest)),
			size: layers.reduce((n, l) => n + (l.size || 0), 0),
			pulledAt: Date.now(),
		};
		this.images.set(key, image);
		await this.writeImage(key, image);
		return this.withMemory(image);
	}

	/** The image plus, for layers kept in memory, their bytes for the worker. */
	withMemory(image) {
		// In use from now: never evicted from under this tab's boxes (opfs-usage.js).
		if (this.layersDir) usage.touch(image.layers.filter((h) => !this.memory.has(h)).map((h) => `oci/${h}`));
		const memory = image.layers.filter((h) => this.memory.has(h)).map((h) => ({ hex: h, ...this.memory.get(h) }));
		return { ...image, memory };
	}

	fetchLayer(client, layer, onBytes) {
		const hex = hexOf(layer.digest);
		let p = this.layerJobs.get(hex);
		if (!p) {
			p = this.fetchLayerOnce(client, layer, hex, onBytes).finally(() => this.layerJobs.delete(hex));
			this.layerJobs.set(hex, p);
		}
		return p;
	}

	async fetchLayerOnce(client, layer, hex, onBytes) {
		const res = await client.blob(layer.digest);
		// The compressed bytes are kept to hash at the end with SubtleCrypto,
		// which is ~20x faster than hashing as they stream in JavaScript;
		// layers past HASH_IN_MEMORY are hashed as they stream instead.
		const big = (layer.size ?? 0) > HASH_IN_MEMORY;
		const sha = big ? new Sha256() : null;
		const compressed = big ? null : [];
		let seen = 0;
		const hashed = res.body.pipeThrough(new TransformStream({
			transform(chunk, ctl) {
				if (sha) sha.update(chunk);
				else compressed.push(chunk);
				seen += chunk.length;
				onBytes(seen);
				ctl.enqueue(chunk);
			},
		}));
		const entries = [];
		const indexer = new TarIndexer((e) => {
			const rec = layerRecord(e);
			if (rec) entries.push(rec);
		});
		let dir = null, writer = null, chunks = null;
		if (this.layersDir) {
			try {
				dir = await this.layersDir.getDirectoryHandle(hex, { create: true });
				writer = await (await dir.getFileHandle(LAYER_TAR, { create: true })).createWritable();
			} catch {
				dir = writer = null;
			}
		}
		if (!writer) chunks = [];
		// OPFS writes cost per call, and decompression hands out small
		// chunks: write them in batches of WRITE_BATCH bytes.
		let batch = [], batched = 0, seenTar = 0;
		const flush = async () => {
			if (!batched) return;
			const blob = new Blob(batch);
			batch = [];
			batched = 0;
			try {
				await writer.write(blob);
			} catch (e) {
				// Out of quota mid-layer: keep this layer (and the rest) in memory.
				this.log(`[oci] OPFS write failed (${e?.name ?? e}); keeping image layers in memory from here on`);
				await writer.abort?.().catch(() => {});
				writer = null;
				this.layersDir = this.imagesDir = this.buildsDir = null;
				this.mode = "memory";
				throw Object.assign(new Error("retry in memory"), { retryInMemory: true });
			}
		};
		const reader = decompress(hashed, layer.mediaType ?? "").getReader();
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				indexer.push(value);
				seenTar += value.length;
				if (writer) {
					batch.push(value);
					batched += value.length;
					if (batched >= WRITE_BATCH) await flush();
				} else chunks.push(value);
			}
			if (writer) await flush();
		} catch (e) {
			if (e.retryInMemory) return this.fetchLayerOnce(client, layer, hex, onBytes);
			await writer?.abort?.().catch(() => {});
			throw e;
		}
		const got = sha ? sha.hex() : hexOfBytes(await crypto.subtle.digest("SHA-256", await new Blob(compressed).arrayBuffer()));
		if (got !== hex) {
			await writer?.abort?.().catch(() => {});
			if (dir) await this.layersDir.removeEntry(hex, { recursive: true }).catch(() => {});
			throw new Error(`layer ${hex.slice(0, 12)}: digest mismatch`);
		}
		const manifest = { v: 1, entries };
		if (writer) {
			await writer.close();
			const w = await (await dir.getFileHandle(LAYER_MANIFEST, { create: true })).createWritable();
			await w.write(JSON.stringify(manifest));
			await w.close();
			usage.touch([`oci/${hex}`], seenTar);
			return;
		}
		const tar = new Uint8Array(await new Blob(chunks).arrayBuffer());
		this.memory.set(hex, { manifest, tar });
	}

	/**
	 * Keep a layer made here (a build step's, src/build/): `tar` is its
	 * uncompressed bytes. Resolves to { hex, size, entries } (hex: its SHA-256).
	 */
	async putLayer(tar) {
		const hex = hexOfBytes(await crypto.subtle.digest("SHA-256", tar));
		const entries = [];
		const indexer = new TarIndexer((e) => {
			const rec = layerRecord(e);
			if (rec) entries.push(rec);
		});
		indexer.push(tar);
		const result = { hex, size: tar.length, entries: entries.length };
		if (await this.hasLayer(hex)) return result;
		const manifest = { v: 1, entries };
		if (this.layersDir) {
			try {
				const dir = await this.layersDir.getDirectoryHandle(hex, { create: true });
				const w = await (await dir.getFileHandle(LAYER_TAR, { create: true })).createWritable();
				await w.write(new Blob([tar])); // a Blob: Safari writes a view's whole buffer (nix-store.js writeOpfs)
				await w.close();
				const m = await (await dir.getFileHandle(LAYER_MANIFEST, { create: true })).createWritable();
				await m.write(JSON.stringify(manifest));
				await m.close();
				usage.touch([`oci/${hex}`], tar.length);
				return result;
			} catch (e) {
				this.log(`[oci] OPFS write failed (${e?.name ?? e}); keeping built layers in memory`);
				await this.layersDir.removeEntry(hex, { recursive: true }).catch(() => {});
			}
		}
		this.memory.set(hex, { manifest, tar });
		return result;
	}

	/** A build step's cached result ({ layer: hex | null, ... }), if its layer is still here. */
	async getStep(id) {
		let rec = this.steps.get(id);
		if (!rec && this.buildsDir) {
			try {
				rec = JSON.parse(await (await (await this.buildsDir.getFileHandle(`${id}.json`)).getFile()).text());
				this.steps.set(id, rec);
			} catch {}
		}
		if (!rec) return null;
		if (rec.layer && !(await this.hasLayer(rec.layer))) return null;
		if (rec.layer && this.layersDir && !this.memory.has(rec.layer)) usage.touch([`oci/${rec.layer}`]);
		return rec;
	}

	async putStep(id, rec) {
		this.steps.set(id, rec);
		if (!this.buildsDir) return;
		try {
			const w = await (await this.buildsDir.getFileHandle(`${id}.json`, { create: true })).createWritable();
			await w.write(JSON.stringify(rec));
			await w.close();
		} catch {}
	}

	/** A built image by its key (src/build/), with every layer still here; or null. */
	async builtImage(key) {
		const img = this.images.get(key) ?? (await this.readImage(key));
		if (!img || !(await Promise.all(img.layers.map((h) => this.hasLayer(h)))).every(Boolean)) return null;
		return this.withMemory(img);
	}

	async putBuiltImage(key, image) {
		this.images.set(key, image);
		await this.writeImage(key, image);
		return this.withMemory(image);
	}

	async readImage(key) {
		if (!this.imagesDir) return null;
		try {
			const img = JSON.parse(await (await (await this.imagesDir.getFileHandle(`${key}.json`)).getFile()).text());
			this.images.set(key, img);
			return img;
		} catch {
			return null;
		}
	}

	async writeImage(key, image) {
		if (!this.imagesDir) return;
		try {
			const w = await (await this.imagesDir.getFileHandle(`${key}.json`, { create: true })).createWritable();
			await w.write(JSON.stringify(image));
			await w.close();
		} catch {}
	}

	/**
	 * Forget pulled tags (layers stay, keyed by digest) so the next boot asks
	 * the registry again. Built images go too: their next build looks up its
	 * FROM images again, and reuses every cached step whose base is unchanged.
	 */
	async forgetTags() {
		this.images.clear();
		if (!this.imagesDir) return;
		for await (const [name] of this.imagesDir.entries()) await this.imagesDir.removeEntry(name).catch(() => {});
	}

	/** Delete every image and layer kept in OPFS. */
	async clear() {
		this.images.clear();
		this.memory.clear();
		this.steps.clear();
		for (const d of [this.imagesDir, this.layersDir, this.buildsDir]) {
			if (!d) continue;
			for await (const [name] of d.entries()) await d.removeEntry(name, { recursive: true }).catch(() => {});
		}
		await usage.settle();
	}
}
