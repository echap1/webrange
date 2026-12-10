// Settings > Config file > Browse challenges: pick a ready-made challenge
// from a public repository (import/library.js, or any GitHub URL), and it is
// fetched (import/github.js) and imported like a picked folder.
//
//   new ChallengeLibrary({ onImport: async (files, { from, url, link, skipped }) => {} , onClose })
//   .dom    stays the same element across Settings re-renders

import { fill, h, mb } from "./dom.js";
import { LIBRARY } from "../import/library.js";
import { GitHubRepo, githubToken, markerOf, orgRepos, parseSource } from "../import/github.js";
import { vulhubCatalog, vulhubMatch } from "../import/vulhub.js";
import { markdown } from "./markdown.js";

/** List rows shown at once; the filter narrows the rest. */
const SHOW = 300;

const lastOf = (p) => p.split("/").pop();
const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
/** Screenshots in a Vulhub folder are for its README only: they aren't downloaded on import. */
const PICTURES = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

export class ChallengeLibrary {
	constructor({ onImport, onClose }) {
		this.onImport = onImport;
		this.onClose = onClose;
		this.sel = null;       // index into LIBRARY, or "custom"
		this.custom = "";
		this.view = null;      // { kind: "list" | "dir" | "org" | "vulhub" | "vulhub-env", ... }
		this.tag = "";         // Vulhub: the tag the list is narrowed to
		this.filter = "";
		this.status = null;    // { loading } | { error } | { busy, done, count, bytes, total }
		this.sourcesEl = h("aside", { className: "sources" });
		this.mainEl = h("section", { className: "listing" });
		this.dom = h("div", { className: "library" }, this.sourcesEl, this.mainEl);
		this.render();
	}

	render() {
		this.renderSources();
		this.renderMain();
	}

	renderSources() {
		const token = githubToken.get();
		const go = (e) => {
			e.preventDefault();
			const v = e.target.elements.url.value.trim();
			if (v) this.openCustom(v);
		};
		fill(this.sourcesEl,
			h("h3", {}, "Challenge repositories"),
			h("ul", {}, LIBRARY.map((s, i) => h("li", {},
				h("button", { className: this.sel === i ? "on" : "", dataset: { source: s.title }, onclick: () => this.openEntry(i) },
					h("strong", {}, s.title), h("small", {}, s.formats))))),
			h("form", { className: "custom", onsubmit: go },
				h("label", {}, "Another GitHub repository or folder"),
				h("div", { className: "inline" },
					h("input", { name: "url", placeholder: "owner/repo or https://github.com/…", value: this.custom, spellcheck: false }),
					h("button", { type: "submit" }, "Open"))),
			h("details", { className: "token", open: false },
				h("summary", {}, token ? "GitHub token (set)" : "GitHub token (optional)"),
				h("p", { className: "hint" }, "Without one, GitHub allows 60 listings an hour from your address (file downloads don't count). A token with no scopes raises that to 5,000. It is kept in this browser only and sent only to GitHub."),
				h("form", { className: "inline", onsubmit: (e) => {
					e.preventDefault();
					githubToken.set(e.target.elements.t.value);
					this.renderSources();
				} },
					h("input", { name: "t", type: "password", placeholder: "github_pat_…", value: token, autocomplete: "off" }),
					h("button", { type: "submit" }, "Save"))),
		);
	}

