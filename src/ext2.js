// An ext2 file system image built in memory from a merged container image
// (oci-fs.js), for amd64 boxes: QEMU-wasm serves it to the guest as a
// virtio disk (qemu-worker.js), and the guest uses it as the image's root
// as it is (box.js). A disk beats QEMU-wasm's 9p share for this: owners,
// modes, hard links and xattrs are the guest kernel's own, file operations
// never leave the guest, and reads and writes are block-sized.
//
// Revision 1 ext2 with 4 KiB blocks, 128-byte inodes, sparse superblock
// backups, file types in directory entries and large files. Files' blocks
// are allocated in order, so each file is contiguous. `freeBytes` of empty
// blocks (and a quarter more inodes than the image uses) are left for the
// box to write into.

const BS = 4096;
const BPG = BS * 8; // blocks per group (one bitmap block)
const ISZ = 128;
const IPB = BS / ISZ; // inodes per block
const PER_IND = BS / 4; // block numbers per indirect block
const ROOT = 2;
const LOST = 11;
const S_IFREG = 0o100000, S_IFDIR = 0o040000, S_IFLNK = 0o120000;
const FT = { f: 1, d: 2, l: 7 };
const enc = new TextEncoder();

/** Whether group g holds a superblock backup (sparse_super: 0, 1 and powers of 3, 5, 7). */
function hasSuper(g) {
	if (g <= 1) return true;
	for (const p of [3, 5, 7]) {
		let x = p;
		while (x < g) x *= p;
		if (x === g) return true;
	}
	return false;
}

/** Blocks a file of `n` data blocks needs for indirect blocks. */
function indirectBlocks(n) {
	let extra = 0;
	n -= 12;
	if (n <= 0) return 0;
	extra += 1; // single
	n -= PER_IND;
	if (n <= 0) return extra;
	const dbl = Math.min(n, PER_IND * PER_IND);
	extra += 1 + Math.ceil(dbl / PER_IND);
	n -= dbl;
	if (n <= 0) return extra;
	const l2 = Math.ceil(n / PER_IND);
	return extra + 1 + Math.ceil(l2 / PER_IND) + l2;
}

/** Directory entries of `names` (with . and ..) laid into blocks: [blocks, [[offset, name] per entry]]. */
function dirLayout(names) {
	const blocks = [];
	let used = BS;
	for (const name of names) {
		const len = (8 + enc.encode(name).length + 3) & ~3;
		if (used + len > BS) {
			blocks.push([]);
			used = 0;
		}
		blocks.at(-1).push([used, name, len]);
		used += len;
	}
	return blocks;
}

/**
 * Build the image. `fs` is an OciFs (nodes: path -> { t, m, u, g, s, o, l, read }; a
 * hard link shares its target's node object). Returns a Uint8Array holding the disk.
 */
