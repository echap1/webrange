// A virtual Ethernet switch that joins unkernel guests on one L2 segment.
//
// Each guest's kwnet device is given a SwitchPort as its `net` (unkernel's
// NetDevice interface: `send(frame)` from the guest, `kernel.receiveFrame()`
// to it). The switch learns source MACs and forwards unicast frames to the
// port that owns the destination, floods broadcast/multicast/unknown, and
// never echoes a frame back to its ingress port.
//
// The switch also runs a small DHCP server so the guests' normal boot path
// (udhcpc on eth0) configures them: leases are fixed per MAC from the range
// spec, so every box gets the address the range says it has.
//
// Taps (`switch.tap(fn)`) see every frame that crosses the switch, with the
// ingress port. That is the hook for packet capture / Wireshark later.
//
// Note: kwnet claims checksum offload and TSO, so frames from guests carry
// partial checksums and may be up to 64 KiB. Guests accept them as is
// (kwnet marks received frames CHECKSUM_UNNECESSARY), so VM-to-VM traffic
// works; a capture would show "bad checksum" and jumbo segments until the
// tap path fixes them up.

const BCAST = new Uint8Array([255, 255, 255, 255, 255, 255]);
const DHCP_LEASE_S = 86400;

export const ip4 = (s) => s.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
export const ip4str = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
export const macStr = (m) => [...m].map((b) => b.toString(16).padStart(2, "0")).join(":");
export const parseMac = (s) => Uint8Array.from(s.split(":").map((h) => parseInt(h, 16)));

function sum16(buf, off, len, acc = 0) {
	for (let i = 0; i + 1 < len; i += 2) acc += (buf[off + i] << 8) | buf[off + i + 1];
	if (len & 1) acc += buf[off + len - 1] << 8;
	return acc;
}
const fold = (s) => {
	while (s >>> 16) s = (s & 0xffff) + (s >>> 16);
	return ~s & 0xffff;
};

/** One switch port: the NetDevice handed to a guest kernel. */
export class SwitchPort {
	constructor(sw, name, mac) {
		this.sw = sw;
		this.name = name;
		this.mac = mac;
		this.kernel = null;
		this.stats = { rx: 0, tx: 0 };
	}
	attach(kernel) {
		this.kernel = kernel;
	}
	/** A frame from the guest. */
	send(frame) {
		this.stats.rx++;
		this.sw.ingress(this, frame);
	}
	/** A frame to the guest. */
	deliver(frame) {
		if (!this.kernel) return;
		this.stats.tx++;
		this.kernel.receiveFrame(frame.slice());
	}
	close() {
		this.sw.ports.delete(this);
		this.kernel = null;
	}
}

export class VirtualSwitch {
	/**
	 * @param {object} opts
	 * @param {string} opts.name   network name
	 * @param {string} opts.subnet CIDR, e.g. "10.10.0.0/24"
	 * @param {boolean} [opts.dhcp] serve DHCP (default true)
	 */
	constructor({ name, subnet, dhcp = true }) {
		this.name = name;
		const [net, bits] = subnet.split("/");
		this.prefix = Number(bits ?? 24);
		this.mask = this.prefix === 0 ? 0 : (0xffffffff << (32 - this.prefix)) >>> 0;
		this.net = (ip4(net) & this.mask) >>> 0;
		this.dhcpEnabled = dhcp;
		// The DHCP server's identity: the last usable address of the subnet.
		this.serverIp = ((this.net | ~this.mask) - 1) >>> 0;
		this.serverMac = parseMac("52:55:0a:ff:ff:fe");
		this.ports = new Set();
		this.fdb = new Map(); // mac string -> port
		this.leases = new Map(); // mac string -> ip number
		this.taps = new Set();
	}

	/** Add a port for a guest with `mac`; `ip` (dotted quad) is its fixed DHCP lease. */
	addPort(name, mac, ip) {
		const port = new SwitchPort(this, name, typeof mac === "string" ? parseMac(mac) : mac);
		this.ports.add(port);
		if (ip) this.leases.set(macStr(port.mac), ip4(ip));
		return port;
	}

	/** Watch every frame on the segment: fn(frame, ingressPort | null). Returns an unsubscribe function. */
	tap(fn) {
		this.taps.add(fn);
		return () => this.taps.delete(fn);
	}