	renderMain() {
		const v = this.view, st = this.status;
		const close = h("button", { className: "x", title: "Back to the config file", onclick: () => this.onClose() }, "×");
		if (!v && !st) {
			fill(this.mainEl, h("div", { className: "head" }, h("h2", {}, "Browse challenges"), h("span", { className: "spacer" }), close),
				h("p", { className: "hint" }, "Pick a repository on the left, then click a challenge: its folder is downloaded from GitHub and imported into the config file, ready to check and apply. Nothing changes until you Apply."));
			return;
		}
		const entry = typeof this.sel === "number" ? LIBRARY[this.sel] : null;
		const title = entry?.title ?? v?.repo?.name ?? this.custom;
		const link = v?.repo ? v.repo.url : entry?.org ? `https://github.com/${entry.org}` : null;
		const head = h("div", { className: "head" },
			h("h2", {}, title),
			link && h("a", { href: link, target: "_blank", rel: "noopener" }, "on GitHub ↗"),
			h("span", { className: "spacer" }), close);
		const about = entry?.about && h("p", { className: "about" }, entry.about);
		const statusEl = this.statusEl();
		if (!v) return void fill(this.mainEl, head, about, statusEl);
		if (v.kind === "vulhub") {
			this.listEl = h("ul", { className: "items vulhub" });
			fill(this.mainEl, head, about,
				h("div", { className: "inline tools" },
					h("input", { type: "search", className: "filter", placeholder: `Filter ${v.catalog.environments.length} environments by product, CVE or name…`, value: this.filter,
						oninput: (e) => { this.filter = e.target.value; this.renderList(); } }),
					h("select", { className: "tag", title: "Only this kind of vulnerability or app", onchange: (e) => { this.tag = e.target.value; this.renderList(); } },
						h("option", { value: "" }, "All tags"),
						v.catalog.tags.map((t) => h("option", { value: t, selected: t === this.tag }, t)))),
				statusEl, this.listEl);
			this.renderList();
		} else if (v.kind === "vulhub-env") {
			const env = v.env;
			const folder = `https://github.com/${v.repo.name}/tree/${v.repo.ref || "HEAD"}/${env.path}`;
			fill(this.mainEl,
				h("div", { className: "head" },
					h("button", { className: "link back", title: "Back to all environments", onclick: () => { this.view = v.back; this.renderMain(); } }, "← Vulhub"),
					h("h2", {}, env.name),
					h("a", { href: folder, target: "_blank", rel: "noopener" }, "on GitHub ↗"),
					h("span", { className: "spacer" }), close),
				h("div", { className: "inline here found envbar" },
					h("span", { className: "chips" },
						env.cve.map((c) => h("span", { className: "fmt cve" }, c)),
						env.tags.map((t) => h("span", { className: "fmt" }, t)),
						h("span", { className: "where" }, env.path)),
					h("span", { className: "spacer" }),
					h("button", { className: "link", title: "Show the README in the other language, when there is one", onclick: () => this.openVulhubEnv(v.repo, v.back, env, v.lang === "zh" ? "en" : "zh") }, v.lang === "zh" ? "English" : "中文"),
					h("button", { className: "primary", disabled: !!this.status?.busy, onclick: () => this.importVulhub(v.repo, env) }, "Import")),
				statusEl,
				h("article", { className: "readme" }, v.readme ?? h("p", { className: "hint" }, "No README.")));
		} else if (v.kind === "list") {
			this.listEl = h("ul", { className: "items" });
			fill(this.mainEl, head, about,
				h("div", { className: "inline tools" },
					h("input", { type: "search", className: "filter", placeholder: `Filter ${v.items.length} challenge${v.items.length === 1 ? "" : "s"}…`, value: this.filter,
						oninput: (e) => { this.filter = e.target.value; this.renderList(); } }),
					h("button", { title: "Browse this repository folder by folder instead", onclick: () => this.openDir(v.repo, v.repo.path) }, "Folders")),
				statusEl, this.listEl);
			this.renderList();
		} else if (v.kind === "org") {
			fill(this.mainEl, head, about, statusEl,
				h("ul", { className: "items" }, v.items.map((r) => h("li", {},
					h("button", { disabled: !!this.status?.busy, dataset: { path: r.repo }, onclick: () => this.importRepo(r) },
						h("span", { className: "name" }, r.repo.replace(new RegExp(entry?.match ?? "^$"), "")),
						h("span", { className: "where" }, r.description),
						h("span", { className: "fmt" }, entry?.formats ?? "")))),
					!v.items.length && h("li", { className: "hint" }, "No repositories found.")));
		} else {
			const segs = v.path ? v.path.split("/") : [];
			const crumbs = h("div", { className: "crumbs" },
				h("button", { className: "link", onclick: () => this.openDir(v.repo, "") }, v.repo.name),
				segs.map((s, i) => [" / ", h("button", { className: "link", onclick: () => this.openDir(v.repo, segs.slice(0, i + 1).join("/")) }, s)]));
			const marker = v.entries.find((e) => e.type === "file" && markerOf(e.name))?.name;
			const dirs = v.entries.filter((e) => e.type === "dir"), files = v.entries.filter((e) => e.type === "file");
			fill(this.mainEl, head, about, crumbs,
				h("div", { className: `inline here${marker ? " found" : ""}` },
					h("span", {}, marker ? `This folder has a ${marker}.` : "No challenge file here; open a folder below, or import this one anyway."),
					h("span", { className: "spacer" }),
					v.truncated === false && h("button", { onclick: () => this.openRepo(v.repo) }, "Challenge list"),
					h("button", { className: marker ? "primary" : "", disabled: !!this.status?.busy || !v.path && !files.length, onclick: () => this.importFolder(v.repo, v.path, v.sha) }, "Import this folder")),
				statusEl,
				h("ul", { className: "items dirs" },
					dirs.map((d) => h("li", {}, h("button", { dataset: { path: d.path }, onclick: () => this.openDir(v.repo, d.path, d.sha) }, h("span", { className: "name" }, `${d.name}/`)))),
					files.slice(0, 60).map((f) => h("li", { className: "file" }, h("span", { className: "name" }, f.name), h("span", { className: "size" }, mb(f.size)))),
					files.length > 60 && h("li", { className: "hint" }, `and ${files.length - 60} more files`)));
		}
	}

