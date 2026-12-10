// Markdown to DOM, for READMEs: the challenge library's Vulhub view and the
// range's README window.
//
//   markdown(text, { link })      -> DOM nodes (headings, paragraphs, lists, code, links, images), no HTML parsed
//   absoluteLinks(text, link)     -> the Markdown text with relative link and image targets made absolute

import { h } from "./dom.js";

// Vulhub READMEs use headings, paragraphs, lists, fenced code, inline code,
// emphasis, links and screenshots. Everything becomes DOM nodes built with
// h(): text is never parsed as HTML, so a README can't inject anything.
// `link(href, image)` turns a relative link into a full URL.

const safeUrl = (u) => (/^(https?:|mailto:|#)/i.test(u) ? u : null);

function inline(text, link) {
	const out = [];
	const re = /(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s)<>]+[^\s)<>.,;:!?'"])/g;
	let last = 0;
	for (let m; (m = re.exec(text)); ) {
		if (m.index > last) out.push(text.slice(last, m.index));
		last = re.lastIndex;
		if (m[3] != null) {
			const url = safeUrl(link(m[3], !!m[1]));
			if (m[1]) out.push(url ? h("img", { src: url, alt: m[2], loading: "lazy", referrerPolicy: "no-referrer" }) : m[2]);
			else out.push(url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, ...inline(m[2], link)) : m[2]);
		} else if (m[4] != null) out.push(h("code", {}, m[4]));
		else if (m[5] != null || m[6] != null) out.push(h("strong", {}, ...inline(m[5] ?? m[6], link)));
		else if (m[7] != null) out.push(h("em", {}, ...inline(m[7], link)));
		else {
			const url = m[8] ?? m[9];
			out.push(h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url));
		}
	}
	if (last < text.length) out.push(text.slice(last));
	return out;
}

export function markdown(text, { link = (u) => u } = {}) {
	const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
	const out = [];
	let para = [];
	const flush = () => {
		if (para.length) out.push(h("p", {}, ...inline(para.join(" "), link)));
		para = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		let m;
		if ((m = /^\s*(```+|~~~+)\s*([\w+-]*)/.exec(line))) {
			flush();
			const fence = m[1], code = [];
			for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) code.push(lines[i]);
			out.push(h("pre", {}, h("code", { className: m[2] ? `lang-${m[2]}` : "" }, code.join("\n"))));
		} else if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
			flush();
			out.push(h(`h${Math.min(6, m[1].length + 2)}`, {}, ...inline(m[2], link)));
		} else if ((m = /^\s*([-*+]|\d+[.)])\s+/.exec(line))) {
			flush();
			const ordered = /\d/.test(m[1]);
			const items = [];
			for (; i < lines.length; i++) {
				const im = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
				if (im) items.push(im[2]);
				else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) items[items.length - 1] += ` ${lines[i].trim()}`;
				else { i--; break; }
			}
			out.push(h(ordered ? "ol" : "ul", {}, items.map((t) => h("li", {}, ...inline(t, link)))));
		} else if (/^\s*>/.test(line)) {
			flush();
			const quote = [];
			for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
			i--;
			out.push(h("blockquote", {}, ...markdown(quote.join("\n"), { link })));
		} else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
			flush();
			out.push(h("hr"));
		} else if (/^\s*\|.*\|\s*$/.test(line)) {
			flush();
			const rows = [];
			for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(lines[i].trim().slice(1, -1).split("|").map((c) => c.trim()));
			i--;
			const body = rows.filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c)));
			out.push(h("table", {}, body.map((r, ri) => h("tr", {}, r.map((c) => h(ri ? "td" : "th", {}, ...inline(c, link)))))));
		} else if (!line.trim()) flush();
		else para.push(line.trim());
	}
	flush();
	return out;
}

/**
 * The Markdown text with each relative link or image target replaced by
 * `link(target, image)` (outside fenced code), so a README copied out of its
 * folder still shows its pictures. Absolute targets and #anchors stay.
 */
export function absoluteLinks(text, link) {
	let fence = null;
	return String(text).replace(/\r\n?/g, "\n").split("\n").map((line) => {
		const f = /^\s*(```+|~~~+)/.exec(line);
		if (f && (!fence || line.trim().startsWith(fence))) { fence = fence ? null : f[1]; return line; }
		if (fence) return line;
		return line.replace(/(!?)\[([^\]]*)\]\(\s*(<?)([^)\s>]+)(>?)/g, (m, bang, label, lt, url, gt) =>
			(/^[a-z][\w+.-]*:|^#|^\/\//i.test(url) ? m : `${bang}[${label}](${lt}${link(url, !!bang) ?? url}${gt}`));
	}).join("\n");
}