	ingress(port, frame) {
		if (frame.length < 14) return;
		for (const t of this.taps) t(frame, port);
		const dst = frame.subarray(0, 6), src = frame.subarray(6, 12);
		if (!(src[0] & 1)) this.fdb.set(macStr(src), port);

		if (this.dhcpEnabled && this.isDhcpRequest(frame)) {
			this.dhcp(frame);
			return;
		}
		if (dst[0] & 1) {
			for (const p of this.ports) if (p !== port) p.deliver(frame);
			return;
		}
		const out = this.fdb.get(macStr(dst));
		if (out) {
			if (out !== port) out.deliver(frame);
			return;
		}
		for (const p of this.ports) if (p !== port) p.deliver(frame); // unknown unicast: flood
	}

	/** A frame from the switch itself (DHCP replies) to one MAC or broadcast. */
	emit(frame) {
		for (const t of this.taps) t(frame, null);
		const dst = frame.subarray(0, 6);
		if (dst[0] & 1) for (const p of this.ports) p.deliver(frame);
		else this.fdb.get(macStr(dst))?.deliver(frame);
	}

	// --- DHCP ------------------------------------------------------------------

	isDhcpRequest(f) {
		// IPv4, UDP, dst port 67
		if (f.length < 42 || f[12] !== 0x08 || f[13] !== 0x00 || f[23] !== 17) return false;
		const l4 = 14 + (f[14] & 15) * 4;
		return ((f[l4 + 2] << 8) | f[l4 + 3]) === 67;
	}

	dhcp(f) {
		const l4 = 14 + (f[14] & 15) * 4;
		const p = f.subarray(l4 + 8);
		if (p.length < 240 || p[0] !== 1) return;
		const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
		if (dv.getUint32(236) !== 0x63825363) return;
		let type = 0;
		for (let i = 240; i < p.length && p[i] !== 255;) {
			if (p[i] === 0) { i++; continue; }
			if (p[i] === 53) type = p[i + 2];
			i += 2 + p[i + 1];
		}
		const reply = { 1: 2, 3: 5, 8: 5 }[type]; // DISCOVER->OFFER, REQUEST->ACK, INFORM->ACK
		if (!reply) return;
		const chaddr = p.slice(28, 34);
		const yiaddr = this.leases.get(macStr(chaddr));
		if (yiaddr === undefined) return; // not a box of this range: no lease
		const b4 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
		const opts = [53, 1, reply, 54, 4, ...b4(this.serverIp)];
		if (type !== 8) opts.push(51, 4, ...b4(DHCP_LEASE_S));
		opts.push(1, 4, ...b4(this.mask), 28, 4, ...b4((this.net | ~this.mask) >>> 0), 255);
		const r = new Uint8Array(240 + opts.length);
		const rv = new DataView(r.buffer);
		r[0] = 2; r[1] = 1; r[2] = 6;
		r.set(p.subarray(4, 8), 4); // xid
		r.set(p.subarray(10, 12), 10); // flags
		r.set(p.subarray(12, 16), 12); // ciaddr
		if (type !== 8) rv.setUint32(16, yiaddr);
		rv.setUint32(20, this.serverIp);
		r.set(p.subarray(28, 44), 28);
		rv.setUint32(236, 0x63825363);
		r.set(opts, 240);
		this.emit(this.udpFrame(BCAST, this.serverIp, 67, 0xffffffff, 68, r));
	}

	udpFrame(dstMac, src, sport, dst, dport, payload) {
		const l4len = 8 + payload.length;
		const f = new Uint8Array(34 + l4len);
		const dv = new DataView(f.buffer);
		f.set(dstMac, 0);
		f.set(this.serverMac, 6);
		f[12] = 0x08;
		f[14] = 0x45;
		dv.setUint16(16, 20 + l4len);
		f[22] = 64; f[23] = 17;
		dv.setUint32(26, src); dv.setUint32(30, dst);
		dv.setUint16(24, fold(sum16(f, 14, 20)));
		dv.setUint16(34, sport); dv.setUint16(36, dport); dv.setUint16(38, l4len);
		f.set(payload, 42);
		const pseudo = (src >>> 16) + (src & 0xffff) + (dst >>> 16) + (dst & 0xffff) + 17 + l4len;
		dv.setUint16(40, fold(sum16(f, 34, l4len, pseudo)) || 0xffff);
		return f;
	}
}
