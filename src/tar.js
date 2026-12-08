// A streaming tar indexer for image layers: fed the decompressed bytes in
// chunks of any size, it records each member's header and where its data
// starts in the stream, without keeping the data. The layer's bytes are
// stored as they are (oci.js), so a file's contents are a slice of them.
//
// Handles ustar (prefix field), GNU long names and links (L, K) and pax
// extended headers (path, linkpath, size, uid, gid, mtime); global pax
// headers are skipped. Sparse files are not supported.

const dec = new TextDecoder();
const BLOCK = 512;

function str(b, off, len) {
	let end = off;
	while (end < off + len && b[end]) end++;
	return dec.decode(b.subarray(off, end));
}

function num(b, off, len) {
	if (b[off] & 0x80) {
		// GNU base-256 for big values
		let v = b[off] & 0x7f;
		for (let i = 1; i < len; i++) v = v * 256 + b[off + i];
		return v;
	}
	const s = str(b, off, len).trim();
	return s ? parseInt(s, 8) : 0;
}

function parsePax(bytes) {
	const out = {};
	const s = dec.decode(bytes);
	let i = 0;
	while (i < s.length) {
		const sp = s.indexOf(" ", i);
		if (sp < 0) break;
		const len = parseInt(s.slice(i, sp), 10);
		if (!(len > 0)) break;
		// len counts bytes, not chars; fine for the ASCII keys we read, and values are cut at the newline.
		const rec = s.slice(sp + 1, s.indexOf("\n", sp));
		const eq = rec.indexOf("=");
		if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
		i = s.indexOf("\n", sp) + 1;
		if (i <= 0) break;
	}
	return out;
}

/**
 * Entries come out as { name, type, mode, uid, gid, size, mtime, linkname, offset }:
 * type is the tar typeflag ("0" file, "1" hard link, "2" symlink, "3"/"4" devices,
 * "5" directory, "6" fifo), offset where its data starts in the stream.
 */
export class TarIndexer {
	constructor(onEntry) {
		this.onEntry = onEntry;
		this.pos = 0; // bytes consumed
		this.hdr = new Uint8Array(BLOCK);
		this.hdrN = 0;
		this.skip = 0; // data (and padding) bytes still to pass over
		this.collect = null; // { buf, n, kind } for pax / long-name data
		this.pending = {}; // overrides for the next entry (pax, long names)
		this.done = false;
	}

	push(chunk) {
		let i = 0;
		while (i < chunk.length && !this.done) {
			if (this.skip) {
				const take = Math.min(this.skip, chunk.length - i);
				if (this.collect && this.collect.n < this.collect.buf.length) {
					const c = this.collect;
					const n = Math.min(take, c.buf.length - c.n);
					c.buf.set(chunk.subarray(i, i + n), c.n);
					c.n += n;
				}
				i += take;
				this.pos += take;
				this.skip -= take;
				if (!this.skip && this.collect) this.finishCollect();
				continue;
			}
			const take = Math.min(BLOCK - this.hdrN, chunk.length - i);
			this.hdr.set(chunk.subarray(i, i + take), this.hdrN);
			this.hdrN += take;
			i += take;
			this.pos += take;
			if (this.hdrN === BLOCK) {
				this.hdrN = 0;
				this.header(this.hdr);
			}
		}
	}

	finishCollect() {
		const { buf, kind } = this.collect;
		this.collect = null;
		if (kind === "x") Object.assign(this.pending, parsePax(buf));
		else if (kind === "L") this.pending.path = str(buf, 0, buf.length);
		else if (kind === "K") this.pending.linkpath = str(buf, 0, buf.length);
	}

	header(b) {
		if (b.every((x) => x === 0)) {
			// Two zero blocks end the archive; one is enough to stop looking.
			this.zeros = (this.zeros ?? 0) + 1;
			if (this.zeros >= 2) this.done = true;
			return;
		}
		this.zeros = 0;
		const type = String.fromCharCode(b[156] || 48);
		let size = num(b, 124, 12);
		const padded = Math.ceil(size / BLOCK) * BLOCK;
		if (type === "x" || type === "g" || type === "L" || type === "K") {
			this.skip = padded;
			if (type !== "g") this.collect = { buf: new Uint8Array(size), n: 0, kind: type };
			if (!padded && this.collect) this.finishCollect();
			return;
		}
		const magic = str(b, 257, 6);
		let name = str(b, 0, 100);
		if (magic.startsWith("ustar")) {
			const prefix = str(b, 345, 155);
			if (prefix) name = `${prefix}/${name}`;
		}
		const p = this.pending;
		this.pending = {};
		if (p.size) size = parseInt(p.size, 10);
		const entry = {
			name: p.path ?? name,
			type: type === "\0" ? "0" : type === "7" ? "0" : type,
			mode: num(b, 100, 8) & 0o7777,
			uid: p.uid ? parseInt(p.uid, 10) : num(b, 108, 8),
			gid: p.gid ? parseInt(p.gid, 10) : num(b, 116, 8),
			size: type === "0" || type === "7" || type === "\0" ? size : 0,
			mtime: p.mtime ? Math.floor(parseFloat(p.mtime)) : num(b, 136, 12),
			linkname: p.linkpath ?? str(b, 157, 100),
			offset: this.pos,
		};
		this.onEntry(entry);
		this.skip = entry.size ? Math.ceil(entry.size / BLOCK) * BLOCK : (type === "1" || type === "2" || type === "5" ? 0 : Math.ceil(size / BLOCK) * BLOCK);
	}
}
