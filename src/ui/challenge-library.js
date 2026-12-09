// Settings > Config file > Browse challenges: pick a ready-made challenge
// from a public repository (import/library.js, or any GitHub URL), and it is
// fetched (import/github.js) and imported like a picked folder.
//
//   new ChallengeLibrary({ onImport: async (files, { from, url, skipped }) => {} , onClose })
//   .dom    stays the same element across Settings re-renders

import { fill, h, mb } from "./dom.js";
import { LIBRARY } from "../import/library.js";
import { GitHubRepo, githubToken, markerOf, orgRepos, parseSource } from "../import/github.js";

/** List rows shown at once; the filter narrows the rest. */
const SHOW = 300;

const lastOf = (p) => p.split("/").pop();
const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export class ChallengeLibrary {
	constructor({ onImport, onClose }) {
		this.onImport = onImport;
		this.onClose = onClose;
		this.sel = null;       // index into LIBRARY, or "custom"
		this.custom = "";
		this.view = null;      // { kind: "list" | "dir" | "org", ... }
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
		if (v.kind === "list") {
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
		if (!this.listEl || v?.kind !== "list") return;
		const words = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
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
		this.renderSources();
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

	async importFolder(repo, path, sha) {
		this.status = { busy: path ? lastOf(path) : repo.name };
		this.renderMain();
		try {
			const files = await repo.fetchFolder(path, { sha, onProgress: (p) => {
				Object.assign(this.status, p);
				const el = this.mainEl.querySelector(".status");
				if (el) el.replaceWith(this.statusEl());
			} });
			const url = `https://github.com/${repo.name}/tree/${repo.ref || "HEAD"}${path ? `/${path}` : ""}`;
			this.status = null;
			await this.onImport(files, { from: `${repo.name}${path ? `/${path}` : ""}`, url, skipped: files.skipped });
		} catch (e) {
			console.error("challenge library:", e);
			this.status = { error: `Couldn't fetch ${path || repo.name}: ${e.message}` };
		}
		this.renderMain();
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