	renderList() {
		const v = this.view;
		const words = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
		if (this.listEl && v?.kind === "vulhub") {
			const hits = v.catalog.environments.filter((e) => (!this.tag || e.tags.includes(this.tag)) && vulhubMatch(e, words));
			return void fill(this.listEl,
				hits.slice(0, SHOW).map((e) => h("li", {},
					h("button", { dataset: { path: e.path }, title: `${e.name}: read how it's exploited, then import`, onclick: () => this.openVulhubEnv(v.repo, v, e) },
						h("span", { className: "name" }, e.name),
						h("span", { className: "fmt" }, e.cve[0] ? `${e.cve[0]}${e.cve.length > 1 ? ` +${e.cve.length - 1}` : ""}` : "no CVE"),
						h("span", { className: "where" }, [e.path, ...e.tags].join(" · "))))),
				hits.length > SHOW && h("li", { className: "hint" }, `and ${hits.length - SHOW} more: filter to narrow`),
				!hits.length && h("li", { className: "hint" }, "Nothing matches."));
		}
		if (!this.listEl || v?.kind !== "list") return;
		const hits = v.items.filter((c) => words.every((w) => c.path.toLowerCase().includes(w) || c.marker.toLowerCase().includes(w)));
		const base = v.repo.path;
		fill(this.listEl,
			hits.slice(0, SHOW).map((c) => h("li", {},
				h("button", { disabled: !!this.status?.busy, dataset: { path: c.path }, title: `Import ${c.path || v.repo.name}`, onclick: () => this.importFolder(v.repo, c.path) },
					h("span", { className: "name" }, lastOf(c.path) || v.repo.repo),
					h("span", { className: "where" }, parentOf(c.path).slice(base ? base.length + 1 : 0)),
					h("span", { className: "fmt" }, c.marker),
					h("span", { className: "size" }, `${c.files} file${c.files === 1 ? "" : "s"}, ${mb(c.size)}`)))),
			hits.length > SHOW && h("li", { className: "hint" }, `and ${hits.length - SHOW} more: filter to narrow`),
			!hits.length && h("li", { className: "hint" }, v.items.length ? "Nothing matches." : "No challenge folders found (no challenge.yml, compose file, topology.yml, Vagrantfile or Dockerfile). Try Folders."));
	}

	statusEl() {
		const st = this.status;
		if (!st) return null;
		if (st.loading) return h("p", { className: "status" }, st.loading);
		if (st.error) return h("p", { className: "status bad" }, st.error);
		if (st.busy) return h("p", { className: "status" }, `Downloading ${st.busy}: ${st.done ?? 0} of ${st.count ?? "?"} files${st.total ? ` (${mb(st.bytes)} of ${mb(st.total)})` : ""}…`);
		return null;
	}

	async run(loading, fn) {
		this.status = { loading };
		this.renderMain();
		try {
			await fn();
			this.status = null;
		} catch (e) {
			console.error("challenge library:", e);
			this.status = { error: e.message };
		}
		this.renderMain();
	}

	openEntry(i) {
		const s = LIBRARY[i];
		this.sel = i;
		this.view = null;
		this.filter = "";
		this.tag = "";
		this.renderSources();
		if (s.vulhub) {
			const repo = new GitHubRepo(parseSource(s.vulhub));
			return this.run(`Loading the ${s.title} catalog…`, async () => {
				const catalog = await vulhubCatalog(repo);
				if (this.sel === i) this.view = { kind: "vulhub", repo, catalog };
			});
		}
		if (s.org) {
			return this.run(`Listing ${s.org}'s repositories…`, async () => {
				const items = await orgRepos(s.org, s.match ? new RegExp(s.match) : null);
				if (this.sel === i) this.view = { kind: "org", items };
			});
		}
		return this.openRepo(new GitHubRepo(parseSource(s.source)));
	}

	openCustom(text) {
		const src = parseSource(text);
		this.sel = "custom";
		this.custom = text;
		this.view = null;
		this.filter = "";
		this.renderSources();
		if (!src) {
			this.status = { error: `"${text}" isn't a GitHub repository: use owner/repo or a github.com link.` };
			return void this.renderMain();
		}
		return this.openRepo(new GitHubRepo(src));
	}

	/** The repository's challenge list; folder by folder when it's too big to list at once. */
	openRepo(repo) {
		const sel = this.sel;
		return this.run(`Listing ${repo.name}…`, async () => {
			const r = await repo.load();
			if (this.sel !== sel) return;
			if (r.truncated) {
				this.view = { kind: "dir", repo, path: repo.path, entries: await repo.dir(repo.path), truncated: true };
			} else {
				this.view = { kind: "list", repo, items: r.challenges };
			}
		});
	}

