// The Nix package picker in Settings: search as you type, like trynix.dev.
//
// The index is the one trynix.dev searches, nixpkgs-multiverse
// (nixmultiverse.com, CORS open), read through Trynix's own multiverse.js
// (vendor/trynix): names.json (every attribute nixpkgs ever had, with how
// many versions it shipped) for the search, and the per-prefix shards for
// one attribute's versions with their store paths for the box's system and
// closure sizes. Nothing is bundled and nothing is built: the browser
// fetches names.json on the first search and keeps it for the page's life.
//
// The site's own pins (vendor/pins.json, the flake's nixpkgs) are listed
// first and work without the index, so if nixmultiverse.com cannot be
// reached the picker still finds them and says why the rest is missing.
//
//   typing        results update after a short pause; exact, then prefix,
//                 then substring matches
//   ↑ ↓ Enter     highlight a result and add it; Enter with nothing
//                 highlighted adds the typed text as is (a store path,
//                 attr@version, or a name the index lacks)
//   → / Versions  open one attribute's versions; a pill adds attr@version
//   Esc           close the results (a second Esc closes Settings)
//
// The picker outlives Settings' re-renders (render() rebuilds the dialog),
// so the query and open results survive adding a package.

import { h, fill, mb } from "./dom.js";
import { bootable, searchAttrs, attrNames, multiverseUrl } from "../../vendor/trynix/multiverse.js";
import { versionRowsFor, versionsFor } from "../nix-store.js";
import { ARCHES, normalizeArch } from "../arch.js";

const DEBOUNCE_MS = 120;
const LIMIT = 12;

export class PackageSearch {
	/**
	 * @param {object} o
	 * @param {() => Promise<Record<string,string>>} o.pins  attr -> pinned store path
	 * @param {() => void} o.onChange  the box's package list changed
	 */
	constructor({ pins, onChange }) {
		this.pins = pins;
		this.onChange = onChange;
		this.box = null;
		this.query = "";
		this.rows = []; // { attr, versions, pinned }
		this.sel = -1;
		this.expanded = null; // attr whose versions are open
		this.indexError = null;
		this.seq = 0;

		this.input = h("input", {
			placeholder: "Search nixpkgs: python3, wireshark, nmap… (or a /nix/store path, attr@version)",
			spellcheck: false, autocomplete: "off", role: "combobox", ariaExpanded: "false",
			oninput: () => this.typed(),
			onfocus: () => attrNames().catch(() => {}), // warm the index while the user starts typing
			onkeydown: (e) => this.key(e),
		});
		this.results = h("div", { className: "pkgresults", role: "listbox", hidden: true });
		this.el = h("div", { className: "pkgsearch" },
			h("div", { className: "pkgadd" }, this.input, h("button", { onclick: () => this.addTyped() }, "Add")),
			this.results);
	}

	/** Point the picker at a box (the draft's object); keep the query if it's the same box. */
	setBox(box) {
		if (box !== this.box) {
			this.box = box;
			this.input.value = "";
			this.close();
		}
		return this.el;
	}

	/** The Nix system of the box being edited (arch.js): its packages are built for it. */
	get system() {
		return ARCHES[normalizeArch(this.box?.arch) ?? "arm64"].nixSystem;
	}

	has(spec) {
		return (this.box.packages ?? []).includes(spec);
	}

	toggle(spec) {
		const pk = this.box.packages ?? [];
		this.box.packages = pk.includes(spec) ? pk.filter((p) => p !== spec) : [...pk, spec];
		this.onChange();
		this.draw();
		this.input.focus();
	}

	add(spec) {
		if (!spec || this.has(spec)) return this.input.focus();
		this.toggle(spec);
	}

	addTyped() {
		const v = this.input.value.trim();
		if (!v) return;
		this.input.value = "";
		this.close();
		this.add(v);
	}

