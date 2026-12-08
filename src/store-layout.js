// How the shared Nix store is kept, for both sides: the page writes it
// (nix-store.js), every box's worker reads it (store-fs.js).
//
// OPFS layout, under STORE_DIR in the origin private file system:
//
//   <basename>/manifest.json   written last: its presence means complete
//   <basename>/f<n>            the n-th regular file's bytes
//
// OPFS has no symlinks, modes or deep-path cost we want to pay, so the
// manifest carries the tree: one record per NAR entry, in NAR order,
//   { p: path relative to the store path ("" = its root),
//     t: "d" | "f" | "l", x: executable, s: size, f: file index, l: link target }
// A store path is immutable, so a complete one is never rewritten.
//
// When OPFS is missing (private windows, blocked site data) or fills up,
// paths are kept in memory instead and handed to each box's worker.

export const STORE_DIR = "webrange-nix-store-v1";
export const MANIFEST = "manifest.json";
export const fileName = (n) => `f${n}`;

/** The OPFS store directory, or null when this context can't have one. */
export async function openStoreDir() {
	try {
		const root = await navigator.storage.getDirectory();
		return await root.getDirectoryHandle(STORE_DIR, { create: true });
	} catch {
		return null;
	}
}

/** Turn parseNar() entries into a manifest and the file bodies it indexes. */
export function toManifest(entries) {
	const files = [];
	const records = entries.map((e) => {
		if (e.type === "directory") return { p: e.path, t: "d" };
		if (e.type === "symlink") return { p: e.path, t: "l", l: e.target };
		files.push(e.data);
		return { p: e.path, t: "f", x: e.executable, s: e.data.byteLength, f: files.length - 1 };
	});
	return { manifest: { v: 1, entries: records }, files };
}
