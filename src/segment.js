// TCP segmentation in software, for frames going into a router box's eth0.
//
// kwnet senders hand the bridge TSO frames of up to 64 KiB with a partial
// TCP checksum, and kwnet receivers take them whole. That is fine for a box
// that is the frame's destination, but a box that forwards it would have to
// send a 64 KiB packet out of a 1500-byte link: Linux drops it and answers
// "fragmentation needed", which stalls TCP through routers. So a router's
// eth0 gets what a real NIC would deliver: MTU-sized segments, each with
// full IP and TCP checksums. (eth1+ need none of this: tapvsock hands big
// frames to the TAP as GSO, which the kernel segments itself.)

const ETH = 14;

function sum16(b, off, len, s = 0) {
	const end = off + (len & ~1);
	for (let i = off; i < end; i += 2) s += (b[i] << 8) | b[i + 1];
	if (len & 1) s += b[off + len - 1] << 8;
	return s;
}

function fold(s) {
	while (s > 0xffff) s = (s & 0xffff) + Math.floor(s / 0x10000);
	return s;
}

/**
 * `frame` split into frames of at most `mtu` bytes of IP, or null when it
 * needs no splitting (not TCP, or small enough).
 * @param {Uint8Array} frame
 * @param {number} [mtu]
 * @returns {Uint8Array[] | null}
 */
export function segmentTcp(frame, mtu = 1500) {
	if (frame.length <= ETH + mtu) return null;
	const type = (frame[12] << 8) | frame[13];
	let v4, ihl, ipLen;
	if (type === 0x0800) {
		v4 = true;
		ihl = (frame[ETH] & 15) * 4;
		if (frame[ETH + 9] !== 6) return null;
		ipLen = (frame[ETH + 2] << 8) | frame[ETH + 3];
		// TSO frames from Linux may carry 0 here past 64 KiB; trust the frame then.
		if (!ipLen || ipLen > frame.length - ETH) ipLen = frame.length - ETH;
	} else if (type === 0x86dd) {
		v4 = false;
		ihl = 40;
		if (frame[ETH + 6] !== 6) return null;
		ipLen = 40 + ((frame[ETH + 4] << 8) | frame[ETH + 5]);
		if (ipLen > frame.length - ETH) ipLen = frame.length - ETH;
	} else return null;
	const l4 = ETH + ihl;
	const thl = (frame[l4 + 12] >> 4) * 4;
	const data = l4 + thl;
	const end = ETH + ipLen;
	const mss = mtu - ihl - thl;
	if (thl < 20 || mss <= 0 || data > end) return null;

	const seq0 = ((frame[l4 + 4] << 24) | (frame[l4 + 5] << 16) | (frame[l4 + 6] << 8) | frame[l4 + 7]) >>> 0;
	const flags = frame[l4 + 13];
	const id0 = v4 ? (frame[ETH + 4] << 8) | frame[ETH + 5] : 0;
	const out = [];
	for (let off = data, i = 0; off < end; off += mss, i++) {
		const n = Math.min(mss, end - off);
		const seg = new Uint8Array(data + n);
		seg.set(frame.subarray(0, data));
		seg.set(frame.subarray(off, off + n), data);
		const last = off + n >= end;
		// FIN and PSH only on the last segment, CWR only on the first.
		seg[l4 + 13] = flags & ~(last ? 0 : 0x09) & ~(i ? 0x80 : 0);
		const seq = (seq0 + (off - data)) >>> 0;
		seg[l4 + 4] = seq >>> 24; seg[l4 + 5] = seq >>> 16; seg[l4 + 6] = seq >>> 8; seg[l4 + 7] = seq;
		const segIp = ihl + thl + n;
		let ps;
		if (v4) {
			seg[ETH + 2] = segIp >> 8; seg[ETH + 3] = segIp;
			const id = (id0 + i) & 0xffff;
			seg[ETH + 4] = id >> 8; seg[ETH + 5] = id;
			seg[ETH + 10] = seg[ETH + 11] = 0;
			const c = ~fold(sum16(seg, ETH, ihl)) & 0xffff;
			seg[ETH + 10] = c >> 8; seg[ETH + 11] = c;
			ps = sum16(seg, ETH + 12, 8);
		} else {
			const pl = segIp - 40;
			seg[ETH + 4] = pl >> 8; seg[ETH + 5] = pl;
			ps = sum16(seg, ETH + 8, 32);
		}
		const l4len = thl + n;
		seg[l4 + 16] = seg[l4 + 17] = 0;
		const c = ~fold(sum16(seg, l4, l4len, ps + 6 + l4len)) & 0xffff;
		seg[l4 + 16] = c >> 8; seg[l4 + 17] = c;
		out.push(seg);
	}
	return out;
}

/**
 * `frame` with a TCP or UDP checksum the sender left partial (checksum
 * offload: the field holds only the pseudo-header sum) finished in place,
 * as tapvsock's finish_partial does for eth1+. kwnet senders leave them,
 * and a card that doesn't offload checksums (QEMU's virtio-net on a socket
 * netdev, amd64 boxes) would drop them. Valid checksums, and ones that are
 * neither valid nor partial, are left alone.
 * @param {Uint8Array} f
 * @returns {Uint8Array} the same frame
 */
export function finishPartial(f) {
	if (f.length < ETH + 20) return f;
	const type = (f[12] << 8) | f[13];
	let l4, l4len, proto, ps;
	if (type === 0x0800) {
		const ihl = (f[ETH] & 15) * 4;
		const tot = (f[ETH + 2] << 8) | f[ETH + 3];
		if (ihl < 20 || tot < ihl || ETH + tot > f.length) return f;
		if ((f[ETH + 6] & 0x3f) || f[ETH + 7]) return f; // a fragment
		proto = f[ETH + 9];
		l4 = ETH + ihl;
		l4len = tot - ihl;
		ps = sum16(f, ETH + 12, 8);
	} else if (type === 0x86dd) {
		const plen = (f[ETH + 4] << 8) | f[ETH + 5];
		if (ETH + 40 + plen > f.length) return f;
		proto = f[ETH + 6];
		l4 = ETH + 40;
		l4len = plen;
		ps = sum16(f, ETH + 8, 32);
	} else return f;
	let off;
	if (proto === 6 && l4len >= 20) off = 16;
	else if (proto === 17 && l4len >= 8) off = 6;
	else return f;
	const c = l4 + off;
	if (proto === 17 && !f[c] && !f[c + 1]) return f; // UDP without a checksum
	ps += proto + l4len;
	if (fold(sum16(f, l4, l4len, ps)) === 0xffff) return f; // already valid
	const field = (f[c] << 8) | f[c + 1], partial = fold(ps);
	if (field !== partial && !(field === 0 && partial === 0xffff) && !(field === 0xffff && partial === 0)) return f;
	f[c] = f[c + 1] = 0;
	let full = ~fold(sum16(f, l4, l4len, ps)) & 0xffff;
	if (proto === 17 && !full) full = 0xffff;
	f[c] = full >> 8;
	f[c + 1] = full & 255;
	return f;
}
