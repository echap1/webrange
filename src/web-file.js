// `files:` entries with url: (range.js): the page downloads them when a
// box boots, so big files stay out of the range link. Each address is
// fetched once per page (a restart reuses the bytes). Direct first, as
// any page fetch (the server must send CORS headers, as GitHub's raw
// files and release downloads do); a host the site's proxy relays
// (registry-proxy.mjs: GitHub's) is tried through it when the direct
// request can't be made.

import { registryProxy } from "./oci.js";

const cache = new Map();

/** The bytes at `url` (http or https), as a Uint8Array. */
export function fetchFileUrl(url) {
	let p = cache.get(url);
	if (!p) {
		p = download(url);
		cache.set(url, p);
		p.catch(() => cache.delete(url));
	}
	return p;
}

async function download(url) {
	const get = async (u) => {
		const res = await fetch(u, { credentials: "omit" });
		if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
		return new Uint8Array(await res.arrayBuffer());
	};
	try {
		return await get(url);
	} catch (e) {
		const proxy = url.startsWith("https://") && registryProxy();
		if (proxy && e instanceof TypeError) {
			try {
				return await get(`${proxy}${url.slice(8)}`);
			} catch {}
		}
		throw new Error(e instanceof TypeError
			? `can't download ${url}: the server doesn't allow this page to fetch it (no CORS headers) or can't be reached`
			: `can't download ${url}: ${e.message}`);
	}
}

/** `files` with each url: entry's bytes fetched (as `bytes`, which fileBytes() takes); the others as they are. */
export function withUrlBytes(files) {
	return Promise.all(files.map(async (f) => (f.url == null ? f : { ...f, bytes: await fetchFileUrl(String(f.url)) })));
}
