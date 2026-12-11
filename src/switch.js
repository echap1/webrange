// A virtual LAN for one range network, built on tcpip.js (lwIP in wasm):
// every box's kwnet NIC is a tap interface on one tcpip.js bridge, which
// learns MACs and forwards frames between them. The bridge itself has an
// address (the last usable one of the subnet) and serves DHCP from it with
// @tcpip/dhcp, so the guests' normal boot (udhcpc on eth0) configures
// them. Leases are fixed per box MAC from the range spec.
//
// Each switch port is the NetDevice-shaped object a box's kernel (or the
// worker relay in remote-vm.js) talks to: `send(frame)` from the guest,
// `attach({ receiveFrame })` for frames to the guest.
//
// `switch.tap(fn)` sees every frame on the segment once: those the guests
// send, and those the bridge itself sends (DHCP). That is the hook for
// packet capture / Wireshark later.
//
// Note: kwnet claims checksum offload and TSO, so guest frames carry
// partial checksums and may be up to 64 KiB. The bridge forwards them
// as they are and the receiving guest accepts them (kwnet marks received
// frames CHECKSUM_UNNECESSARY); a capture will need them fixed up.

import { createDhcp, createStack } from "../vendor/deps/dist/deps.mjs";

export const ip4 = (s) => s.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
export const ip4str = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
export const macStr = (m) => [...m].map((b) => b.toString(16).padStart(2, "0")).join(":");

const LEASE_FOREVER = 1e15; // ms since epoch, far beyond any session

/**
 * lwIP bridges take at most this many ports, and only when the bridge is
 * made. A switch makes a few spare ones too (up to SPARE_PORTS), so a box
 * added to the running range can plug into its network without a new
 * bridge (and without restarting every box on it).
 */
export const MAX_PORTS = 31;
const SPARE_PORTS = 6;

/** One bridge port: frames between a box's NIC and a tcpip.js tap interface. */
export class SwitchPort {
	constructor(sw, name, mac, tap) {
		this.sw = sw;
		this.name = name;
		this.mac = mac;
		this.tap = tap;
		this.kernel = null;
		this.stats = { rx: 0, tx: 0 };
		this.writer = tap.writable.getWriter();
		this.pump();
	}
	attach(kernel) {
		this.kernel = kernel;
	}
	/** A frame from the guest into the bridge. */
	send(frame) {
		this.stats.rx++;
		for (const t of this.sw.taps) t(frame, this);
		// Host LAN traffic (hostnet.js) leaves here instead of reaching the bridge.
		if (this.sw.hostNet?.take(this.sw, this, frame)) return;
		this.writer.write(frame).catch(() => {});
	}
	/** A frame to the guest from the page itself, as if from the bridge (hostnet.js). */
	deliver(frame) {
		for (const t of this.sw.taps) t(frame, null);
		if (!this.kernel) return;
		this.stats.tx++;
		this.kernel.receiveFrame(frame);
	}
	/** Frames from the bridge to the guest. */
	async pump() {
		for await (const frame of this.tap) {
			// The bridge's own frames reach the taps once (a broadcast leaves every port).
			if (this.sw.fromBridge(frame) && (!(frame[0] & 1) || this === this.sw.ports.values().next().value))
				for (const t of this.sw.taps) t(frame, null);
			if (!this.kernel) continue;
			this.stats.tx++;
			this.kernel.receiveFrame(frame);
		}
	}
}

export class VirtualSwitch {
	/** Create and start the LAN for a range network `{ name, subnet }`. */
	static async create({ name, subnet }) {
		const sw = new VirtualSwitch(name, subnet);
		await sw.start();
		return sw;
	}

	constructor(name, subnet) {
		this.name = name;
		const [net, bits] = subnet.split("/");
		this.prefix = Number(bits ?? 24);
		this.mask = this.prefix === 0 ? 0 : (0xffffffff << (32 - this.prefix)) >>> 0;
		this.net = (ip4(net) & this.mask) >>> 0;
		this.bridgeIp = ip4str(((this.net | ~this.mask) - 1) >>> 0);
		this.ports = new Set();
		this.taps = new Set();
		this.fixedLeases = [];
		/** The range's host LAN gateway (hostnet.js), when the config maps one in. */
		this.hostNet = null;
	}

