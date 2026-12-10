// Challenges straight from GitHub: list a repository's challenge folders and
// fetch one, so it can go through importFiles() like a picked folder.
//
//   parseSource("google/google-ctf" | "https://github.com/o/r/tree/ref/path")
//   const repo = new GitHubRepo({ owner, repo, ref, path })
//   await repo.load()            -> { truncated, challenges: [{ path, marker, format, size, files }] }
//   await repo.dir(path)         -> entries of one folder (large repos, browsed folder by folder)
//   await repo.fetchFolder(path, { onProgress, skip }) -> Map(path -> Uint8Array), paths relative to the folder
//   await repo.raw(path)         -> one file's bytes (raw host, no API call)
//
// GitHub's API (api.github.com) and raw file host (raw.githubusercontent.com)
// both send CORS headers, so the page asks them directly: each visitor then
// has their own API allowance (60 requests an hour without a token), not a
// share of the proxy's. When a direct request can't be made (a network or
// policy that blocks it, or the allowance is spent) the site's proxy
// (registry-proxy.mjs, which relays these hosts too) is tried. Listing a
// repository costs one API call; files come from the raw host, which isn't
// counted. A personal access token (kept in this browser only) raises the
// allowance to 5,000 an hour.

import { registryProxy } from "../oci.js";

const API = "https://api.github.com/";
const RAW = "https://raw.githubusercontent.com/";
const TOKEN_KEY = "webrange.githubToken";

/** One folder's files are fetched only up to this much (the importer reads 256 MiB at most). */
export const MAX_FOLDER = 200 << 20;
/** Files bigger than this are left out of a fetched folder (and named in the notes). */
export const MAX_FILE = 64 << 20;

/** What marks a folder as a challenge the importer can read, and the format it suggests. */
const MARKERS = [
	[/^challenge\.ya?ml$/i, "challenge"],
	[/^(docker-)?compose(\.[\w-]+)?\.ya?ml$/i, "docker-compose"],
	[/^topology\.ya?ml$/i, "KYPO topology"],
	[/^training[^/]*\.json$/i, "KYPO training"],
	[/\.clab\.ya?ml$/i, "containerlab"],
	[/^Vagrantfile$/, "Vagrant"],
	[/^Dockerfile$/, "Dockerfile"],
];
/** A Dockerfile marks a folder only when nothing better is in it or above it. */
const WEAK = new Set(["Dockerfile"]);

export const githubToken = {
	get: () => { try { return localStorage.getItem(TOKEN_KEY) ?? ""; } catch { return ""; } },
	set: (t) => { try { t ? localStorage.setItem(TOKEN_KEY, t.trim()) : localStorage.removeItem(TOKEN_KEY); } catch {} },
};

/** "owner/repo", "owner/repo/path", or a github.com URL (…/tree/<ref>/<path>) -> { owner, repo, ref, path }, or null. */
export function parseSource(s) {
	s = String(s ?? "").trim().replace(/\.git$/, "").replace(/\/+$/, "");
	let m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?$/.exec(s);
	if (m) return { owner: m[1], repo: m[2], ref: m[3] ? decodeURIComponent(m[3]) : "", path: m[4] ? decodeURIComponent(m[4]) : "" };
	m = /^([\w.-]+)\/([\w.-]+)(?:\/(.*))?$/.exec(s);
	if (m && !s.includes(":")) return { owner: m[1], repo: m[2], ref: "", path: m[3] ?? "" };
	return null;
}

const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p) => p.split("/").pop();
const under = (p, dir) => !dir || p === dir || p.startsWith(dir + "/");
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

/** The marker a file name is, if any: [format] or null. */
export function markerOf(name) {
	for (const [re, format] of MARKERS) if (re.test(name)) return format;
	return null;
}

/**
 * Challenge folders in a flat file list ([{ path, size }]) as { path, format,
 * marker (its file's name), files, size }: each folder that
 * holds a marker, outermost first (a kCTF challenge's challenge/Dockerfile
 * belongs to the folder with challenge.yaml). Folders with only a Dockerfile
 * count when no folder above them does.
 */
