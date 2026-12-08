// Absolute URLs in HTML and CSS, rewritten into the view (classic script:
// sw.js loads it with importScripts).
//
// A page in a range names its own and other boxes' pages by address:
// <img src="http://10.10.0.20/logo.png">, url(http://target/bg.png). The
// service worker sees those requests and maps them anyway, but where
// WebRange itself is served over HTTPS the browser blocks http:// images,
// scripts and styles as mixed content before they ever reach the worker.
// So the worker rewrites absolute http(s)://, ws(s):// and //host URLs in
// URL attributes, srcset, style attributes, <style> blocks and CSS files
// into view URLs, which are on the view origin. Text and scripts are left
// alone (the view runtime maps script requests: fetch, XHR, EventSource,
// element properties).
//
// Works on bytes read as Latin-1, so any ASCII-compatible charset passes
// through unchanged; tags split across chunks wait for the next chunk.

/* exported htmlRewriter, cssRewriter, rewriteCss */

const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "data", "background", "cite", "ping", "longdesc",
	"manifest", "icon", "codebase", "archive", "lowsrc", "dynsrc", "xlink:href", "imagesrcset", "srcset"]);

/** `toView(absoluteUrl)` -> a view URL or null. */
function mapAbs(u, toView) {
	const t = u.trim();
	if (!/^(https?:|wss?:)?\/\//i.test(t)) return u;
	let abs = t.startsWith("//") ? `http:${t}` : t;
	const v = toView(abs);
	return v ?? u;
}

function rewriteCss(css, toView) {
	return css
		.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (m, q, u) => `url(${q}${mapAbs(u, toView)}${q})`)
		.replace(/@import\s+(["'])([^"']*)\1/gi, (m, q, u) => `@import ${q}${mapAbs(u, toView)}${q}`);
}

function rewriteSrcset(v, toView) {
	return v.split(",").map((part) => {
		const m = /^(\s*)(\S+)(.*)$/s.exec(part);
		return m ? m[1] + mapAbs(m[2], toView) + m[3] : part;
	}).join(",");
}

const ATTR = /([^\s"'<>\/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+)/g;

/** One start tag's text (`<name ...>`), its URL attributes rewritten. */
function rewriteTag(tag, toView) {
	return tag.replace(ATTR, (m, name, eq, raw) => {
		const key = name.toLowerCase();
		const isStyle = key === "style";
		if (!URL_ATTRS.has(key) && !isStyle) return m;
		const q = raw[0] === '"' || raw[0] === "'" ? raw[0] : "";
		const v = q ? raw.slice(1, -1) : raw;
		// Entities are rare in URLs; decode just &amp; so the mapping sees the real URL.
		const real = v.replace(/&amp;/g, "&");
		let out = isStyle ? rewriteCss(real, toView) : key.endsWith("srcset") ? rewriteSrcset(real, toView) : mapAbs(real, toView);
		if (out === real) return m;
		out = out.replace(/&/g, "&amp;");
		if (q) out = out.replace(new RegExp(q, "g"), q === '"' ? "&quot;" : "&#39;");
		return `${name}${eq}${q || '"'}${out}${q || '"'}`;
	});
}

/** A streaming HTML rewriter (Uint8Array in, Uint8Array out). */
function htmlRewriter(toView) {
	let pending = "";
	let raw = null; // inside <script> / <style> / <textarea> ...: its end tag
	const latin1 = (b) => {
		let s = "";
		for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
		return s;
	};
	const bytes = (s) => {
		const out = new Uint8Array(s.length);
		for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
		return out;
	};
	/** Rewrite as much of `s` as is complete; returns [done, rest]. */
	const step = (s, final) => {
		let out = "", i = 0;
		while (i < s.length) {
			if (raw) {
				const at = s.toLowerCase().indexOf(raw.end, i);
				const stop = at < 0 ? (final ? s.length : Math.max(i, s.length - raw.end.length)) : at;
				const text = s.slice(i, stop);
				out += raw.style ? rewriteCss(text, toView) : text; // (a style block split mid-url is rare)
				i = stop;
				if (at < 0) break;
				raw = null;
				continue;
			}
			const lt = s.indexOf("<", i);
			if (lt < 0) { out += s.slice(i); i = s.length; break; }
			out += s.slice(i, lt);
			i = lt;
			if (s.startsWith("<!--", i)) {
				const end = s.indexOf("-->", i + 4);
				if (end < 0) break;
				out += s.slice(i, end + 3);
				i = end + 3;
				continue;
			}
			// The tag's end, skipping quoted attribute values.
			let j = i + 1, q = "";
			for (; j < s.length; j++) {
				const c = s[j];
				if (q) { if (c === q) q = ""; }
				else if (c === '"' || c === "'") q = c;
				else if (c === ">") break;
			}
			if (j >= s.length) break; // incomplete: wait
			const tag = s.slice(i, j + 1);
			const m = /^<([a-zA-Z][^\s\/>]*)/.exec(tag);
			if (m) {
				out += rewriteTag(tag, toView);
				const name = m[1].toLowerCase();
				if (["script", "style", "textarea", "title", "xmp", "plaintext", "noscript"].includes(name)) raw = { end: `</${name}`, style: name === "style" };
			} else out += tag;
			i = j + 1;
		}
		let rest = s.slice(i);
		if (rest.length > 65536 || final) { out += rest; rest = ""; }
		return [out, rest];
	};
	return new TransformStream({
		transform(chunk, ctl) {
			const [out, rest] = step(pending + latin1(chunk), false);
			pending = rest;
			if (out) ctl.enqueue(bytes(out));
		},
		flush(ctl) {
			const [out] = step(pending, true);
			if (out) ctl.enqueue(bytes(out));
		},
	});
}

/** A CSS file, rewritten whole (style sheets are small). */
function cssRewriter(toView) {
	const parts = [];
	return new TransformStream({
		transform(chunk) { parts.push(chunk); },
		flush(ctl) {
			let s = "";
			for (const p of parts) for (let i = 0; i < p.length; i += 8192) s += String.fromCharCode(...p.subarray(i, i + 8192));
			const out = rewriteCss(s, toView);
			const b = new Uint8Array(out.length);
			for (let i = 0; i < out.length; i++) b[i] = out.charCodeAt(i);
			ctl.enqueue(b);
		},
	});
}
