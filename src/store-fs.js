// The shared Nix store as an unkernel file system (its `Fs` interface),
// served read-only into a box over 9p and mounted at /nix/store. Runs in
// the box's worker and reads what the page unpacked (store-layout.js):
// from OPFS directly, and from memory for paths the page handed over
// because OPFS was unavailable or full.

import { MANIFEST, fileName, openStoreDir } from "./store-layout.js";

const MTIME = 1000; // the store's epoch+1s, as Nix sets it

export class StoreFs {
	/** @param {(code: string) => Error} makeError builds unkernel's FsError. */
	static async open(makeError) {
		const fs = new StoreFs(makeError);
		fs.dir = await openStoreDir();
		return fs;
	}

	constructor(makeError) {
		this.err = makeError ?? ((code) => Object.assign(new Error(code), { code }));
		this.dir = null;
		this.memory = new Map(); // basename -> { manifest, files }
		this.trees = new Map(); // basename -> Promise<{ byPath, children, files? } | null>
		this.listing = null; // cached root listing
		this.listedAt = 0;
	}

	/** A path the page kept in memory. */
	addMemoryPath({ basename, manifest, files }) {
		this.memory.set(basename, { manifest, files });
		this.trees.delete(basename);
		this.listing = null;
	}

	/** Forget cached negative lookups (the page installed something). */
	refresh() {
		for (const [k, v] of this.trees) v.then((t) => t === null && this.trees.get(k) === v && this.trees.delete(k));
		this.listing = null;
	}

	split(path) {
		const i = path.indexOf("/", 1);
		return i < 0 ? [path.slice(1), ""] : [path.slice(1, i), path.slice(i + 1)];
	}

	tree(base) {
		let t = this.trees.get(base);
		if (!t) {
			t = this.loadTree(base);
			this.trees.set(base, t);
		}
		return t;
	}

	async loadTree(base) {
		let manifest, files, dir;
		const mem = this.memory.get(base);
		if (mem) ({ manifest, files } = mem);
		else if (this.dir) {
			try {
				dir = await this.dir.getDirectoryHandle(base);
				manifest = JSON.parse(await (await (await dir.getFileHandle(MANIFEST)).getFile()).text());
			} catch {
				return null;
			}
		} else return null;
		const byPath = new Map(), children = new Map();
		for (const e of manifest.entries) {
			byPath.set(e.p, e);
			if (e.t === "d") children.set(e.p, []);
			if (e.p !== "") {
				const slash = e.p.lastIndexOf("/");
				children.get(slash < 0 ? "" : e.p.slice(0, slash))?.push(e);
			}
		}
		return { byPath, children, files, dir };
	}

	async entry(path) {
		const [base, rest] = this.split(path);
		const t = await this.tree(base);
		const e = t?.byPath.get(rest);
		if (!e) throw this.err("ENOENT");
		return [t, e];
	}

	attrOf(e) {
		if (e.t === "d") return { type: "dir", mode: 0o555, uid: 0, gid: 0, mtimeMs: MTIME };
		if (e.t === "l") return { type: "symlink", mode: 0o777, uid: 0, gid: 0, size: e.l.length, mtimeMs: MTIME };
		return { type: "file", mode: e.x ? 0o555 : 0o444, uid: 0, gid: 0, size: e.s, mtimeMs: MTIME };
	}

	async getattr(path) {
		if (path === "/") return { type: "dir", mode: 0o555, uid: 0, gid: 0, mtimeMs: MTIME };
		const [, e] = await this.entry(path);
		return this.attrOf(e);
	}

	async readdir(path) {
		if (path === "/") return (await this.list()).map((name) => ({ name, type: "dir" }));
		const [t, e] = await this.entry(path);
		if (e.t !== "d") throw this.err("ENOTDIR");
		return t.children.get(e.p).map((c) => ({ name: c.p.slice(c.p.lastIndexOf("/") + 1), type: this.attrOf(c).type }));
	}

	async list() {
		if (this.listing && Date.now() - this.listedAt < 1000) return this.listing;
		const names = new Set(this.memory.keys());
		if (this.dir) for await (const [name, h] of this.dir.entries()) if (h.kind === "directory") names.add(name);
		this.listing = [...names].sort();
		this.listedAt = Date.now();
		return this.listing;
	}

	async readlink(path) {
		const [, e] = await this.entry(path);
		if (e.t !== "l") throw this.err("EINVAL");
		return e.l;
	}

	async open(path, flags) {
		if (flags.write || flags.truncate || flags.append) throw this.err("EROFS");
		const [t, e] = await this.entry(path);
		if (e.t === "d") throw this.err("EISDIR");
		if (t.files) {
			const bytes = t.files[e.f];
			return { read: (off, len) => bytes.subarray(off, off + len) };
		}
		const file = await (await t.dir.getFileHandle(fileName(e.f))).getFile();
		return { read: async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer()) };
	}

	statfs() {
		return { bsize: 4096, blocks: 0, bfree: 0, files: 0, ffree: 0 };
	}
}