export function findChallenges(files, root = "") {
	const strong = new Map(), weak = new Map(), names = {};
	for (const f of files) {
		if (!under(f.path, root)) continue;
		const format = markerOf(baseOf(f.path));
		if (!format) continue;
		const dir = dirOf(f.path);
		const into = WEAK.has(format) ? weak : strong;
		if (!into.has(dir) || format === "challenge") into.set(dir, format);
		(names[dir] ??= new Map()).set(format, baseOf(f.path));
	}
	// A folder holds the ones below it, except that a compose file, Vagrantfile and
	// the like at the top of what's listed often runs the whole collection: the
	// challenges below it are listed as well.
	const holds = (d, dir, set) => d !== dir && (d === "" || dir.startsWith(d + "/")) && (d !== root || set.get(d) === "challenge" || set === weak);
	const inside = (dir, set) => [...set.keys()].some((d) => holds(d, dir, set));
	const out = [];
	for (const [dir, format] of strong) if (!inside(dir, strong)) out.push({ path: dir, format });
	for (const [dir, format] of weak) if (!inside(dir, strong) && !inside(dir, weak) && !strong.has(dir)) out.push({ path: dir, format });
	for (const c of out) {
		c.marker = names[c.path].get(c.format);
		const mine = files.filter((f) => f.type !== "tree" && under(f.path, c.path));
		c.files = mine.length;
		c.size = mine.reduce((n, f) => n + (f.size ?? 0), 0);
	}
	return out.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

class RateLimited extends Error {}

/** fetch() direct, then through the site's proxy when the direct request can't be made or is rate limited. */
async function get(url, { json = false, auth = true } = {}) {
	const token = auth && url.startsWith(API) ? githubToken.get() : "";
	const headers = json ? { accept: "application/vnd.github+json" } : {};
	if (token) headers.authorization = `Bearer ${token}`;
	const attempt = async (u) => {
		const res = await fetch(u, { headers });
		if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
			const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
			const at = reset ? new Date(reset).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "later";
			throw new RateLimited(`GitHub's limit of ${token ? "requests for your token" : "60 requests an hour"} is used up until ${at}${token ? "" : "; a GitHub token (below) raises it to 5,000"}`);
		}
		return res;
	};
	const proxy = registryProxy();
	const viaProxy = proxy && `${proxy}${url.replace(/^https:\/\//, "")}`;
	let res;
	try {
		res = await attempt(url);
	} catch (e) {
		if (!viaProxy) throw e instanceof RateLimited ? e : new Error(`can't reach ${new URL(url).host} (${e.message})`);
		try { res = await attempt(viaProxy); } catch (e2) { throw e instanceof RateLimited ? e : e2; }
	}
	if (!res.ok) {
		let why = "";
		try { why = (await res.clone().json()).message ?? ""; } catch {}
		const err = new Error(`${res.status === 404 ? "not found" : `HTTP ${res.status}`}${why && res.status !== 404 ? `: ${why}` : ""} (${url.replace(/^https:\/\//, "").split("?")[0]})`);
		err.status = res.status;
		throw err;
	}
	return json ? res.json() : new Uint8Array(await res.arrayBuffer());
}

/** Trees and listings fetched this session, so going back and forth costs no API calls. */
const cache = new Map();
const cached = (key, fn) => {
	if (!cache.has(key)) cache.set(key, fn().catch((e) => { cache.delete(key); throw e; }));
	return cache.get(key);
};

export class GitHubRepo {
	constructor({ owner, repo, ref = "", path = "" }) {
		Object.assign(this, { owner, repo, ref, path: path.replace(/^\/+|\/+$/g, "") });
	}

	get name() { return `${this.owner}/${this.repo}`; }
	get url() { return `https://github.com/${this.name}${this.ref || this.path ? `/tree/${this.ref || "HEAD"}${this.path ? `/${this.path}` : ""}` : ""}`; }
	api(p) { return `${API}repos/${this.owner}/${this.repo}/${p}`; }
	rawUrl(p) { return `${RAW}${this.owner}/${this.repo}/${encPath(this.ref || "HEAD")}/${encPath(p)}`; }

	/** One file's bytes from the raw host (no API call; cached for the session). */
	raw(p) { return cached(`raw ${this.name}@${this.ref}:${p}`, () => get(this.rawUrl(p), { auth: false })); }

