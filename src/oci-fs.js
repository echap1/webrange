// A container image as an unkernel file system (its `Fs` interface), served
// read-only into a box over 9p. Runs in the box's worker. The page pulled
// the layers (oci.js); this merges them the way overlayfs and docker do:
// later layers replace earlier entries, whiteouts delete, opaque
// directories hide everything below them from earlier layers. Files are
// read straight out of each layer's stored tar, from OPFS or memory.
//
// In the guest an overlay with a tmpfs upper layer goes on top, so the
// box can change its root (box.js).

/** OPFS names, shared with the page side (oci.js). */
export const OCI_DIR = "webrange-oci-v1";
export const LAYER_TAR = "layer.tar";
export const LAYER_MANIFEST = "manifest.json";

export class OciFs {
	/**
	 * @param {{ layers: string[], memory?: { hex, manifest, tar }[], created?: number }} image
	 * @param {(code: string) => Error} makeError builds unkernel's FsError
	 */
	static async open(image, makeError) {
		const fs = new OciFs(makeError);
		fs.mtimeMs = image.created ?? 1000;
		const mem = new Map((image.memory ?? []).map((m) => [m.hex, m]));
		let layersDir = null;
		if (image.layers.some((h) => !mem.has(h))) {
			const root = await navigator.storage.getDirectory();
			layersDir = await (await root.getDirectoryHandle(OCI_DIR)).getDirectoryHandle("layers");
		}
		const layers = [];
		for (const hex of image.layers) {
			const m = mem.get(hex);
			if (m) {
				layers.push({ manifest: m.manifest, read: (off, len) => m.tar.subarray(off, off + len) });
				continue;
			}
			const dir = await layersDir.getDirectoryHandle(hex);
			const manifest = JSON.parse(await (await (await dir.getFileHandle(LAYER_MANIFEST)).getFile()).text());
			const file = await (await dir.getFileHandle(LAYER_TAR)).getFile();
			layers.push({ manifest, read: async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer()) });
		}
		fs.merge(layers);
		return fs;
	}

	constructor(makeError) {
		this.err = makeError ?? ((code) => Object.assign(new Error(code), { code }));
		/** path ("" = root) -> { t, m, u, g, s, o, l, layer } */
		this.nodes = new Map([["", { t: "d", m: 0o755, u: 0, g: 0 }]]);
		/** dir path -> Set of child names */
		this.children = new Map([["", new Set()]]);
		this.mtimeMs = 1000;
	}

	/** Drop `p` and everything under it. */
	remove(p) {
		const n = this.nodes.get(p);
		if (!n) return;
		if (n.t === "d") for (const c of this.children.get(p) ?? []) this.remove(p ? `${p}/${c}` : c);
		this.nodes.delete(p);
		this.children.delete(p);
		const slash = p.lastIndexOf("/");
		this.children.get(slash < 0 ? "" : p.slice(0, slash))?.delete(p.slice(slash + 1));
	}

	/** Make sure p's parent directories exist (tars may leave them out). */
	parents(p) {
		const slash = p.lastIndexOf("/");
		const dir = slash < 0 ? "" : p.slice(0, slash);
		if (!this.nodes.has(dir) || this.nodes.get(dir).t !== "d") {
			this.remove(dir);
			this.parents(dir);
			this.put(dir, { t: "d", m: 0o755, u: 0, g: 0 });
		}
		return [dir, p.slice(slash + 1)];
	}

	put(p, node) {
		if (p === "") {
			if (node.t === "d") this.nodes.set("", { ...node });
			return;
		}
		const old = this.nodes.get(p);
		if (old && !(old.t === "d" && node.t === "d")) this.remove(p);
		const [dir, name] = this.parents(p);
		this.nodes.set(p, node);
		this.children.get(dir).add(name);
		if (node.t === "d" && !this.children.has(p)) this.children.set(p, new Set());
	}

	merge(layers) {
		for (const [i, layer] of layers.entries()) {
			const read = layer.read;
			// Within one layer, opaque markers and whiteouts apply to the layers below only.
			const own = new Set();
			for (const e of layer.manifest.entries) {
				if (e.t === "o") {
					for (const c of [...(this.children.get(e.p) ?? [])]) {
						const cp = e.p ? `${e.p}/${c}` : c;
						if (!own.has(cp)) this.remove(cp);
					}
					continue;
				}
				if (e.t === "w") {
					if (!own.has(e.p)) this.remove(e.p);
					continue;
				}
				if (e.t === "h") {
					const target = this.nodes.get(e.l);
					if (target?.t === "f") {
						this.put(e.p, target);
						own.add(e.p);
					}
					continue;
				}
				const node = { t: e.t, m: e.m ?? (e.t === "d" ? 0o755 : 0o644), u: e.u ?? 0, g: e.g ?? 0 };
				if (e.t === "f") Object.assign(node, { s: e.s, o: e.o, read, layer: i });
				if (e.t === "l") node.l = e.l;
				this.put(e.p, node);
				own.add(e.p);
			}
		}
	}

	node(path) {
		const p = path.replace(/^\/+/, "").replace(/\/+$/, "");
		const n = this.nodes.get(p);
		if (!n) throw this.err("ENOENT");
		return [p, n];
	}

	attrOf(n) {
		const base = { mode: n.m, uid: n.u, gid: n.g, mtimeMs: this.mtimeMs };
		if (n.t === "d") return { type: "dir", ...base };
		if (n.t === "l") return { type: "symlink", ...base, mode: 0o777, size: n.l.length };
		return { type: "file", ...base, size: n.s };
	}

	async getattr(path) {
		return this.attrOf(this.node(path)[1]);
	}

	async readdir(path) {
		const [p, n] = this.node(path);
		if (n.t !== "d") throw this.err("ENOTDIR");
		return [...this.children.get(p)].map((name) => ({ name, type: this.attrOf(this.nodes.get(p ? `${p}/${name}` : name)).type }));
	}

	async readlink(path) {
		const [, n] = this.node(path);
		if (n.t !== "l") throw this.err("EINVAL");
		return n.l;
	}

	async open(path, flags) {
		if (flags.write || flags.truncate || flags.append) throw this.err("EROFS");
		const [, n] = this.node(path);
		if (n.t === "d") throw this.err("EISDIR");
		return {
			read: (off, len) => {
				const end = Math.min(n.s, off + len);
				if (off >= end) return new Uint8Array(0);
				return n.read(n.o + off, end - off);
			},
		};
	}

	statfs() {
		return { bsize: 4096, blocks: 0, bfree: 0, files: 0, ffree: 0 };
	}

	/**
	 * The merged image as a flat list for an engine that can't serve an
	 * async file system (amd64 boxes: qemu-worker.js writeImage), parents
	 * before children: { path, mode, dir?, symlink?, data? }. Owners don't
	 * survive that trip, so they come back as `owners`: "uid:gid path" lines
	 * for everything not owned by root, for the guest to chown.
	 */
	async entries() {
		const out = [], owners = [];
		const paths = [...this.nodes.keys()].filter((p) => p).sort();
		for (const p of paths) {
			const n = this.nodes.get(p);
			if (n.u || n.g) owners.push(`${n.u}:${n.g} ${p}`);
			if (n.t === "d") out.push({ path: p, mode: n.m, dir: true });
			else if (n.t === "l") out.push({ path: p, symlink: n.l });
			else out.push({ path: p, mode: n.m, data: n.s ? new Uint8Array(await n.read(n.o, n.s)) : new Uint8Array(0) });
		}
		return { entries: out, owners };
	}
}