	typed() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.search(), DEBOUNCE_MS);
	}

	close() {
		this.query = "";
		this.rows = [];
		this.sel = -1;
		this.expanded = null;
		this.draw();
	}

	async search() {
		const q = this.input.value.trim();
		const seq = ++this.seq;
		if (!q || q.startsWith("/") || q.includes("@")) return this.close();
		this.query = q;
		this.expanded = null;
		this.sel = -1;
		this.loading = true;
		this.draw();

		const pins = (this.pinsNow = await this.pins(this.system));
		const ql = q.toLowerCase();
		const rank = (n) => (n === ql ? 0 : n.startsWith(ql) ? 1 : 2);
		const pinned = Object.keys(pins).filter((n) => n.toLowerCase().includes(ql))
			.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
			.map((attr) => ({ attr, pinned: pins[attr] }));
		let found = [];
		try {
			found = await searchAttrs(q, LIMIT);
			this.indexError = null;
		} catch (err) {
			this.indexError = err;
		}
		if (seq !== this.seq) return; // a newer keystroke won
		const counts = new Map(found.map((m) => [m.attr, m.versionCount]));
		for (const p of pinned) p.versions = counts.get(p.attr);
		// Pins first among equally good matches; an exact match beats a pinned prefix match.
		const rows = [...pinned, ...found.filter((m) => !pins[m.attr]).map((m) => ({ attr: m.attr, versions: m.versionCount }))];
		rows.sort((a, b) => rank(a.attr.toLowerCase()) - rank(b.attr.toLowerCase()) || !!b.pinned - !!a.pinned);
		this.rows = rows.slice(0, LIMIT);
		this.loading = false;
		this.draw();
	}

	key(e) {
		const open = !this.results.hidden;
		if (e.key === "ArrowDown" && this.rows.length && !this.expanded) {
			e.preventDefault();
			this.sel = (this.sel + 1) % this.rows.length;
			this.draw();
		} else if (e.key === "ArrowUp" && this.rows.length && !this.expanded) {
			e.preventDefault();
			this.sel = (this.sel - 1 + this.rows.length) % this.rows.length;
			this.draw();
		} else if (e.key === "ArrowRight" && this.sel >= 0 && !this.expanded && this.input.selectionStart === this.input.value.length) {
			e.preventDefault();
			this.expand(this.rows[this.sel].attr);
		} else if (e.key === "ArrowLeft" && this.expanded) {
			e.preventDefault();
			this.collapse();
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (this.sel >= 0 && !this.expanded) this.add(this.rows[this.sel].attr);
			else this.addTyped();
		} else if (e.key === "Escape" && open) {
			e.preventDefault(); // keep the dialog open; the next Esc closes it
			this.close();
		}
	}

	async expand(attr) {
		this.expanded = { attr, versions: null };
		this.draw();
		try {
			const versions = await versionRowsFor(attr, this.system);
			if (this.expanded?.attr === attr) this.expanded.versions = versions;
		} catch (err) {
			if (this.expanded?.attr === attr) this.expanded.error = err;
		}
		this.draw();
	}

	collapse() {
		this.expanded = null;
		this.draw();
		this.input.focus();
	}

	draw() {
		const show = !!this.query;
		this.results.hidden = !show;
		this.input.ariaExpanded = String(show);
		if (!show) return this.results.replaceChildren();
		if (this.expanded) return fill(this.results, this.versionsView());
		const note = this.indexError
			? h("p", { className: "muted warn" }, `The package index (nixmultiverse.com) could not be read, so only this site's pinned packages are listed. ${this.indexError.message}`)
			: null;
		if (this.loading && !this.rows.length) return fill(this.results, h("p", { className: "muted" }, "Searching…"));
		if (!this.rows.length) return fill(this.results, note, h("p", { className: "muted" }, `No package matches “${this.query}”. Enter adds it as typed.`));
		fill(this.results, note, this.rows.map((r, i) => {
			const added = this.has(r.attr);
			return h("div", {
				className: `pkgrow${i === this.sel ? " sel" : ""}${added ? " added" : ""}`,
				role: "option", ariaSelected: String(i === this.sel),
				onmousedown: (e) => e.preventDefault(), // keep focus in the input
				onclick: (e) => { if (!e.target.closest(".vers")) this.add(r.attr); },
			},
				h("span", { className: "name" }, highlight(r.attr, this.query)),
				r.pinned && h("span", { className: "badge", title: `Pinned by this site: ${r.pinned}` }, "pinned"),
				h("span", { className: "muted" }, r.pinned ? storeName(r.pinned) : ""),
				h("span", { className: "spacer" }),
				r.versions != null && h("button", { className: "vers", title: "Pick a version", onclick: () => this.expand(r.attr) }, `${r.versions} version${r.versions === 1 ? "" : "s"} ›`),
				h("span", { className: "act" }, added ? "✓ added" : "+ add"),
			);
		}));
		this.results.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
	}

	versionsView() {
		const { attr, versions, error } = this.expanded;
		const head = h("div", { className: "vhead" },
			h("button", { onmousedown: (e) => e.preventDefault(), onclick: () => this.collapse() }, "‹ Back"),
			h("a", { href: multiverseUrl({ attr }), target: "_blank", rel: "noopener", className: "name" }, attr),
			versions && h("span", { className: "muted" }, summary(versions, this.system)));
		if (error) return [head, h("p", { className: "muted warn" }, `The package index could not be read (${error.message}).`)];
		if (!versions) return [head, h("p", { className: "muted" }, `Loading ${attr}…`)];
		const latest = versions.find(bootable);
		const pill = (spec, label, sub, can, title) => h("button", {
			className: `pill${this.has(spec) ? " on" : ""}`, disabled: !can, title,
			onmousedown: (e) => e.preventDefault(), onclick: () => this.toggle(spec),
		}, h("b", {}, label), h("small", {}, sub));
		return [head,
			h("div", { className: "pills" },
				pill(attr, this.pinsNow?.[attr] ? "pinned" : "newest", this.pinsNow?.[attr] ? storeName(this.pinsNow[attr]) : latest ? latest.version : "–",
					!!latest || !!this.pinsNow?.[attr], `No version: whichever this site pins, else the newest ${this.system} build`),
				versions.map((v) => bootable(v)
					? pill(`${attr}@${v.version}`, v.version, v.closureSize ? mb(v.closureSize) : "pick", true, v.storePath)
					: pill(`${attr}@${v.version}`, v.version, "no build", false, `nixpkgs shipped this version but Hydra never built it for ${this.system} (unfree, broken, or outside the jobset)`))),
			versions.some((v) => !bootable(v)) && h("p", { className: "muted" }, `Struck-out versions have no ${this.system} build on cache.nixos.org, so this box can't fetch them.`),
		];
	}

	/** Whether a package spec can be fetched for `system`: null = fine/unknown, else why not. */
	static async problem(spec, pins, system = "aarch64-linux") {
		if (spec.startsWith("/nix/store/") || pins[spec]) return null;
		const [attr, version] = spec.split("@");
		try {
			const vs = await versionsFor(attr, system);
			if (!vs.length) return `${attr}: no ${system} build in the package index`;
			if (version && !vs.some((v) => v.version === version)) return `${attr} ${version}: no ${system} build`;
			return null;
		} catch {
			return null; // index unreachable: don't guess
		}
	}
}

function summary(versions, system) {
	const dead = versions.filter((v) => !bootable(v)).length;
	return `${versions.length} versions${dead ? ` · ${dead} with no ${system} build` : ""}`;
}

const storeName = (p) => p.replace(/^\/nix\/store\/[0-9a-z]{32}-/, "");

function highlight(name, q) {
	const i = name.toLowerCase().indexOf(q.toLowerCase());
	if (i < 0) return name;
	return [name.slice(0, i), h("mark", {}, name.slice(i, i + q.length)), name.slice(i + q.length)];
}