	async start() {
		this.stack = await createStack();
		this.dhcpTransport = await createDhcp(this.stack.udp);
	}

	/**
	 * Add a port for a box's NIC. The bridge is built on the first call after
	 * all ports are known (lwIP bridges take their ports at creation), so call
	 * addPort for every box, then `await sw.ready()`.
	 */
	async addPort(name, mac, ip) {
		const tap = await this.stack.interfaces.createTap();
		const port = new SwitchPort(this, name, mac, tap);
		this.ports.add(port);
		if (ip) this.fixedLeases.push({ mac: mac.toLowerCase(), ip });
		return port;
	}

	/** Bridge the ports together (with spares, see MAX_PORTS) and start DHCP. */
	async ready() {
		/** Ports no box uses: taken by boxes that come later (takePort), given back by boxes that go (releasePort). */
		this.spares = [];
		for (let i = 0, n = Math.min(SPARE_PORTS, MAX_PORTS - this.ports.size); i < n; i++) {
			const tap = await this.stack.interfaces.createTap();
			const port = new SwitchPort(this, null, null, tap);
			this.spares.push(port);
		}
		this.bridge = await this.stack.interfaces.createBridge({
			ports: [...this.ports, ...this.spares].map((p) => p.tap),
			ip: `${this.bridgeIp}/${this.prefix}`,
		});
		this.bridgeMac = this.bridge.mac.toLowerCase();
		this.bridgeMacBytes = Uint8Array.from(this.bridgeMac.split(":"), (x) => parseInt(x, 16));
		const usable = [((this.net + 1) >>> 0), (((this.net | ~this.mask) - 2) >>> 0)];
		this.dhcp = await this.dhcpTransport.serve({
			leaseRange: { start: ip4str(usable[0]), end: ip4str(usable[1]) },
			serverIdentifier: this.bridgeIp,
			netmask: ip4str(this.mask),
			router: this.bridgeIp,
		});
		// Every box keeps the address the range spec gives it.
		for (const l of this.fixedLeases) this.dhcp.leases.set(l.mac, { ...l, expiresAt: LEASE_FOREVER });
	}

	/** How many more boxes' NICs can plug in once the bridge is up (takePort). */
	get free() {
		return this.spares?.length ?? Infinity;
	}

	/**
	 * A port for a NIC: a new one before the bridge is up (addPort), a spare
	 * one after (a box added to the running range). Throws when none is left.
	 */
	async port(name, mac, ip) {
		if (!this.bridge) return this.addPort(name, mac, ip);
		const port = this.spares?.shift();
		if (!port) throw new Error(`network ${this.name} has no free switch port left (a restart of the range makes more)`);
		port.name = name;
		port.mac = mac;
		port.stats = { rx: 0, tx: 0 };
		this.ports.add(port);
		if (ip) {
			const l = { mac: mac.toLowerCase(), ip };
			this.fixedLeases.push(l);
			this.dhcp?.leases.set(l.mac, { ...l, expiresAt: LEASE_FOREVER });
		}
		return port;
	}

	/** A box went: its port goes back to the spares (its frames go nowhere until another box takes it). */
	releasePort(port) {
		if (!this.ports.delete(port)) return;
		port.kernel = null;
		if (port.mac) {
			const mac = port.mac.toLowerCase();
			this.fixedLeases = this.fixedLeases.filter((l) => l.mac !== mac);
			this.dhcp?.leases.delete(mac);
		}
		port.name = null;
		port.mac = null;
		if (this.bridge) this.spares.push(port);
	}

	/** Watch every frame on the segment: fn(frame, ingressPort | null for the bridge's own). Returns an unsubscribe function. */
	tap(fn) {
		this.taps.add(fn);
		return () => this.taps.delete(fn);
	}

	/** Whether a frame was sent by the bridge itself (not forwarded from a box). */
	fromBridge(frame) {
		return this.bridgeMac !== undefined && macStr(frame.subarray(6, 12)) === this.bridgeMac;
	}
}