	/** The whole file list (one API call), and the challenge folders in it under `path`. */
	async load() {
		const ref = this.ref || "HEAD";
		const tree = await cached(`tree ${this.name}@${ref}`, () => get(this.api(`git/trees/${encodeURIComponent(ref)}?recursive=1`), { json: true }));
		this.truncated = !!tree.truncated;
		this.files = tree.tree.map((e) => ({ path: e.path, type: e.type, size: e.size ?? 0, mode: e.mode, sha: e.sha }));
		this.challenges = findChallenges(this.files.filter((f) => f.type === "blob"), this.path);
		return { truncated: this.truncated, challenges: this.challenges };
	}

	/** One folder's entries (for repositories too big to list at once): [{ name, path, type: "dir"|"file", size, sha }]. */
	async dir(path = this.path) {
		const ref = this.ref ? `?ref=${encodeURIComponent(this.ref)}` : "";
		const list = await cached(`dir ${this.name}@${this.ref}:${path}`, () => get(this.api(`contents/${encPath(path)}${ref}`), { json: true }));
		if (!Array.isArray(list)) throw new Error(`${path || "/"} is a file, not a folder`);
		return list.map((e) => ({ name: e.name, path: e.path, type: e.type === "dir" ? "dir" : "file", size: e.size ?? 0, sha: e.sha }))
			.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === "dir" ? -1 : 1));
	}

	/** The blobs under one folder, from the full list or (truncated) that folder's own tree. */
	async blobsUnder(path, sha) {
		if (this.files && !this.truncated) return this.files.filter((f) => f.type === "blob" && under(f.path, path) && f.path !== path);
		if (!path && !sha) throw new Error(`${this.name} is too big to import whole: pick a folder`);
		const treeSha = sha ?? (await this.dir(dirOf(path))).find((e) => e.path === path)?.sha;
		if (!treeSha) throw new Error(`${path}: folder not found`);
		const t = await cached(`tree ${this.name}#${treeSha}`, () => get(this.api(`git/trees/${treeSha}?recursive=1`), { json: true }));
		if (t.truncated) throw new Error(`${path} has too many files to fetch`);
		return t.tree.filter((e) => e.type === "blob").map((e) => ({ path: path ? `${path}/${e.path}` : e.path, size: e.size ?? 0, mode: e.mode }));
	}

	/**
	 * A folder's files, ready for importFiles(): paths relative to the folder,
	 * executables flagged. Fetched from the raw host, a few at a time. Big
	 * files are skipped and listed in `skipped`.
	 */
	async fetchFolder(path, { sha, skip = null, onProgress = () => {} } = {}) {
		const blobs = (await this.blobsUnder(path, sha)).filter((b) => b.mode !== "120000" && b.mode !== "160000" && !skip?.test(b.path));
		const skipped = [];
		let total = 0;
		const want = [];
		for (const b of blobs.sort((a, b) => a.size - b.size)) {
			if (/(^|\/)\.git\//.test(b.path)) continue;
			if (b.size > MAX_FILE || total + b.size > MAX_FOLDER) { skipped.push(b.path.slice(path ? path.length + 1 : 0)); continue; }
			total += b.size;
			want.push(b);
		}
		if (!want.length) throw new Error(`${path || this.name} has no files to import`);
		const out = new Map();
		let done = 0, bytes = 0;
		onProgress({ done, count: want.length, bytes, total });
		const queue = [...want];
		const worker = async () => {
			for (let b; (b = queue.shift()); ) {
				const data = await get(this.rawUrl(b.path), { auth: false });
				if (b.mode === "100755") data.executable = true;
				out.set(b.path.slice(path ? path.length + 1 : 0), data);
				done++;
				bytes += data.length;
				onProgress({ done, count: want.length, bytes, total });
			}
		};
		await Promise.all(Array.from({ length: Math.min(6, want.length) }, worker));
		out.skipped = skipped;
		return out;
	}
}

/** Repositories of a GitHub user or organization, newest first: [{ name, description, url }]. */
export async function orgRepos(org, match) {
	const list = await cached(`org ${org}`, () => get(`${API}users/${encodeURIComponent(org)}/repos?per_page=100&sort=pushed`, { json: true }));
	return list.filter((r) => !match || match.test(r.name)).map((r) => ({ owner: r.owner.login, repo: r.name, ref: r.default_branch, description: r.description ?? "" }));
}
