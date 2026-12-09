// A pass-through proxy for container registries, so a page can pull images:
// registries (Docker Hub, ghcr.io, quay.io, ...) send no CORS headers. It
// also relays GitHub's API and file hosts for the challenge library
// (src/import/github.js), which asks them directly first and comes here
// when it can't (a blocked network, or its hourly API allowance used up). It
// relays GET and HEAD to an allowed registry host, adds CORS headers and
// follows blob redirects itself (to the registries' CDNs, without the
// Authorization header). It never sees anything but public, anonymous
// pulls, and the page checks every digest, so it needs no trust.
//
//   GET <proxy>/<registry host>/<path>   ->   GET https://<registry host>/<path>
//
// Used two ways:
//   - scripts/serve.mjs (and so `nix run`) serves it at /_registry/
//   - as a Cloudflare Worker for a static deploy (GitHub Pages and the
//     like): `npx wrangler deploy scripts/registry-proxy.mjs --name
//     webrange-registry --compatibility-date 2026-01-01`, then point
//     <meta name="webrange-registry-proxy"> in index.html at it.

/** Registry API and token hosts it relays to. Add yours with extraHosts (or WEBRANGE_REGISTRY_HOSTS for serve.mjs). */
export const REGISTRY_HOSTS = [
	"registry-1.docker.io", "auth.docker.io",
	"ghcr.io",
	"quay.io",
	"public.ecr.aws",
	"mcr.microsoft.com",
	"gcr.io", "mirror.gcr.io", "us.gcr.io", "eu.gcr.io", "asia.gcr.io",
	"registry.gitlab.com", "gitlab.com",
	"registry.k8s.io",
	"docker.elastic.co",
	"nvcr.io",
	"lscr.io",
];

/** GitHub hosts for the challenge library: listing repositories and fetching their files. */
export const SOURCE_HOSTS = ["api.github.com", "raw.githubusercontent.com", "codeload.github.com"];

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, HEAD, OPTIONS",
	"access-control-allow-headers": "authorization, accept",
	"access-control-expose-headers": "www-authenticate, docker-content-digest, content-type, x-ratelimit-remaining, x-ratelimit-reset",
	"access-control-max-age": "86400",
};
const PASS = ["content-type", "docker-content-digest", "www-authenticate", "etag", "last-modified", "x-ratelimit-remaining", "x-ratelimit-reset"];

const allowed = (host, extra) => [...REGISTRY_HOSTS, ...SOURCE_HOSTS, ...extra].includes(host) || /^[a-z0-9-]+\.pkg\.dev$/.test(host);

/**
 * Answer one proxied request. `path` is what follows the proxy's prefix:
 * "<host>/<path>?<query>".
 */
export async function proxyRegistry(request, path, { extraHosts = [] } = {}) {
	if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
	if (request.method !== "GET" && request.method !== "HEAD") return new Response("only GET and HEAD\n", { status: 405, headers: CORS });
	const slash = path.indexOf("/");
	const host = (slash < 0 ? path : path.slice(0, slash)).toLowerCase();
	if (!allowed(host, extraHosts)) return new Response(`${host} is not a registry this proxy relays to\n`, { status: 403, headers: CORS });
	let url = `https://${host}${slash < 0 ? "/" : path.slice(slash)}`;
	const headers = {};
	for (const h of ["accept", "authorization", "range"]) {
		const v = request.headers.get(h);
		if (v) headers[h] = v;
	}
	// GitHub's API turns away requests without a User-Agent (Workers send none).
	if (SOURCE_HOSTS.includes(host)) headers["user-agent"] = "webrange-proxy";
	let res;
	for (let hops = 0; ; hops++) {
		res = await fetch(url, { method: request.method, headers, redirect: "manual" });
		const loc = res.status >= 300 && res.status < 400 && res.headers.get("location");
		if (!loc || hops >= 5) break;
		const next = new URL(loc, url);
		// Blob redirects go to signed CDN URLs: never forward the registry token there.
		if (next.host !== new URL(url).host) delete headers.authorization;
		url = next.href;
	}
	const out = new Headers(CORS);
	for (const h of PASS) {
		const v = res.headers.get(h);
		if (v) out.set(h, v);
	}
	out.set("cache-control", "no-store");
	return new Response(request.method === "HEAD" ? null : res.body, { status: res.status, headers: out });
}

/** As a Cloudflare Worker: every path is "/<host>/<path>". */
export default {
	fetch(request, env) {
		const u = new URL(request.url);
		const extraHosts = (env?.WEBRANGE_REGISTRY_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
		return proxyRegistry(request, u.pathname.slice(1) + u.search, { extraHosts });
	},
};
