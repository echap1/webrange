// A small HTTP/1.1 client over a byte stream: one request per connection
// (Connection: close). The connection is a TCP connection out of a box
// (Box.openTcp), so the request leaves from the box's own network stack.
//
// The response body is streamed: chunked transfer coding is undone, and
// gzip/deflate content coding is decoded (the page hands bodies to the
// browser as they are, and a service worker's responses are never decoded
// by it), so the result can be a plain Response.

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Request headers we set ourselves or that mean nothing past the browser. */
const DROP_REQUEST = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "upgrade",
	"content-length", "accept-encoding"]);

/** Buffered reads from a ReadableStream<Uint8Array>. */
class Reader {
	constructor(readable) {
		this.r = readable.getReader();
		this.buf = new Uint8Array(0);
		this.eof = false;
	}
	async fill() {
		if (this.eof) return false;
		const { value, done } = await this.r.read();
		if (done) return !(this.eof = true);
		this.buf = this.buf.length ? concat(this.buf, value) : value;
		return true;
	}
	/** Bytes up to and including `delim` (or null at EOF first). */
	async until(delim, max = 1 << 20) {
		for (;;) {
			const at = indexOf(this.buf, delim);
			if (at >= 0) return this.take(at + delim.length);
			if (this.buf.length > max) throw new Error("HTTP header too long");
			if (!(await this.fill())) return null;
		}
	}
	take(n) {
		const out = this.buf.subarray(0, n);
		this.buf = this.buf.subarray(n);
		return out;
	}
	/** Up to `n` bytes (fewer at EOF, empty once it's over). */
	async some(n) {
		if (!this.buf.length && !(await this.fill())) return new Uint8Array(0);
		return this.take(Math.min(n, this.buf.length)).slice();
	}
	cancel() {
		this.r.cancel().catch(() => {});
	}
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}

function indexOf(hay, needle) {
	const first = needle[0];
	for (let i = hay.indexOf(first); i >= 0 && i + needle.length <= hay.length; i = hay.indexOf(first, i + 1)) {
		let j = 1;
		while (j < needle.length && hay[i + j] === needle[j]) j++;
		if (j === needle.length) return i;
	}
	return -1;
}

const CRLF = enc.encode("\r\n");
const CRLF2 = enc.encode("\r\n\r\n");

/**
 * Send one request and read the response head.
 * @param {{ readable: ReadableStream<Uint8Array>, write(b: Uint8Array): void, shut(): void, close(): void }} conn
 * @param {{ method: string, url: URL, headers: [string, string][], body?: Uint8Array | null }} req
 * @returns {Promise<{ status: number, statusText: string, headers: [string, string][], body: ReadableStream<Uint8Array> }>}
 */
export async function request(conn, { method, url, headers, body }) {
	const lines = [`${method} ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`];
	for (const [k, v] of headers) if (!DROP_REQUEST.has(k.toLowerCase())) lines.push(`${k}: ${v}`);
	lines.push("Accept-Encoding: gzip, deflate", "Connection: close");
	if (body?.length || !["GET", "HEAD", "OPTIONS"].includes(method)) lines.push(`Content-Length: ${body?.length ?? 0}`);
	conn.write(enc.encode(lines.join("\r\n") + "\r\n\r\n"));
	if (body?.length) for (let i = 0; i < body.length; i += 65536) conn.write(body.subarray(i, i + 65536));

	const r = new Reader(conn.readable);
	let status, statusText, hdrs;
	do {
		const head = await r.until(CRLF2);
		if (!head) throw new Error(r.buf.length ? "the server's answer is not HTTP" : "the server closed the connection without answering");
		const text = dec.decode(head).split("\r\n").filter(Boolean);
		const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(text[0] ?? "");
		if (!m) throw new Error(`the server's answer is not HTTP: ${JSON.stringify((text[0] ?? "").slice(0, 80))}`);
		status = Number(m[1]);
		statusText = m[2];
		hdrs = [];
		for (const l of text.slice(1)) {
			const c = l.indexOf(":");
			if (c > 0) hdrs.push([l.slice(0, c).trim(), l.slice(c + 1).trim()]);
		}
	} while (status >= 100 && status < 200 && status !== 101); // 100 Continue, 103 Early Hints

	const get = (name) => hdrs.find(([k]) => k.toLowerCase() === name)?.[1];
	const noBody = method === "HEAD" || status === 204 || status === 304;
	const chunked = /chunked/i.test(get("transfer-encoding") ?? "");
	const length = get("content-length") != null && !chunked ? Number(get("content-length")) : null;
	let left = length;
	let chunk = 0; // bytes left in the current chunk
	let done = false;
	let raw = new ReadableStream({
		async pull(ctl) {
			try {
				if (noBody || done || left === 0) return finish(ctl);
				if (!chunked) {
					const b = await r.some(left ?? 65536);
					if (!b.length) return finish(ctl); // EOF ends a body without a length
					if (left != null) left -= b.length;
					return ctl.enqueue(b);
				}
				if (!chunk) {
					const line = await r.until(CRLF, 4096);
					if (!line) return finish(ctl);
					const size = parseInt(dec.decode(line), 16);
					if (Number.isNaN(size)) throw new Error("bad chunk size");
					if (size === 0) {
						// Trailers, then the end.
						while ((await r.until(CRLF, 65536))?.length > 2);
						return finish(ctl);
					}
					chunk = size;
				}
				const b = await r.some(chunk);
				if (!b.length) return finish(ctl);
				chunk -= b.length;
				if (!chunk) await r.until(CRLF, 2);
				ctl.enqueue(b);
			} catch (e) {
				conn.close();
				ctl.error(e);
			}
		},
		cancel() {
			r.cancel();
			conn.close();
		},
	});
	function finish(ctl) {
		done = true;
		ctl.close();
		conn.close();
	}

	// Hop-by-hop and framing headers describe the connection, not the Response we make.
	const coding = (get("content-encoding") ?? "").toLowerCase().trim();
	const decode = coding === "gzip" || coding === "x-gzip" ? "gzip" : coding === "deflate" ? "deflate" : null;
	if (decode && !noBody) raw = raw.pipeThrough(new DecompressionStream(decode));
	const drop = new Set(["connection", "keep-alive", "transfer-encoding", "trailer", "upgrade", "proxy-connection",
		...(decode ? ["content-encoding", "content-length"] : [])]);
	return { status, statusText, headers: hdrs.filter(([k]) => !drop.has(k.toLowerCase())), body: raw };
}