export async function buildExt2(fs, { freeBytes = 256 << 20, mtime = Math.floor(Date.now() / 1000), onProgress } = {}) {
	// Inodes: one per distinct node, root first, parents before children.
	const ino = new Map(); // node object -> inode number
	const links = new Map(); // inode -> link count
	const inodes = []; // [ino, node, path]
	const order = [""];
	for (let i = 0; i < order.length; i++) {
		const p = order[i];
		for (const c of [...(fs.children.get(p) ?? [])].sort()) order.push(p ? `${p}/${c}` : c);
	}
	let next = LOST + 1;
	for (const p of order) {
		const n = fs.nodes.get(p);
		if (!n) continue;
		let i = ino.get(n);
		if (i == null) {
			i = p === "" ? ROOT : next++;
			ino.set(n, i);
			inodes.push([i, n, p]);
		}
		links.set(i, (links.get(i) ?? 0) + 1);
	}
	const lost = { t: "d", m: 0o700, u: 0, g: 0 };
	const rootKids = [...(fs.children.get("") ?? [])].sort();
	const hasLost = !fs.nodes.has("lost+found");
	if (hasLost) {
		ino.set(lost, LOST);
		inodes.push([LOST, lost, "lost+found"]);
		rootKids.push("lost+found");
		links.set(LOST, 1);
	}
	const kids = (p) => (p === "" ? rootKids : [...(fs.children.get(p) ?? [])].sort());
	const childPath = (p, c) => (p ? `${p}/${c}` : c);

	// Data blocks each inode needs.
	const need = new Map(); // ino -> { data, total, dir? }
	let dataBlocks = 0;
	for (const [i, n, p] of inodes) {
		let data = 0, dir;
		if (n.t === "d") {
			dir = dirLayout([".", "..", ...kids(p)]);
			data = dir.length;
		} else if (n.t === "f") data = Math.ceil((n.s ?? 0) / BS);
		else if (n.t === "l" && enc.encode(n.l).length >= 60) data = 1;
		const total = data + indirectBlocks(data);
		need.set(i, { data, total, dir });
		dataBlocks += total;
	}
	const usedInodes = Math.max(next - 1, LOST);
	const wantInodes = usedInodes + Math.max(4096, Math.ceil(usedInodes / 4));
	const wantData = dataBlocks + Math.ceil(freeBytes / BS);

	// Groups: grow until the data fits beside each group's metadata.
	let groups = Math.max(1, Math.ceil(wantData / BPG)), ipg, itb, gdtBlocks, blocks, meta;
	for (;;) {
		ipg = Math.ceil(wantInodes / groups / IPB) * IPB;
		if (ipg > BPG) { groups++; continue; }
		itb = ipg / IPB;
		gdtBlocks = Math.ceil((groups * 32) / BS);
		meta = (g) => (hasSuper(g) ? 1 + gdtBlocks : 0) + 2 + itb;
		blocks = 0;
		let room = 0;
		for (let g = 0; g < groups; g++) {
			const size = g < groups - 1 ? BPG : BPG;
			room += size - meta(g);
		}
		if (room >= wantData) {
			// Trim the last group to what is needed.
			const spare = room - wantData;
			const last = BPG - Math.min(spare, BPG - meta(groups - 1) - 1);
			blocks = (groups - 1) * BPG + last;
			break;
		}
		groups++;
	}
	const groupStart = (g) => g * BPG;
	const groupMeta = (g) => {
		const s = groupStart(g) + (hasSuper(g) ? 1 + gdtBlocks : 0);
		return { blockBitmap: s, inodeBitmap: s + 1, inodeTable: s + 2, firstData: s + 2 + itb };
	};
	const disk = new Uint8Array(blocks * BS);
	const view = new DataView(disk.buffer);
	const used = new Uint8Array(Math.ceil(blocks / 8));
	const mark = (b) => (used[b >> 3] |= 1 << (b & 7));
	for (let g = 0; g < groups; g++) {
		const end = groupMeta(g).firstData;
		for (let b = groupStart(g); b < end && b < blocks; b++) mark(b);
	}

	// Allocate blocks in order, skipping each group's metadata.
	let cursor = 0;
	const alloc = () => {
		while (cursor < blocks && used[cursor >> 3] & (1 << (cursor & 7))) cursor++;
		if (cursor >= blocks) throw new Error("ext2: out of blocks");
		mark(cursor);
		return cursor++;
	};
	const u32 = (off, v) => view.setUint32(off, v >>> 0, true);
	const u16 = (off, v) => view.setUint16(off, v & 0xffff, true);

	/** Give an inode `count` data blocks: returns [data block numbers, i_block array, blocks used]. */
	const giveBlocks = (count) => {
		const list = [];
		for (let k = 0; k < count; k++) list.push(alloc());
		const iblock = new Array(15).fill(0);
		let meta = 0;
		for (let k = 0; k < Math.min(12, count); k++) iblock[k] = list[k];
		let k = 12;
		const fillIndirect = (depth) => {
			const blk = alloc();
			meta++;
			for (let e = 0; e < PER_IND && k < count; e++) {
				const v = depth === 1 ? list[k++] : fillIndirect(depth - 1);
				u32(blk * BS + e * 4, v);
			}
			return blk;
		};
		if (k < count) iblock[12] = fillIndirect(1);
		if (k < count) iblock[13] = fillIndirect(2);
		if (k < count) iblock[14] = fillIndirect(3);
		return [list, iblock, count + meta];
	};

	const inodeOff = (i) => {
		const g = Math.floor((i - 1) / ipg);
		return groupMeta(g).inodeTable * BS + ((i - 1) % ipg) * ISZ;
	};
	const dirCount = new Array(groups).fill(0);
	const writeInode = (i, n, mode, size, iblock, nblocks, nlinks) => {
		const o = inodeOff(i);
		u16(o, mode);
		u16(o + 2, n.u ?? 0);
		u32(o + 4, size % 2 ** 32);
		u32(o + 8, mtime);
		u32(o + 12, mtime);
		u32(o + 16, mtime);
		u16(o + 24, n.g ?? 0);
		u16(o + 26, nlinks);
		u32(o + 28, nblocks * (BS / 512));
		iblock.forEach((b, k) => u32(o + 40 + k * 4, b));
		if (mode & S_IFREG) u32(o + 108, Math.floor(size / 2 ** 32));
		u16(o + 120, (n.u ?? 0) >>> 16);
		u16(o + 122, (n.g ?? 0) >>> 16);
	};

	// Subdirectory counts, for directories' link counts.
	const subdirs = new Map();
	for (const [, n, p] of inodes) {
		if (n.t !== "d" || p === "") continue;
		const slash = p.lastIndexOf("/");
		const parent = slash < 0 ? "" : p.slice(0, slash);
		subdirs.set(parent, (subdirs.get(parent) ?? 0) + 1);
	}
	const parentIno = (p) => {
		if (p === "") return ROOT;
		const slash = p.lastIndexOf("/");
		return slash < 0 ? ROOT : ino.get(fs.nodes.get(p.slice(0, slash)));
	};

	let done = 0;
	for (const [i, n, p] of inodes) {
		const { data, dir } = need.get(i);
		const [list, iblock, nblocks] = giveBlocks(data);
		if (n.t === "d") {
			dirCount[Math.floor((i - 1) / ipg)]++;
			dir.forEach((entries, bi) => {
				const base = list[bi] * BS;
				entries.forEach(([off, name, len], ei) => {
					const target = name === "." ? i : name === ".." ? parentIno(p) : ino.get(name === "lost+found" && p === "" && hasLost ? lost : fs.nodes.get(childPath(p, name)));
					const t = name === "." || name === ".." ? 2 : FT[(name === "lost+found" && p === "" && hasLost ? lost : fs.nodes.get(childPath(p, name))).t];
					const bytes = enc.encode(name);
					const rec = ei === entries.length - 1 ? BS - off : len;
					u32(base + off, target);
					u16(base + off + 4, rec);
					disk[base + off + 6] = bytes.length;
					disk[base + off + 7] = t;
					disk.set(bytes, base + off + 8);
				});
			});
			writeInode(i, n, S_IFDIR | (n.m & 0o7777), data * BS, iblock, nblocks, 2 + (subdirs.get(p) ?? 0));
		} else if (n.t === "l") {
			const bytes = enc.encode(n.l);
			if (bytes.length < 60) {
				const o = inodeOff(i);
				writeInode(i, n, S_IFLNK | 0o777, bytes.length, new Array(15).fill(0), 0, links.get(i));
				disk.set(bytes, o + 40);
			} else {
				disk.set(bytes, list[0] * BS);
				writeInode(i, n, S_IFLNK | 0o777, bytes.length, iblock, nblocks, links.get(i));
			}
		} else {
			const size = n.s ?? 0;
			if (size) {
				const bytes = await n.read(n.o, size);
				for (let k = 0; k < list.length; k++) {
					const chunk = bytes.subarray(k * BS, (k + 1) * BS);
					disk.set(chunk, list[k] * BS);
				}
			}
			writeInode(i, n, S_IFREG | (n.m & 0o7777), size, iblock, nblocks, links.get(i));
		}
		if (onProgress && ++done % 2000 === 0) onProgress(done, inodes.length);
	}

	// Bitmaps and group descriptors.
	let freeBlocks = 0, freeInodes = 0;
	const gdt = BS; // group descriptors start in block 1
	const inodeUsed = (i) => i <= LOST || i < next;
	for (let g = 0; g < groups; g++) {
		const m = groupMeta(g);
		const start = groupStart(g);
		let fb = 0;
		for (let b = 0; b < BPG; b++) {
			const abs = start + b;
			const isUsed = abs >= blocks || used[abs >> 3] & (1 << (abs & 7));
			if (isUsed) disk[m.blockBitmap * BS + (b >> 3)] |= 1 << (b & 7);
			else fb++;
		}
		let fi = 0;
		for (let k = 0; k < ipg; k++) {
			if (inodeUsed(g * ipg + k + 1)) disk[m.inodeBitmap * BS + (k >> 3)] |= 1 << (k & 7);
			else fi++;
		}
		for (let k = ipg; k < BS * 8; k++) disk[m.inodeBitmap * BS + (k >> 3)] |= 1 << (k & 7);
		freeBlocks += fb;
		freeInodes += fi;
		const d = gdt + g * 32;
		u32(d, m.blockBitmap);
		u32(d + 4, m.inodeBitmap);
		u32(d + 8, m.inodeTable);
		u16(d + 12, fb);
		u16(d + 14, fi);
		u16(d + 16, dirCount[g]);
	}

	// The superblock, and its backups with their own copy of the descriptors.
	const sb = 1024;
	u32(sb, groups * ipg);
	u32(sb + 4, blocks);
	u32(sb + 8, 0);
	u32(sb + 12, freeBlocks);
	u32(sb + 16, freeInodes);
	u32(sb + 20, 0);
	u32(sb + 24, 2);
	u32(sb + 28, 2);
	u32(sb + 32, BPG);
	u32(sb + 36, BPG);
	u32(sb + 40, ipg);
	u32(sb + 44, 0);
	u32(sb + 48, mtime);
	u16(sb + 52, 0);
	u16(sb + 54, 0xffff);
	u16(sb + 56, 0xef53);
	u16(sb + 58, 1);
	u16(sb + 60, 1);
	u32(sb + 64, mtime);
	u32(sb + 76, 1);
	u32(sb + 84, LOST);
	u16(sb + 88, ISZ);
	u32(sb + 96, 0x2); // incompat: filetype
	u32(sb + 100, 0x1 | 0x2); // ro_compat: sparse_super, large_file
	crypto.getRandomValues(disk.subarray(sb + 104, sb + 120));
	disk.set(enc.encode("webrange-image"), sb + 120);
	for (let g = 1; g < groups; g++) {
		if (!hasSuper(g)) continue;
		const at = groupStart(g) * BS;
		disk.copyWithin(at, sb, sb + 1024);
		u16(at + 90, g);
		disk.copyWithin(at + BS, gdt, gdt + gdtBlocks * BS);
	}
	return disk;
}
