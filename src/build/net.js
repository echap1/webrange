// The builder box's network (builder.js): RUN steps download things, so
// the box that runs them is on a switch of its own whose bridge is a NAT
// router to the internet, through the site's build egress
// (scripts/egress.mjs, named by <meta name="webrange-build-egress">). It
// is hostnet.js's gateway (a small TCP of our own, each connection a
// stream over one WebSocket), with two changes:
//
// - DNS is answered here: every name gets a placeholder address from
//   198.18.0.0/15 (the benchmarking range, never on the internet), and a
//   connection to one goes out as a connection to the *name*. The egress
//   resolves it, or hands it to an HTTP proxy as is, so a build works
//   where the server itself can only reach the internet through a proxy.
// - Everything outside the build network goes to the egress; it refuses
//   private addresses, so a build can't reach the server's own LAN.
//
// TCP only: no UDP or ping out (DNS is the one UDP service, answered here).

import { VirtualSwitch, ip4, ip4str } from "../switch.js";
import { HelperLink, HostNet } from "../hostnet.js";

export const BUILD_SUBNET = "10.255.255.0/24";
export const BUILDER_IP = "10.255.255.10";
const FAKE_BASE = ip4("198.18.0.0"), FAKE_MASK = 0xfffe0000;
const ETH = 14;

/** The site's build egress as a ws(s):// URL, or "" if the page names none. */
export function buildEgress() {
	const meta = globalThis.document?.querySelector('meta[name="webrange-build-egress"]')?.content?.trim();
	if (!meta) return "";
	const u = new URL(meta, location.href);
	u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
	return u.href;
}

class BuildGateway extends HostNet {
	constructor(egress, onChange) {
		// A link of its own to the egress (a range's HostNet shares the range's helper link instead).
		const helper = new HelperLink(egress || "ws://0.0.0.0:9/no-egress");
		if (!egress) helper.stop();
		super({
			spec: {
				networks: [{ name: "build", subnet: BUILD_SUBNET }],
				boxes: [{ name: "builder", nics: [{ net: "build", ip: BUILDER_IP }], hostLan: ["0.0.0.0/0"] }],
			},
			helper,
		}, onChange);
		/** name -> placeholder address, and back */
		this.byName = new Map();
		this.byIp = new Map();
		this.next = 1;
	}

	hostOf(ip) {
		return this.byIp.get(ip) ?? null;
	}

	/** The placeholder address for a name (the same one each time). */
	addressOf(name) {
		let ip = this.byName.get(name);
		if (ip == null) {
			ip = (FAKE_BASE + (this.next++ % 0x1fffe)) >>> 0;
			const old = this.byIp.get(ip);
			if (old) this.byName.delete(old);
			this.byName.set(name, ip);
			this.byIp.set(ip, name);
		}
		return ip;
	}

	take(sw, port, f) {
		if (f.length >= ETH + 28 && f[12] === 0x08 && f[13] === 0x00 && f[ETH + 9] === 17 && sw.bridgeMacBytes) {
			const ihl = (f[ETH] & 15) * 4, l4 = ETH + ihl;
			const dst = ((f[ETH + 16] << 24) | (f[ETH + 17] << 16) | (f[ETH + 18] << 8) | f[ETH + 19]) >>> 0;
			if (dst === ip4(sw.bridgeIp) && ((f[l4 + 2] << 8) | f[l4 + 3]) === 53) {
				this.dns(sw, port, f, l4, dst);
				return true;
			}
		}
		// Placeholder addresses that were never handed out (or anything, with no egress): unreachable.
		return super.take(sw, port, f);
	}

	/** Answer a DNS query: A records get a placeholder address, every other type no records. */
	dns(sw, port, f, l4, dst) {
		const end = ETH + ((f[ETH + 2] << 8) | f[ETH + 3]);
		const q = f.subarray(l4 + 8, Math.min(end, f.length));
		if (q.length < 17 || ((q[4] << 8) | q[5]) !== 1) return;
		const labels = [];
		let i = 12;
		for (; i < q.length && q[i]; i += q[i] + 1) {
			if (q[i] & 0xc0) return;
			labels.push(new TextDecoder().decode(q.subarray(i + 1, i + 1 + q[i])));
		}
		const qEnd = i + 5;
		if (qEnd > q.length) return;
		const qtype = (q[i + 1] << 8) | q[i + 2];
		const name = labels.join(".").toLowerCase();
		const answer = qtype === 1 && name && this.link.up;
		const nx = !name || !this.link.up;
		const len = qEnd + (answer ? 16 : 0);
		const r = new Uint8Array(len);
		r.set(q.subarray(0, qEnd));
		r[2] = 0x81 | (q[2] & 0x01); r[3] = nx ? 0x83 : 0x80; // QR, RD copied, RA; NXDOMAIN with no egress
		r[6] = 0; r[7] = answer ? 1 : 0;
		r[8] = r[9] = r[10] = r[11] = 0;
		if (answer) {
			const ip = this.addressOf(name);
			r.set([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255], qEnd);
		}
		const sport = (f[l4] << 8) | f[l4 + 1];
		const p = { sw, port, src: ((f[ETH + 12] << 24) | (f[ETH + 13] << 16) | (f[ETH + 14] << 8) | f[ETH + 15]) >>> 0, dst, boxMac: f.slice(6, 12) };
		this.toBox(p, 17, 8 + r.length, (o, at) => {
			o[at] = 0; o[at + 1] = 53; o[at + 2] = sport >> 8; o[at + 3] = sport;
			o[at + 4] = (8 + r.length) >> 8; o[at + 5] = 8 + r.length;
			o.set(r, at + 8);
		});
	}

	allowedFor(sw, port, dst) {
		if (this.inRange(dst)) return false;
		// Placeholders the gateway never handed out lead nowhere.
		if (((dst & FAKE_MASK) >>> 0) === FAKE_BASE && !this.byIp.has(dst)) return false;
		return true;
	}
}

/** The builder's switch and gateway. */
export class BuildNet {
	static async create(egress = buildEgress()) {
		const n = new BuildNet();
		n.egress = egress;
		n.switch = await VirtualSwitch.create({ name: "build", subnet: BUILD_SUBNET });
		n.gateway = new BuildGateway(egress);
		n.switch.hostNet = n.gateway;
		return n;
	}

	get bridgeIp() {
		return this.switch.bridgeIp;
	}

	/** Whether the egress answered (builds can still run steps that need no network without it). */
	get online() {
		return this.gateway.link.up;
	}

	stop() {
		this.gateway.stop();
		this.gateway.link.stop();
	}
}

export { ip4str };