	openDir(repo, path, sha) {
		const sel = this.sel;
		return this.run(`Opening ${path || repo.name}…`, async () => {
			let entries;
			if (repo.files && !repo.truncated) {
				// The whole list is here already: no API call.
				const pre = path ? `${path}/` : "";
				entries = repo.files.filter((f) => f.path.startsWith(pre) && !f.path.slice(pre.length).includes("/") && f.path !== path)
					.map((f) => ({ name: f.path.slice(pre.length), path: f.path, type: f.type === "tree" ? "dir" : "file", size: f.size, sha: f.sha }))
					.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === "dir" ? -1 : 1));
			} else entries = await repo.dir(path);
			if (this.sel === sel) this.view = { kind: "dir", repo, path, sha, entries, truncated: !!repo.truncated };
		});
	}

	async importFolder(repo, path, sha, fetch = (onProgress) => repo.fetchFolder(path, { sha, onProgress })) {
		this.status = { busy: path ? lastOf(path) : repo.name };
		this.renderMain();
		try {
			const files = await fetch((p) => {
				Object.assign(this.status, p);
				const el = this.mainEl.querySelector(".status");
				if (el) el.replaceWith(this.statusEl());
			});
			const url = `https://github.com/${repo.name}/tree/${repo.ref || "HEAD"}${path ? `/${path}` : ""}`;
			// Where the README's relative pictures and links point: pictures from the raw host (they aren't all downloaded), other files on GitHub.
			const link = (p, image) => {
				const full = path ? `${path}/${p}` : p;
				return image ? repo.rawUrl(full) : `https://github.com/${repo.name}/blob/${repo.ref || "HEAD"}/${full.split("/").map(encodeURIComponent).join("/")}`;
			};
			this.status = null;
			await this.onImport(files, { from: `${repo.name}${path ? `/${path}` : ""}`, url, link, skipped: files.skipped, notes: files.notes });
		} catch (e) {
			console.error("challenge library:", e);
			this.status = { error: `Couldn't fetch ${path || repo.name}: ${e.message}` };
		}
		this.renderMain();
	}

	/** One Vulhub environment: its README (how to exploit it) and an Import button. `lang` "zh" shows the Chinese README. */
	openVulhubEnv(repo, back, env, lang = "en") {
		const sel = this.sel;
		return this.run(`Opening ${env.path}…`, async () => {
			let text = null;
			for (const f of lang === "zh" ? ["README.zh-cn.md", "README.md"] : ["README.md", "README.zh-cn.md"]) {
				try { text = new TextDecoder().decode(await repo.raw(`${env.path}/${f}`)); lang = f === "README.md" ? "en" : "zh"; break; } catch (e) { if (e.status !== 404) throw e; }
			}
			const ref = repo.ref || "HEAD";
			// Relative links: pictures from the raw host, other files on GitHub.
			const link = (u, image) => {
				if (/^[a-z][\w+.-]*:|^#/i.test(u)) return u;
				const p = new URL(u, `https://x/${env.path}/`).pathname.slice(1);
				return image ? repo.rawUrl(decodeURIComponent(p)) : `https://github.com/${repo.name}/blob/${ref}/${p}`;
			};
			if (this.sel === sel) this.view = { kind: "vulhub-env", repo, back, env, lang, readme: text == null ? null : markdown(text, { link }) };
			this.mainEl.scrollTop = 0;
		});
	}

	/**
	 * A Vulhub environment's folder, without its screenshots. When GitHub's API
	 * can't list it (no allowance left, or blocked), its docker-compose.yml and
	 * README come straight from the raw host: most environments need nothing more.
	 */
	async importVulhub(repo, env) {
		return this.importFolder(repo, env.path, undefined, async (onProgress) => {
			try {
				await repo.load();
				return await repo.fetchFolder(env.path, { skip: PICTURES, onProgress });
			} catch (e) {
				const files = new Map();
				for (const f of ["docker-compose.yml", "README.md"]) {
					try { files.set(f, await repo.raw(`${env.path}/${f}`)); } catch {}
				}
				if (!files.has("docker-compose.yml")) throw e;
				files.notes = [`Only docker-compose.yml and README.md were fetched: listing the folder failed (${e.message}). If the compose file mounts other files from the folder, they're missing.`];
				return files;
			}
		});
	}

	/** An organization's repository, whole, as one challenge. */
	async importRepo(r) {
		const repo = new GitHubRepo(r);
		this.status = { busy: r.repo };
		this.renderMain();
		try {
			await repo.load();
		} catch (e) {
			this.status = { error: `Couldn't list ${repo.name}: ${e.message}` };
			return void this.renderMain();
		}
		return this.importFolder(repo, "");
	}
}
