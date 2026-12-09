// What an import reads: the files the person picked (single files, a whole
// folder, or a .zip / .tar / .tar.gz of one) as one map of path -> bytes,
// paths relative to the top folder they share.

import { TarIndexer } from "../tar.js";

const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

/** Imports stop reading past this much (a hostile archive can't eat the tab's memory). */
const MAX_TOTAL = 256 << 20;

/** Files from an <input type=file> (multiple or webkitdirectory) or a drop, archives unpacked: Map(path -> Uint8Array). */
export async function readPicked(fileList) {
	const out = new Map();
	for (const f of fileList) {
		const path = (f.webkitRelativePath || f.name).replace(/^\/+/, "");
		const bytes = new Uint8Array(await f.arrayBuffer());
		const sub = await unpack(path, bytes);
		if (sub) for (const [p, b] of sub) out.set(p, b);
		else out.set(path, bytes);
	}
	return stripTop(out);
}

/** An archive's files (by its name and magic bytes), or null when it isn't one. */
export async function unpack(name, bytes) {
	if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4) return unzip(bytes);
	if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
		const raw = await pipe(bytes, new DecompressionStream("gzip"));
		return isTar(raw) ? untar(raw) : new Map([[name.replace(/\.gz$/i, ""), raw]]);
	}
	if (isTar(bytes)) return untar(bytes);
	return null;
}

const isTar = (b) => b.length >= 512 && String.fromCharCode(...b.subarray(257, 262)) === "ustar";

function untar(bytes) {
	const entries = [];
	const t = new TarIndexer((e) => entries.push(e));
	t.push(bytes);
	const out = new Map();
	let total = 0;
	for (const e of entries) {
		if (e.type !== "0") continue;
		total += e.size;
		if (total > MAX_TOTAL) throw new Error("the archive is too big to import");
		const b = bytes.slice(e.offset, e.offset + e.size);
		if (e.mode & 0o111) b.executable = true;
		out.set(e.name.replace(/^\.\//, ""), b);
	}
	return out;
}

/** A .zip's files (stored or deflated), from its central directory. */
async function unzip(bytes) {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let eocd = -1;
	for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
	if (eocd < 0) throw new Error("not a readable .zip (no central directory)");
	const count = dv.getUint16(eocd + 10, true);
	let p = dv.getUint32(eocd + 16, true);
	const out = new Map();
	const dec = new TextDecoder();
	let total = 0;
	for (let i = 0; i < count; i++) {
		if (dv.getUint32(p, true) !== 0x02014b50) break;
		const method = dv.getUint16(p + 10, true);
		const csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
		const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
		const attr = dv.getUint32(p + 38, true);
		const local = dv.getUint32(p + 42, true);
		const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
		p += 46 + nlen + xlen + clen;
		if (name.endsWith("/")) continue;
		total += usize;
		if (total > MAX_TOTAL) throw new Error("the archive is too big to import");
		const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
		const data = bytes.subarray(start, start + csize);
		let b;
		if (method === 0) b = data.slice();
		else if (method === 8) b = await pipe(data, new DecompressionStream("deflate-raw"));
		else continue;
		if ((attr >>> 16) & 0o111) b.executable = true;
		out.set(name, b);
	}
	return out;
}

/** Drop the one top folder every path shares (a zipped or picked folder), and junk like __MACOSX/. */
function stripTop(files) {
	for (const p of [...files.keys()]) if (/(^|\/)(__MACOSX|\.git)\//.test(p) || /(^|\/)\.DS_Store$/.test(p)) files.delete(p);
	for (;;) {
		const tops = new Set([...files.keys()].map((p) => (p.includes("/") ? p.split("/")[0] : null)));
		if (tops.size !== 1 || tops.has(null)) return files;
		const [top] = tops;
		const next = new Map();
		for (const [p, b] of files) next.set(p.slice(top.length + 1), b);
		files = next;
	}
}
