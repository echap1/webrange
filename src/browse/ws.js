// WebSockets for web browser windows: the framed page's WebSocket (the view
// runtime's stand-in, runtime.js) talks to this over a MessagePort, and
// this speaks RFC 6455 over a TCP connection out of the box (Box.openTcp),
// so the socket, like every request, leaves from the box.
//
// Port messages, page -> here: {t:"send", data: string | ArrayBuffer} {t:"close", code?, reason?}
//                here -> page: {t:"open", protocol, extensions} {t:"message", data} {t:"error"}
//                              {t:"close", code, reason, wasClean}

const enc = new TextEncoder();
const dec = new TextDecoder();
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * @param {{ readable: ReadableStream<Uint8Array>, write(b: Uint8Array): void, close(): void }} conn  a TCP connection (or TLS) to the server
 * @param {MessagePort} port
 * @param {{ url: URL, protocols: string[], origin: string | null, cookie: string, userAgent: string }} opts
 */
export async function runWebSocket(conn, port, { url, protocols, origin, cookie, userAgent }) {
	const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const lines = [
		`GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, "Upgrade: websocket", "Connection: Upgrade",
		`Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13",
	];
	if (origin) lines.push(`Origin: ${origin}`);
	if (protocols.length) lines.push(`Sec-WebSocket-Protocol: ${protocols.join(", ")}`);
	if (cookie) lines.push(`Cookie: ${cookie}`);
	if (userAgent) lines.push(`User-Agent: ${userAgent}`);
	conn.write(enc.encode(lines.join("\r\n") + "\r\n\r\n"));

	const reader = conn.readable.getReader();
	let buf = new Uint8Array(0);
	const more = async () => {
		const { value, done } = await reader.read();
		if (done) return false;
		buf = buf.length ? concat(buf, value) : value;
		return true;
	};
	let state = "connecting";
	const fail = () => {
		if (state === "closed") return;
		const was = state;
		state = "closed";
		conn.close();
		if (was === "connecting" || was === "open") port.postMessage({ t: "error" });
		port.postMessage({ t: "close", code: 1006, reason: "", wasClean: false });
		port.close();
	};

	// The handshake answer.
	let end;
	while ((end = indexOf(buf, [13, 10, 13, 10])) < 0) {
		if (buf.length > 65536 || !(await more().catch(() => false))) return fail();
	}
	const head = dec.decode(buf.subarray(0, end)).split("\r\n");
	buf = buf.slice(end + 4);
	const hdr = (n) => head.slice(1).find((l) => l.toLowerCase().startsWith(`${n}:`))?.slice(n.length + 1).trim();
	const accept = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(key + GUID)))));
	if (!/^HTTP\/1\.1 101\b/.test(head[0]) || hdr("sec-websocket-accept") !== accept) return fail();
	state = "open";
	port.postMessage({ t: "open", protocol: hdr("sec-websocket-protocol") ?? "", extensions: "" });

	const frame = (op, payload) => {
		const n = payload.length;
		const len = n < 126 ? 1 : n < 65536 ? 3 : 9;
		const out = new Uint8Array(1 + len + 4 + n);
		out[0] = 0x80 | op;
		if (n < 126) out[1] = 0x80 | n;
		else if (n < 65536) { out[1] = 0x80 | 126; out[2] = n >> 8; out[3] = n & 255; }
		else { out[1] = 0x80 | 127; new DataView(out.buffer).setBigUint64(2, BigInt(n)); }
		const mask = crypto.getRandomValues(new Uint8Array(4));
		out.set(mask, 1 + len);
		const at = 1 + len + 4;
		for (let i = 0; i < n; i++) out[at + i] = payload[i] ^ mask[i & 3];
		conn.write(out);
	};
	let closeSent = false;
	const sendClose = (code, reason) => {
		if (closeSent) return;
		closeSent = true;
		const r = enc.encode(reason ?? "").subarray(0, 123);
		const p = code ? new Uint8Array(2 + r.length) : new Uint8Array(0);
		if (code) { p[0] = code >> 8; p[1] = code & 255; p.set(r, 2); }
		frame(8, p);
	};
	port.onmessage = ({ data: m }) => {
		if (state !== "open") return;
		if (m.t === "send") frame(typeof m.data === "string" ? 1 : 2, typeof m.data === "string" ? enc.encode(m.data) : new Uint8Array(m.data));
		else if (m.t === "close") {
			state = "closing";
			sendClose(m.code ?? 1000, m.reason);
			setTimeout(() => finish(m.code ?? 1005, m.reason ?? "", true), 5000); // the server should answer sooner
		}
	};
	const finish = (code, reason, clean) => {
		if (state === "closed") return;
		state = "closed";
		conn.close();
		port.postMessage({ t: "close", code, reason, wasClean: clean });
		port.close();
	};

	// Frames from the server.
	let parts = [], partOp = 0;
	for (;;) {
		while (buf.length < 2) if (!(await more().catch(() => false))) return state === "closed" ? undefined : finish(1006, "", false);
		const op = buf[0] & 15, fin = buf[0] & 0x80, masked = buf[1] & 0x80;
		let n = buf[1] & 127, off = 2;
		if (n === 126) { while (buf.length < 4) if (!(await more().catch(() => false))) return finish(1006, "", false); n = (buf[2] << 8) | buf[3]; off = 4; }
		else if (n === 127) { while (buf.length < 10) if (!(await more().catch(() => false))) return finish(1006, "", false); n = Number(new DataView(buf.buffer, buf.byteOffset).getBigUint64(2)); off = 10; }
		if (masked) off += 4;
		if (n > 64 << 20) return fail();
		while (buf.length < off + n) if (!(await more().catch(() => false))) return finish(1006, "", false);
		let payload = buf.slice(off, off + n);
		if (masked) { const k = buf.subarray(off - 4, off); for (let i = 0; i < n; i++) payload[i] ^= k[i & 3]; }
		buf = buf.slice(off + n);
		if (op === 9) { frame(10, payload); continue; } // ping
		if (op === 10) continue; // pong
		if (op === 8) {
			const code = payload.length >= 2 ? (payload[0] << 8) | payload[1] : 1005;
			const reason = payload.length > 2 ? dec.decode(payload.subarray(2)) : "";
			sendClose(code === 1005 ? 1000 : code, "");
			return finish(code, reason, true);
		}
		if (op === 1 || op === 2) { parts = [payload]; partOp = op; }
		else if (op === 0) parts.push(payload);
		else return fail();
		if (!fin) continue;
		const whole = parts.length === 1 ? parts[0] : parts.reduce(concat);
		parts = [];
		if (state === "open") {
			if (partOp === 1) port.postMessage({ t: "message", data: dec.decode(whole) });
			else port.postMessage({ t: "message", data: whole.buffer }, [whole.buffer]);
		}
	}
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

function indexOf(hay, needle) {
	outer: for (let i = 0; i + needle.length <= hay.length; i++) {
		for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
		return i;
	}
	return -1;
}
