// The Settings window: the range's configuration, edited on a draft copy.
// It is a window on the desktop like the terminals (moved by its title bar,
// resized from its corner, maximized, stacked with them), not a modal: the
// range stays visible and usable while it is open.
//
//   Boxes     add / remove boxes; per box every key the config has: name,
//             colour, network cards and routing, container image (and its
//             command, environment and platform) or Dockerfile build (its
//             Dockerfile, context files, args, target), CPU (arm64 or amd64),
//             base system, memory, Nix packages, files, startup script
//   Networks  add / remove networks and set their subnets and host LAN; the
//             local helper's address and port forwards (Your computer)
//   CTF       the ctf: section: title, description, challenges and flags
//   README    the range's notes (readme:, Markdown), with a preview
//   Ansible   the ansible: section: playbook, project files, groups, vars
//   Config    the whole range as a YAML file (config.js), in a code editor
//   Storage   where the shared Nix store and container images live, keeping and clearing them
//
// The form tabs edit `draft` (a spec); the Config tab edits `yaml` (text).
// They stay in step: form changes are written into the YAML in place
// (comments kept), and YAML that parses replaces the draft. While the
// YAML has syntax or type errors, the form tabs wait for it to be fixed.
//
// Apply checks the config (parseConfig) and then either applies package
// changes to the running boxes in place, or, when anything else changed
// (boxes, addresses, networks, memory, scripts), restarts the range in
// the page with the new spec. Either way the range link is updated.

import { dragBy, fill, h, mb, raise } from "./dom.js";
import { PackageSearch } from "./package-search.js";
import { MAX_NICS, PALETTE, bytesToBase64, fileBytes, isRouter, joinArgs, nextFreeIp, parseSubnet, splitArgs } from "../range.js";
import { EXAMPLES, SCHEMA, configFromSpec, parseConfig, sameSpec } from "../config.js";
import { ConfigEditor } from "./config-editor.js";
import { DEFAULT_HELPER } from "../hostnet.js";
import { BACKENDS, ENGINES, getBackend, getEngine, setBackend, setEngine } from "../local.js";
import { ARCHES, normalizeArch } from "../arch.js";
import { HASH_RE, hashFlag } from "../ctf.js";
import { netGroup, playbookOf, targetsOf } from "../ansible.js";
import { parseDocument } from "../../vendor/deps/dist/deps.mjs";
import { importFiles, readPicked } from "../import/index.js";
import { ChallengeLibrary } from "./challenge-library.js";
import { markdown } from "./markdown.js";
import { defaultLimitGB, getLimitGB, setLimitGB, usage } from "../opfs-usage.js";

const MEMORY = [128, 256, 512, 1024, 1536, 2048, 3072, 4096];
const DEFAULT_MEMORY = 256;
/** Platforms an image box can ask for, for the platform field's suggestions. */
const PLATFORMS = ["arm64", "amd64", "linux/arm/v7", "linux/arm/v6", "386", "ppc64le", "s390x", "riscv64"];
/** The spec without what applies to a running range in place (packages, the README): any other change restarts it. */
const strip = ({ readme, ...spec }) => JSON.stringify({ ...spec, boxes: spec.boxes.map(({ packages, ...b }) => b) });

/** What Apply will do to the running range (main.js planApply), in a sentence. */
function applyNote(plan) {
	if (plan.full) return `Applying restarts every box (${plan.full}; Nix packages stay cached).`;
	const list = (a) => (a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);
	const parts = [];
	if (plan.restart.size) parts.push(`restarts ${list([...plan.restart])}`);
	if (plan.added.length) parts.push(`starts ${list(plan.added)}`);
	if (plan.removed.length) parts.push(`stops ${list(plan.removed)}`);
	if (!parts.length) return "Applies to the running range; no box restarts.";
	return `Applying ${list(parts)}; the other boxes keep running.`;
}

export class Settings {
	/**
	 * @param {object} app { spec, config, store, applyPackages(draft, yaml), restart(draft, yaml) }
	 */
	constructor(app) {
		this.app = app;
		// A <dialog> opened with show(), not showModal(): no backdrop, nothing else blocked.
		this.dialog = h("dialog", { className: "win settings", style: { "--vm": "#3daee9" }, "aria-label": "Range settings", onclose: () => this.onClosed() });
		this.dialog.addEventListener("pointerdown", (e) => {
			this.focus();
			if (e.button === 0) this.pointerDown = true;
		}, true);
		const up = () => {
			if (!this.pointerDown) return;
			this.pointerDown = false;
			// After the click event (it fires right after pointerup), so its handler sees the old DOM.
			setTimeout(() => this.renderPending && this.draft && this.dialog.open && this.render());
		};
		this.dialog.addEventListener("change", () => { this.changing = true; }, true);
		this.dialog.addEventListener("change", () => { this.changing = false; });
		addEventListener("pointerup", up, true);
		addEventListener("pointercancel", up, true);
		this.dialog.addEventListener("focusin", () => this.focus());
		this.dialog.addEventListener("keydown", (e) => {
			// Escape closes it, unless something inside (a menu, the package search, the editor) used it.
			if (e.key !== "Escape" || e.defaultPrevented || e.target.closest?.(".cm-editor")) return;
			e.preventDefault();
			this.close();
		});
		this.titlebar = h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
			h("span", { className: "label" }, h("span", { className: "dot" }), "Settings"),
			h("span", { className: "title" }, "Range settings"),
			h("span", { className: "ctls" },
				h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" })),
				h("button", { className: "ctl close", title: "Close", "aria-label": "Close", onclick: () => this.close() }, h("i", { className: "ico close" })),
			),
		);
		this.titlebar.contextItems = () => [
			{ label: this.dialog.classList.contains("max") ? "Restore" : "Maximize", action: () => this.toggleMax() },
			{ label: "Close", danger: true, action: () => this.close() },
		];
		dragBy(this.titlebar, this.dialog);
		this.placed = false;
		this.section = "boxes";
		this.boxIdx = 0;
		this.picker = new PackageSearch({ pins: (system) => this.app.store.pinnedPackages(system), onChange: () => this.render() });
		/** package spec -> Promise of why no box can fetch it (null: fine or unknown). */
		this.problems = new Map();
	}

	/**
	 * Open on a box (by name) or a section ("boxes" | "networks" | "config" | "storage").
	 * Already open: bring it to the front and go there, keeping the edits in progress.
	 */
	async open(boxName = null, section = "boxes") {
		if (this.draft && this.dialog.open && this.dialog.isConnected) {
			const i = this.draft.boxes.findIndex((b) => b.name === boxName);
			if (i >= 0) this.boxIdx = i;
			if (this.section === "config") this.editor?.flush();
			if (this.parsed.spec || section === "config") this.section = section;
			this.render();
			this.focus();
			return;
		}
		this.draft = structuredClone(this.app.spec);
		this.original = JSON.stringify(this.app.spec);
		this.originalYaml = this.app.config;
		this.yaml = this.app.config;
		this.yamlSpec = structuredClone(this.app.spec);
		this.parsed = parseConfig(this.yaml);
		this.editor?.destroy();
		this.editor = null;
		this.section = section;
		const i = this.draft.boxes.findIndex((b) => b.name === boxName);
		this.boxIdx = i >= 0 ? i : Math.min(this.boxIdx, Math.max(0, this.draft.boxes.length - 1));
		this.pins = {};
		for (const a of Object.values(ARCHES)) this.pins[a.nixSystem] = await this.app.store.pinnedPackages(a.nixSystem);
		// It lives on the desktop with the terminals (a restart empties the desktop: put it back).
		if (!this.dialog.isConnected) this.app.desktop.append(this.dialog);
		this.render();
		this.dialog.show();
		this.place();
		this.focus();
	}

	/** First open: centred on the desktop. Later opens keep where it was moved to, pulled back on screen. */
	place() {
		const d = this.app.desktop, el = this.dialog;
		const W = d.clientWidth || 1200, H = d.clientHeight || 700;
		if (!this.placed) {
			const w = Math.min(920, W - 32), hh = Math.min(640, H - 32);
			Object.assign(el.style, { width: `${w}px`, height: `${hh}px`, left: `${Math.max(0, (W - w) / 2)}px`, top: `${Math.max(0, (H - hh) / 2)}px` });
			this.placed = true;
		} else {
			el.style.left = `${Math.max(0, Math.min(el.offsetLeft, W - 120))}px`;
			el.style.top = `${Math.max(0, Math.min(el.offsetTop, H - 40))}px`;
		}
	}

	/** Bring to the front and show as the focused window. */
	focus() {
		if (!this.dialog.open) return;
		raise(this.dialog);
		if (this.dialog.classList.contains("focused")) return;
		for (const w of this.app.windows) w.el.classList.remove("focused");
		this.dialog.classList.add("focused");
	}

	/** A terminal window took the focus. */
	blur() {
		this.dialog.classList.remove("focused");
	}

	toggleMax() {
		this.dialog.classList.toggle("max");
		this.editor?.mounted?.();
	}

	dirty() {
		return this.draft != null && (this.yaml !== this.originalYaml || JSON.stringify(this.draft) !== this.original);
	}

	onClosed() {
		this.draft = null;
		this.shown = null;
		this.editor?.destroy();
		this.editor = null;
	}

	/** Write form edits (draft) into the YAML, keeping its comments. */
	syncYaml() {
		if (!this.parsed.spec || sameSpec(this.draft, this.yamlSpec)) return;
		this.yaml = configFromSpec(this.draft, this.yaml);
		this.yamlSpec = structuredClone(this.draft);
		this.parsed = parseConfig(this.yaml);
	}

	/** The Config tab's text changed: re-check it and, if usable, make it the draft. */
	onYamlInput(text) {
		// Only while the editor is showing: its linter can flush stale text after the form took over.
		if (!this.draft || text === this.yaml || this.section !== "config") return;
		this.yaml = text;
		this.parsed = parseConfig(text);
		if (this.parsed.spec) {
			this.draft = structuredClone(this.parsed.spec);
			this.yamlSpec = structuredClone(this.parsed.spec);
		}
		this.renderChrome();
	}

	render() {
		// A change event (an input losing focus) while a click is under way: redrawing now would
		// replace the button under the pointer and the click would never land. Redraw once it has.
		// Same for a change from Tab: the focus is on its way to the next field, which a redraw now
		// would take away. Redraw on the next tick, when the focus has landed.
		if (this.pointerDown || this.changing) {
			if (!this.renderPending && !this.pointerDown) setTimeout(() => this.renderPending && this.draft && this.dialog.open && this.render());
			this.renderPending = true;
			return;
		}
		this.renderPending = false;
		// Same page as before (not another section or box): keep scroll positions and the focus.
		const shown = `${this.section}:${this.section === "boxes" ? this.boxIdx : ""}`;
		const keep = shown === this.shown ? this.snapshot() : null;
		this.shown = shown;
		this.syncYaml();
		const body = this.section === "boxes" ? this.boxesView() : this.section === "networks" ? this.networksView()
			: this.section === "ctf" ? this.ctfView() : this.section === "readme" ? this.readmeView() : this.section === "ansible" ? this.ansibleView() : this.section === "config" ? this.configView() : this.storageView();
		this.navEl = h("nav", {});
		this.footEl = h("footer", {});
		fill(this.dialog,
			this.titlebar,
			h("div", { className: "shell" }, this.navEl, h("div", { className: `body${this.section === "config" ? " full" : ""}` }, body)),
			this.footEl,
		);
		this.renderChrome();
		if (this.section === "config") this.editor.mounted();
		if (keep) this.restore(keep);
	}

	/** Where each scrolled box is and what has the focus, by DOM path, so a redraw can put them back. */
	snapshot() {
		const path = (el) => {
			const p = [];
			for (; el && el !== this.dialog; el = el.parentElement) p.unshift([...el.parentElement.children].indexOf(el));
			return el ? p : null;
		};
		const scrolls = [];
		for (const el of this.dialog.querySelectorAll("*")) if (el.scrollTop || el.scrollLeft) scrolls.push([path(el), el.scrollTop, el.scrollLeft]);
		const a = document.activeElement;
		const focus = a && a !== this.dialog && this.dialog.contains(a) && !a.closest(".cm-editor") ? {
			path: path(a), tag: a.tagName,
			sel: typeof a.selectionStart === "number" ? [a.selectionStart, a.selectionEnd, a.selectionDirection] : null,
		} : null;
		return { scrolls, focus };
	}

	restore({ scrolls, focus }) {
		const at = (p) => p.reduce((el, i) => el?.children[i], this.dialog);
		if (focus) {
			const el = at(focus.path);
			if (el?.tagName === focus.tag) {
				el.focus({ preventScroll: true });
				if (focus.sel) try { el.setSelectionRange(...focus.sel); } catch {}
			}
		}
		for (const [p, top, left] of scrolls) {
			const el = at(p);
			if (el) { el.scrollTop = top; el.scrollLeft = left; }
		}
	}

	/** Nav counts and footer (problems, Apply): redrawn on every YAML keystroke without touching the editor. */
	renderChrome() {
		const nav = (id, label) => h("button", { className: this.section === id ? "on" : "", dataset: { section: id }, onclick: () => {
			if (this.section === "config") this.editor?.flush();
			this.section = id;
			this.render();
		} }, label);
		const broken = !this.parsed.spec;
		fill(this.navEl,
			nav("boxes", `Boxes (${this.draft.boxes.length})`),
			nav("networks", `Networks (${this.draft.networks.length})`),
			nav("ctf", this.draft.ctf ? `CTF (${this.draft.ctf.challenges?.length ?? 0})` : "CTF"),
			nav("readme", "README"),
			nav("ansible", this.draft.ansible ? `Ansible (${this.draft.ansible.files?.length ?? 0})` : "Ansible"),
			nav("config", h("span", {}, "Config file", broken && h("span", { className: "badge bad", title: "Has errors" }, "!"))),
			nav("storage", "Storage"),
		);
		const errors = this.parsed.problems.filter((p) => p.severity === "error");
		const warnings = this.parsed.problems.filter((p) => p.severity !== "error");
		const structural = strip(this.draft) !== strip(JSON.parse(this.original));
		const plan = structural && !errors.length ? this.app.planApply?.(this.draft) ?? { full: "restart" } : null;
		const restarts = plan && (plan.full || plan.restart.size || plan.added.length || plan.removed.length);
		const where = (p) => h("button", { className: "link", title: "Show in the config file", onclick: () => this.showProblem(p) }, `line ${p.line}`);
		fill(this.footEl,
			errors.length
				? h("ul", { className: "problems" }, errors.slice(0, 3).map((p) => h("li", {}, where(p), " ", p.message)), errors.length > 3 && h("li", {}, `and ${errors.length - 3} more`))
				: h("span", { className: "note" },
					!this.dirty() ? "No changes." : plan ? applyNote(plan) : structural ? "Applying restarts the boxes that changed." : "Package and README changes apply to the running range.",
					warnings.length > 0 && h("span", { className: "warn" }, ` ${warnings.length} warning${warnings.length > 1 ? "s" : ""} in the config file (`, where(warnings[0]), ").")),
			h("span", { className: "spacer" }),
			h("button", { onclick: () => this.close() }, "Cancel"),
			h("button", { className: "primary", disabled: !this.dirty() || errors.length > 0, onclick: () => this.apply(structural) }, restarts ? (plan.full ? "Apply and restart" : plan.restart.size ? "Apply and restart changed boxes" : "Apply") : "Apply"),
		);
	}

	showProblem(p) {
		if (this.section !== "config") {
			this.section = "config";
			this.render();
		}
		this.editor.select(p.from, p.to);
	}

	close() {
		if (this.dirty() && !confirm("Discard your changes?")) return;
		this.dialog.close();
	}

	async apply(structural) {
		this.syncYaml();
		const { draft, yaml } = this;
		this.dialog.close();
		if (structural) await (this.app.apply ? this.app.apply(draft, yaml) : this.app.restart(draft, yaml));
		else await this.app.applyPackages(draft, yaml);
	}

	/** A form tab while the YAML doesn't parse: point at the Config tab instead of editing a stale draft. */
	blocked() {
		return h("div", { className: "blocked" },
			h("p", {}, "The config file has errors, so this form can't show it. Fix them in the config file first."),
			h("button", { className: "primary", onclick: () => { this.section = "config"; this.render(); } }, "Open the config file"));
	}

	// --- Config file --------------------------------------------------------

	configView() {
		this.editor ??= new ConfigEditor({
			text: this.yaml,
			lint: () => (this.parsed.problems ?? []),
			onChange: (text) => this.onYamlInput(text),
		});
		this.editor.setText(this.yaml);
		const file = h("input", { type: "file", accept: ".yaml,.yml,text/yaml,text/plain", hidden: true, onchange: async (e) => {
			const f = e.target.files[0];
			if (f) this.editor.setText(await f.text(), true);
		} });
		const pickFiles = h("input", { type: "file", multiple: true, hidden: true, onchange: (e) => this.importPicked(e.target.files) });
		const pickDir = h("input", { type: "file", webkitdirectory: true, hidden: true, onchange: (e) => this.importPicked(e.target.files) });
		return h("div", { className: "configview", ondragover: (e) => e.preventDefault(), ondrop: (e) => {
			if (!e.dataTransfer?.files?.length) return;
			e.preventDefault();
			this.importPicked(e.dataTransfer.files);
		} },
			h("div", { className: "toolbar" },
				h("span", { className: "hint" }, this.browsing ? "" : "The whole range as YAML. Comments are kept and travel in the link."),
				h("span", { className: "spacer" }),
				h("button", { title: "Load a .yaml file into the editor", onclick: () => file.click() }, "Open file…"),
				h("button", { title: "Import a CTF challenge or range from another format: challenge.yml (CTFd, rCDS, OpenChallSpec), kCTF, docker-compose, KYPO topology.yml and training.json, Vagrantfile, containerlab, a Dockerfile or a CTFd export; files or a .zip / .tar.gz", onclick: () => pickFiles.click() }, "Import…"),
				h("button", { title: "Import a challenge folder (or a folder of challenges)", onclick: () => pickDir.click() }, "Import folder…"),
				h("button", { className: this.browsing ? "on" : "", title: "Pick a ready-made challenge from a public repository (Google CTF, kCTF, rCDS CTFs, CyberRangeCZ, CTF Archives, or any GitHub URL)", onclick: () => { this.browsing = !this.browsing; this.render(); } }, "Browse challenges…"),
				pickFiles, pickDir,
				h("button", { title: "Save the config as range.yaml", onclick: () => download("range.yaml", this.yaml) }, "Download"),
				h("button", { className: this.showRef ? "on" : "", onclick: () => { this.showRef = !this.showRef; this.render(); } }, "Reference"),
				file),
			this.imported && h("div", { className: `imported${this.imported.error ? " bad" : ""}` },
				h("div", { className: "inline" },
					h("strong", {}, this.imported.error ? `Couldn't import: ${this.imported.error}` : `Imported ${this.imported.source ? `${this.imported.source.split(" (")[0]} ` : ""}from ${this.imported.formats.join(", ")}. Check it, then Apply.`),
					h("span", { className: "spacer" }),
					h("button", { className: "x", title: "Dismiss", onclick: () => { this.imported = null; this.render(); } }, "×")),
				this.imported.notes?.length > 0 && h("ul", {}, this.imported.notes.map((n) => h("li", {}, n)))),
			this.browsing ? this.library().dom : h("div", { className: "editorrow" }, this.editor.dom, this.showRef && reference()),
		);
	}

	/** The challenge library panel (ui/challenge-library.js), kept while Settings is open so its listing stays. */
	library() {
		return (this.challengeLibrary ??= new ChallengeLibrary({
			onClose: () => { this.browsing = false; this.render(); },
			onImport: (files, { from, url, link, skipped, notes = [] }) => this.importMap(files, {
				source: `${from} (${url})`, link,
				notes: [...notes, ...(skipped?.length ? [`Left out as too big to fetch: ${skipped.join(", ")}.`] : [])],
			}),
		}));
	}

	/** Import files picked or dropped (import/index.js) into the config editor; the notes show above it. */
	async importPicked(list) {
		if (!list?.length) return;
		try {
			await this.importMap(await readPicked([...list]));
		} catch (e) {
			console.error("import:", e);
			this.imported = { error: e.message };
			this.section = "config";
			this.render();
		}
	}

	/** Import a map of files (path -> bytes) into the config editor; `source` names where they came from, in the YAML's head. */
	async importMap(files, { source, link, notes = [] } = {}) {
		try {
			const r = await importFiles(files, { link });
			const yaml = source ? `# Source: ${source}\n${r.yaml}` : r.yaml;
			this.imported = { formats: r.formats, notes: [...notes, ...r.notes], source };
			this.section = "config";
			this.browsing = false;
			this.render();
			this.editor.setText(yaml, true);
		} catch (e) {
			console.error("import:", e);
			this.imported = { error: e.message };
			this.section = "config";
			this.render();
		}
	}

	// --- Boxes --------------------------------------------------------------

	boxesView() {
		if (!this.parsed.spec) return this.blocked();
		const boxes = this.draft.boxes;
		this.boxIdx = Math.min(this.boxIdx, boxes.length - 1);
		const list = h("ul", { className: "list" },
			boxes.map((b, i) => h("li", {},
				h("button", { className: i === this.boxIdx ? "on" : "", style: { "--vm": b.color }, onclick: () => { this.boxIdx = i; this.render(); } },
					h("span", { className: "swatch" }), h("span", {}, b.name || "(unnamed)"), h("small", {}, (b.nics ?? []).map((c) => c.ip).join(", "))))),
			h("li", {}, h("button", { className: "add", onclick: () => this.addBox() }, "+ Add box")),
		);
		const b = boxes[this.boxIdx];
		return h("div", { className: "split" }, list, b ? this.boxForm(b) : h("p", { className: "empty" }, "No boxes yet."));
	}

	addBox() {
		const d = this.draft;
		const net = d.networks[0]?.name;
		let n = d.boxes.length + 1;
		while (d.boxes.some((b) => b.name === `box${n}`)) n++;
		d.boxes.push({
			name: `box${n}`,
			distro: "alpine",
			color: PALETTE.find((c) => !d.boxes.some((b) => b.color === c)) ?? PALETTE[d.boxes.length % PALETTE.length],
			nics: net ? [{ net, ip: nextFreeIp(d, net) }] : [],
			packages: [],
		});
		this.boxIdx = d.boxes.length - 1;
		this.render();
	}

	boxForm(b) {
		const rerender = () => this.render();
		// A <label> forwards every click inside it to its first button, so only a
		// lone input/select/textarea gets one; groups of controls get a <div>
		// (clicking near the package chips used to press the first chip's ×).
		const field = (label, input, hint) => h(/^(INPUT|SELECT|TEXTAREA)$/.test(input.tagName) ? "label" : "div", { className: "field" },
			h("span", {}, label), input, hint && h("small", {}, hint));
		const others = () => ({ ...this.draft, boxes: this.draft.boxes.filter((x) => x !== b) });
		const nics = (b.nics ??= []);
		const unused = this.draft.networks.filter((n) => !nics.some((c) => c.net === n.name));
		// One row per network card: eth<i>, its network, its address.
		const nicRow = (nic, i) => {
			const sn = parseSubnet(this.draft.networks.find((n) => n.name === nic.net)?.subnet);
			return h("div", { className: "nicrow" },
				h("span", { className: "mono dev" }, `eth${i}`),
				h("select", {
					title: "Network",
					onchange: (e) => { nic.net = e.target.value; nic.ip = nextFreeIp(others(), nic.net); rerender(); },
				}, this.draft.networks.filter((n) => n.name === nic.net || !nics.some((c) => c.net === n.name))
					.map((n) => h("option", { value: n.name, selected: nic.net === n.name }, `${n.name} · ${n.subnet}`))),
				h("div", { className: "inline" },
					h("input", { value: nic.ip ?? "", className: "mono", spellcheck: false, title: sn ? `usable ${ip(sn.first)} – ${ip(sn.last)}` : "", oninput: (e) => { nic.ip = e.target.value.trim(); }, onchange: rerender }),
					h("button", { title: "Pick the next free address", onclick: () => { nic.ip = nextFreeIp(others(), nic.net); rerender(); } }, "Auto")),
				h("button", { className: "x", title: `Remove eth${i}`, onclick: () => { nics.splice(i, 1); rerender(); } }, "×"),
			);
		};
		const addNic = () => {
			const net = unused[0]?.name;
			if (!net) return;
			nics.push({ net, ip: nextFreeIp(others(), net) });
			rerender();
		};
		return h("div", { className: "form", style: { "--vm": b.color } },
			h("div", { className: "row" },
				field("Name", h("input", { value: b.name, spellcheck: false, oninput: (e) => { b.name = e.target.value.trim(); }, onchange: rerender })),
				field("Colour", h("div", { className: "swatches" },
					PALETTE.map((c) => h("button", { className: `sw${b.color === c ? " on" : ""}`, style: { "--c": c }, title: c, onclick: () => { b.color = c; rerender(); } })),
					h("input", { type: "color", value: b.color, onchange: (e) => { b.color = e.target.value; rerender(); } }))),
			),
			// A div, not field()'s label: it holds several controls.
			h("div", { className: "field" }, h("span", {}, "Network cards"), h("div", { className: "nics" },
				nics.map(nicRow),
				h("div", { className: "nicfoot" },
					h("button", { disabled: !unused.length || nics.length >= MAX_NICS, onclick: addNic,
						title: nics.length >= MAX_NICS ? `At most ${MAX_NICS} cards` : unused.length ? "" : "Already on every network" }, "+ Add network card"),
					(nics.length > 1 || b.router != null) && h("label", { className: "check" },
						// Only written to the config when it differs from the default (on with 2+ cards).
						h("input", { type: "checkbox", checked: isRouter(b), onchange: (e) => {
							b.router = e.target.checked === (nics.length > 1) ? undefined : e.target.checked;
							rerender();
						} }),
						"Route between its networks"))),
				h("small", {}, nics.length > 1
					? "Other boxes reach these networks through routing boxes automatically."
					: "One card per network. Add a second to make this box a router between networks.")),
			!b.build && field("Container image", h("input", { value: b.image ?? "", className: "mono", spellcheck: false, placeholder: "none: plain Alpine (e.g. nginx:alpine, ghcr.io/owner/name:tag)",
				oninput: (e) => { b.image = e.target.value.trim() || undefined; }, onchange: rerender }),
				"Runs a Docker/OCI image as this box: its command is the box's service, and terminals, packages and the startup script are inside it. Pulled once through the site's registry proxy and kept in this browser. Images for the box's CPU run natively; others (see Platform) run through qemu-user."),
			!b.image && this.buildField(b),
			(b.image || b.build || b.command != null || b.env || b.platform) && this.imageOptions(b),
			h("div", { className: "row" },
				field("CPU", h("select", { onchange: (e) => { b.arch = e.target.value || undefined; rerender(); } },
					// An image box without arch picks one for its image (box.js autoArch): arm64 then means "not automatic".
					(b.image || b.build) && h("option", { value: "", selected: b.arch == null }, "Automatic (x86-64 for x86-only images)"),
					Object.entries(ARCHES).map(([a, info]) => h("option", { value: (b.image || b.build) || a !== "arm64" ? a : "", selected: (b.image || b.build) && b.arch == null ? false : (normalizeArch(b.arch) ?? "arm64") === a }, info.label))),
					normalizeArch(b.arch) === "amd64"
						? "An emulated x86-64 PC (QEMU): runs x86 programs and x86_64-linux Nix packages, but takes about a minute to boot and runs several times slower."
						: (b.image || b.build) && b.arch == null
							? "ARM64 for images with an arm64 build; an emulated x86-64 PC for x86-64-only images (a minute or two more to boot, but much faster than running them under qemu-user on ARM64)."
							: (b.image || b.build)
								? "ARM64 Linux compiled to WebAssembly: boots in seconds. Images for other CPUs run through qemu-user, slowly."
								: "ARM64 Linux compiled to WebAssembly: boots in seconds. Choose x86-64 for programs only built for Intel/AMD."),
				this.memoryField(b, field),
				field("Base system", h("select", { onchange: (e) => { b.distro = e.target.value; rerender(); } },
					[...new Set(["alpine", b.distro ?? "alpine"])].map((d) => h("option", { value: d, selected: (b.distro ?? "alpine") === d }, d === "alpine" ? "Alpine Linux" : d))),
					b.image || b.build ? "The box's own system, under the image." : "Alpine is the only one for now.")),
			field("Nix packages", h("div", { className: "pkgfield" },
				h("div", { className: "chips" },
					(b.packages ?? []).map((p) => this.chip(b, p)),
					!(b.packages ?? []).length && h("span", { className: "muted" }, "No packages yet.")),
				this.picker.setBox(b),
			), h("span", {}, `Searches every package nixpkgs has shipped (the nixpkgs-multiverse index trynix.dev uses); this box fetches ${ARCHES[normalizeArch(b.arch) ?? "arm64"].nixSystem} builds from cache.nixos.org. Packages marked pinned come from this site's own nixpkgs. `,
				(b.image || b.build) && getBackend() === "local"
					? "GUI apps (e.g. wireshark) open as windows on the page; this box runs on your computer, so they run at its speed. X11 apps (e.g. xterm) also need xwayland-satellite."
					: normalizeArch(b.arch) === "amd64"
					? "GUI apps need an ARM64 box: x86-64 boxes have no display yet (container boxes on your computer do)."
					: "GUI apps (e.g. wireshark) open as windows on the page, with Vulkan where the browser has WebGPU; X11 apps (e.g. xterm) also need xwayland-satellite. Wireshark needs 1536 MiB of memory.")),
			this.filesField(b),
			field("Host LAN", lanControl(b, true, rerender, this.draft.networks.filter((n) => nics.some((c) => c.net === n.name) && n.hostLan != null && n.hostLan !== false).map((n) => n.name)),
				"Reach your computer's own network from this box, through the local helper (see Networks > Your computer). As its networks follows the Networks section; a list takes CIDRs such as 192.168.1.0/24."),
			field("Startup script", h("textarea", { rows: 4, spellcheck: false, value: b.init ?? "", oninput: (e) => { b.init = e.target.value || undefined; }, onchange: rerender }),
				"Runs as root once the network is up, detached (services it starts keep running)."),
			h("div", { className: "danger" },
				h("button", { onclick: () => { this.draft.boxes.splice(this.boxIdx, 1); rerender(); } }, `Remove ${b.name || "box"}`)),
		);
	}

	/**
	 * Files written into the box at boot: per file its path, mode and owner,
	 * and its bytes as text (content:) or base64 (base64:), typed or
	 * uploaded. An upload that is UTF-8 text becomes content:, anything
	 * else base64:.
	 */
	filesField(b, { ansible = false } = {}) {
		const files = b.files ?? [];
		const setFiles = (list) => {
			if (list.length) b.files = list;
			else delete b.files;
		};
		const editor = this.filesEditor(files, setFiles, ansible ? { relative: true, ext: ".yml", folder: true } : { web: true });
		if (ansible) return h("div", { className: "field" }, h("span", {}, "Project files"), editor,
			h("small", {}, "The playbook and everything beside it, at paths relative to the project: roles/web/tasks/main.yml, templates/, group_vars/all.yml, ansible.cfg. Each box the playbook targets gets a copy in /etc/webrange/ansible. They travel in the range link, so keep them small."));
		return h("div", { className: "field" }, h("span", {}, "Files"), editor,
			h("small", {}, `Written at boot${b.image ? " inside the image" : ""}, after packages are linked and before ${b.image ? "the image's command and " : ""}the startup script. Mode in octal (default 644); owner is user or user:group (default root). Files travel in the range link, so keep them small, or give a web address to download them from at boot.`));
	}

	/**
	 * A list of files (a box's files:, an Ansible project's, a build's
	 * context:): rows of path, mode, owner (absolute paths only) and bytes.
	 * `relative`: paths relative to a folder, no owner; `ext` for new files'
	 * names; `folder`: an Add folder button. `setFiles(list)` stores it.
	 */
	filesEditor(files, setFiles, { relative = false, ext = "", folder = false, web = false } = {}) {
		const rerender = () => this.render();
		const opt = (f, k, v) => {
			if (v) f[k] = v;
			else delete f[k];
		};
		// Big files' bytes stay out of the form (a textarea of megabytes stalls every redraw) until asked for.
		this.shownFiles ??= new WeakSet();
		const fileRow = (f, i) => {
			const kind = f.url != null ? "url" : f.base64 != null ? "base64" : "text";
			const binary = kind === "base64";
			const size = kind === "url" ? 0 : binary ? base64Size(f.base64) : new TextEncoder().encode(f.content ?? "").length;
			const valid = !binary || isBase64Text(f.base64);
			// Whether the bytes read as text (the Text form): decoded once per value, and only for files small enough to show.
			const asTextOk = !binary ? true : valid && size <= 1 << 20 ? decodedText(f) != null : valid;
			const big = binary ? size > 1024 : size > 16384;
			const shown = !big || this.shownFiles.has(f);
			const upload = h("input", { type: "file", hidden: true, onchange: async (e) => {
				const file = e.target.files[0];
				if (!file) return;
				const data = new Uint8Array(await file.arrayBuffer());
				const t = asText(data);
				delete f.content;
				delete f.base64;
				delete f.url;
				if (t != null) { if (t) f.content = t; }
				else f.base64 = bytesToBase64(data, 76);
				if (!f.path || /^(\/root\/)?file\d+(\.yml)?$/.test(f.path)) f.path = relative ? file.name : `/root/${file.name}`;
				rerender();
			} });
			const setKind = (to) => {
				if (to === kind) return;
				if (to === "url") {
					delete f.content;
					delete f.base64;
					f.url = "";
				} else if (to === "base64") {
					const data = new TextEncoder().encode(f.content ?? "");
					delete f.content;
					delete f.url;
					f.base64 = bytesToBase64(data, 76);
				} else if (kind === "url") {
					delete f.url;
				} else {
					const text = decodedText(f);
					if (text == null) return rerender(); // not text after all: stays base64
					delete f.base64;
					if (text) f.content = text;
				}
				rerender();
			};
			const toggle = (on) => {
				if (on) this.shownFiles.add(f);
				else this.shownFiles.delete(f);
				rerender();
			};
			const what = kind === "url" ? "downloaded when the box boots"
				: !valid ? "not valid base64"
				: `${size.toLocaleString()} bytes${size > 32768 ? ": big files make long links (a web address keeps it short)" : ""}`;
			return h("div", { className: "filerow" },
				h("div", { className: relative ? "filehead noowner" : "filehead" },
					h("input", { value: f.path ?? "", className: "mono path", spellcheck: false, placeholder: relative ? `relative/path${ext}` : "/absolute/path", "aria-label": "Path",
						oninput: (e) => { f.path = e.target.value.trim(); }, onchange: rerender }),
					h("input", { value: f.mode ?? "", className: "mono mode", spellcheck: false, placeholder: "644", title: "Mode, in octal (default 644)", "aria-label": "Mode",
						onchange: (e) => { opt(f, "mode", e.target.value.trim()); rerender(); } }),
					!relative && h("input", { value: f.owner ?? "", className: "mono owner", spellcheck: false, placeholder: "root", title: "Owner: user or user:group (default root)", "aria-label": "Owner",
						onchange: (e) => { opt(f, "owner", e.target.value.trim()); rerender(); } }),
					h("button", { className: "x", title: `Remove ${f.path || "file"}`, onclick: () => { setFiles(files.filter((_, j) => j !== i)); rerender(); } }, "×")),
				h("div", { className: "filebar" },
					h("select", { title: "Where the file's bytes come from", "aria-label": "Content form", onchange: (e) => setKind(e.target.value) },
						h("option", { value: "text", selected: kind === "text", disabled: binary && !asTextOk }, "Text"),
						h("option", { value: "base64", selected: binary }, "Base64 (binary)"),
						(web || kind === "url") && h("option", { value: "url", selected: kind === "url" }, "Web address")),
					h("button", { title: "Fill this file from one on your computer", onclick: () => upload.click() }, "Upload…"),
					upload,
					h("small", {}, what),
					big && kind !== "url" && h("button", { className: "link", onclick: () => toggle(!shown) }, shown ? "Hide" : binary ? "Show base64" : "Show text")),
				kind === "url"
					? h("input", { type: "url", value: f.url ?? "", className: "mono", spellcheck: false, placeholder: "https://example.com/tool", "aria-label": "Web address",
						title: "Fetched by this page when the box boots: the server must allow other sites to fetch it (CORS), as GitHub (raw files, releases) does",
						oninput: (e) => { f.url = e.target.value.trim(); }, onchange: rerender })
					: shown && h("textarea", { rows: Math.min(8, Math.max(2, ((binary ? f.base64 : f.content) ?? "").split("\n", 9).length)), spellcheck: false, "aria-label": binary ? "Base64" : "Content",
						value: (binary ? f.base64 : f.content) ?? "", placeholder: binary ? "base64" : "(empty file)",
						oninput: (e) => { opt(f, binary ? "base64" : "content", e.target.value); }, onchange: rerender }),
			);
		};
		const addFile = () => {
			let n = files.length + 1;
			const name = (k) => (relative ? `file${k}${ext}` : `/root/file${k}`);
			while (files.some((f) => f.path === name(n))) n++;
			setFiles([...files, { path: name(n) }]);
			rerender();
		};
		// A whole folder at once (an Ansible project's roles/, templates/ ...), each file at its path in it.
		const pickFolder = folder && h("input", { type: "file", hidden: true, webkitdirectory: true, multiple: true, onchange: async (e) => {
			const picked = [...e.target.files];
			if (!picked.length) return;
			const list = [...files];
			for (const file of picked) {
				const rel = (file.webkitRelativePath || file.name).split("/").slice(1).join("/") || file.name;
				if (/(^|\/)\.(git|svn)\//.test(rel) || rel.includes("/.vagrant/")) continue;
				const data = new Uint8Array(await file.arrayBuffer());
				const t = asText(data);
				const f = { path: rel, ...(t != null ? (t ? { content: t } : {}) : { base64: bytesToBase64(data, 76) }) };
				const i = list.findIndex((x) => x.path === rel);
				if (i >= 0) list[i] = f;
				else list.push(f);
			}
			setFiles(list);
			rerender();
		} });
		return h("div", { className: "files" }, files.map(fileRow), h("div", { className: "inline" },
			h("button", { onclick: addFile }, "+ Add file"),
			folder && h("button", { title: "Add every file in a folder on your computer, at its path in the folder", onclick: () => pickFolder.click() }, "Add folder…"), pickFolder || null));
	}

	/** A box's `build:`: its Dockerfile, build context, build args and target stage (or a button to start one). */
	buildField(b) {
		const rerender = () => this.render();
		const field = (label, control, help) => h("label", { className: "field" }, h("span", {}, label), control, help && h("small", {}, help));
		if (!b.build) {
			return h("div", { className: "field" }, h("span", {}, "Dockerfile build"),
				h("div", {}, h("button", { onclick: () => {
					delete b.image;
					b.build = { dockerfile: "FROM alpine:3.20\nRUN echo built > /built.txt\nCMD [\"sleep\", \"infinity\"]\n" };
					rerender();
				} }, "Build the image from a Dockerfile…")),
				h("small", {}, "Instead of pulling an image, build one in the page from a Dockerfile and its files."));
		}
		const bd = b.build;
		const args = Object.entries(bd.args ?? {});
		const setArgs = (pairs) => {
			if (pairs.length) bd.args = Object.fromEntries(pairs);
			else delete bd.args;
		};
		const argRow = ([k, v], i) => h("div", { className: "envrow argrow" },
			h("input", { value: k, className: "mono", spellcheck: false, placeholder: "NAME", "aria-label": "Build arg name",
				onchange: (e) => { const p = Object.entries(bd.args ?? {}); p[i][0] = e.target.value.trim(); setArgs(p); rerender(); } }),
			h("span", { className: "eq" }, "="),
			h("input", { value: v, className: "mono", spellcheck: false, "aria-label": `${k} value`,
				oninput: (e) => { bd.args[k] = e.target.value; }, onchange: rerender }),
			h("button", { className: "x", title: `Remove ${k}`, onclick: () => { setArgs(Object.entries(bd.args).filter((_, j) => j !== i)); rerender(); } }, "×"));
		const addArg = () => {
			let n = args.length + 1;
			while (bd.args?.[`ARG${n}`] != null) n++;
			bd.args = { ...(bd.args ?? {}), [`ARG${n}`]: "" };
			rerender();
		};
		return h("div", { className: "buildopts" },
			field("Dockerfile", h("textarea", { rows: Math.min(16, Math.max(5, (bd.dockerfile ?? "").split("\n").length + 1)), className: "mono", spellcheck: false, value: bd.dockerfile ?? "",
				oninput: (e) => { bd.dockerfile = e.target.value; }, onchange: rerender }),
				"Built in the page, step by step, each step cached in this browser like pulled layers: the build runs once, and a change reruns it from the changed step. RUN steps reach the internet through this site's build egress; the result runs like a pulled image."),
			h("div", { className: "field ctxfiles" }, h("span", {}, "Build context"),
				this.filesEditor(bd.context ?? [], (list) => {
					if (list.length) bd.context = list;
					else delete bd.context;
				}, { relative: true, folder: true }),
				h("small", {}, "The files COPY and ADD take, by their path in the context (app.py, src/main.c). They travel in the range link, so keep them small.")),
			h("div", { className: "row" },
				h("div", { className: "field" }, h("span", {}, "Build args"),
					h("div", { className: "envs" }, args.map(argRow), h("div", {}, h("button", { onclick: addArg }, "+ Add build arg"))),
					h("small", {}, "Values for the Dockerfile's ARGs, like docker build --build-arg.")),
				field("Target stage", h("input", { value: bd.target ?? "", className: "mono", spellcheck: false, placeholder: "the last stage",
					oninput: (e) => { bd.target = e.target.value.trim() || undefined; }, onchange: rerender }),
					"The stage to build, like docker build --target.")),
			h("div", {}, h("button", { onclick: () => { delete b.build; rerender(); } }, "Stop building: plain box or pulled image")),
		);
	}

	/** Memory: the usual sizes, or any 64–4096 MiB (a size the config sets that isn't in the list is offered as itself). */
	memoryField(b, field) {
		const cur = b.memoryMiB;
		const sizes = [...new Set([...MEMORY, ...(cur != null ? [cur] : [])])].sort((x, y) => x - y);
		const custom = this.customMemory === b || (cur != null && !MEMORY.includes(cur));
		const select = h("select", { onchange: (e) => {
			const v = e.target.value;
			this.customMemory = v === "custom" ? b : null;
			if (v === "") delete b.memoryMiB;
			else if (v !== "custom") b.memoryMiB = Number(v);
			this.render();
		} },
			h("option", { value: "", selected: cur == null && !custom }, `Default (${DEFAULT_MEMORY} MiB)`),
			sizes.map((m) => h("option", { value: m, selected: cur === m && !(this.customMemory === b) }, `${m} MiB`)),
			h("option", { value: "custom", selected: this.customMemory === b }, "Other…"));
		const input = custom && h("input", { type: "number", min: 64, max: 4096, step: 1, value: cur ?? "", className: "mono", title: "MiB, 64 to 4096",
			oninput: (e) => { const n = e.target.valueAsNumber; if (Number.isFinite(n)) b.memoryMiB = Math.round(n); else delete b.memoryMiB; },
			onchange: () => this.render() });
		// A <label> (only its first control gets forwarded clicks, and that's the select).
		return h("label", { className: "field" }, h("span", {}, "Memory"), h("div", { className: "inline" }, select, input),
			h("small", {}, "Guest RAM. GUI apps such as Wireshark need 1536 MiB."));
	}

	/** An image box's command, environment and platform (shown with an image, or when the config sets them). */
	imageOptions(b) {
		const rerender = () => this.render();
		const isList = Array.isArray(b.command);
		// The form picked with no command yet is remembered until one is typed.
		const shell = b.command != null ? !isList : this.shellCommand === b;
		const cmdText = b.command == null ? "" : isList ? joinArgs(b.command) : b.command;
		const setCmd = (text, list) => {
			if (!text.trim()) delete b.command;
			else b.command = list ? splitArgs(text) : text;
		};
		const env = Object.entries(b.env ?? {});
		const setEnv = (pairs) => {
			if (pairs.length) b.env = Object.fromEntries(pairs);
			else delete b.env;
		};
		const envRow = ([k, v], i) => h("div", { className: "envrow" },
			h("input", { value: k, className: "mono", spellcheck: false, placeholder: "NAME", "aria-label": "Variable name",
				onchange: (e) => { const p = Object.entries(b.env ?? {}); p[i][0] = e.target.value.trim(); setEnv(p); rerender(); } }),
			h("span", { className: "eq" }, "="),
			h("input", { value: v, className: "mono", spellcheck: false, placeholder: "value", "aria-label": `Value of ${k}`,
				oninput: (e) => { b.env[k] = e.target.value; }, onchange: rerender }),
			h("button", { className: "x", title: `Remove ${k}`, onclick: () => { setEnv(Object.entries(b.env).filter((_, j) => j !== i)); rerender(); } }, "×"));
		const addEnv = () => {
			let n = env.length + 1;
			while (b.env?.[`VAR${n}`] != null) n++;
			b.env = { ...(b.env ?? {}), [`VAR${n}`]: "" };
			rerender();
		};
		return h("div", { className: "imageopts" },
			h("div", { className: "field" }, h("span", {}, "Command"),
				h("div", { className: "inline" },
					h("select", { title: "How the command is written in the config", "aria-label": "Command form",
						onchange: (e) => { this.shellCommand = e.target.value === "sh" ? b : null; setCmd(cmdText, e.target.value === "list"); rerender(); } },
						h("option", { value: "list", selected: !shell }, "Arguments"),
						h("option", { value: "sh", selected: shell }, "Shell (sh -c)")),
					h("input", { value: cmdText, className: "mono", spellcheck: false, placeholder: "the image's own CMD",
						onchange: (e) => { setCmd(e.target.value, !shell); rerender(); } })),
				h("small", {}, "Replaces the image's CMD; its ENTRYPOINT stays (like docker run IMAGE COMMAND). Arguments are split like a shell would, with quotes; Shell runs the line with sh -c.")),
			h("div", { className: "field" }, h("span", {}, "Environment"),
				h("div", { className: "envs" }, env.map(envRow),
					h("div", {}, h("button", { onclick: addEnv }, "+ Add variable"))),
				h("small", {}, "For the image's command, terminals and startup script, like docker run -e. They win over the image's own.")),
			h("label", { className: "field" }, h("span", {}, "Platform"),
				h("input", { value: b.platform ?? "", className: "mono", spellcheck: false, list: "webrange-platforms",
					placeholder: `the box's CPU (${normalizeArch(b.arch) ?? "arm64"})`,
					onchange: (e) => { b.platform = e.target.value.trim() || undefined; rerender(); } }),
				h("datalist", { id: "webrange-platforms" }, PLATFORMS.map((p) => h("option", { value: p }))),
				h("small", {}, "Which image of a multi-platform image to run. One the box's CPU can't run natively runs through qemu-user.")),
		);
	}

	chip(b, p) {
		const el = h("span", { className: "chip" }, p,
			h("button", { title: `Remove ${p}`, onclick: () => { b.packages = b.packages.filter((x) => x !== p); this.render(); } }, "×"));
		const system = ARCHES[normalizeArch(b.arch) ?? "arm64"].nixSystem;
		const key = `${system} ${p}`;
		if (!this.problems.has(key)) this.problems.set(key, PackageSearch.problem(p, this.pins[system] ?? {}, system));
		this.problems.get(key).then((why) => {
			if (!why) return;
			el.classList.add("bad");
			el.title = why;
		});
		return el;
	}

	// --- Ansible ------------------------------------------------------------

	/** Ansible provisioning (ansible.js): the ansible: section's playbook, project files, groups and vars. */
	ansibleView() {
		if (!this.parsed.spec) return this.blocked();
		const d = this.draft;
		const rerender = () => this.render();
		const intro = h("p", { className: "hint" }, "Provision boxes with an Ansible playbook as they boot, the way KYPO and Vagrant ranges set up their machines. Each box a play targets fetches Ansible (Nix, about 140 MB once per browser) and runs its own part as root (ansible-playbook --limit <box>, connection local), after its packages and files and before its startup script. The inventory is the range: every box with its address, the groups below, and a group per network. KYPO and Vagrant imports fill this in.");
		const toggle = h("label", { className: "check" },
			h("input", { type: "checkbox", checked: !!d.ansible, onchange: (e) => {
				if (e.target.checked) d.ansible = { files: [{ path: "site.yml", content: "- hosts: all\n  tasks:\n    - name: Say hello\n      ansible.builtin.copy:\n        dest: /etc/motd\n        content: \"Provisioned by Ansible on {{ inventory_hostname }}\\n\"\n" }] };
				else if (!d.ansible?.files?.length || confirm("Remove the Ansible section and its files?")) delete d.ansible;
				else e.target.checked = true;
				rerender();
			} }), " Provision boxes with Ansible");
		if (!d.ansible) return h("div", {}, intro, toggle);
		const ans = d.ansible;
		const opt = (o, k, v) => {
			if (v === "" || v == null || (typeof v === "object" && !Object.keys(v).length)) delete o[k];
			else o[k] = v;
		};
		const yml = (ans.files ?? []).map((f) => f.path).filter((p) => /\.ya?ml$/.test(p ?? "") && !/(^|\/)(group_vars|host_vars|roles|vars|defaults|handlers|tasks|meta|molecule)\//.test(p));
		const main = playbookOf(ans);
		let targets = null;
		try {
			targets = targetsOf(d, (t) => {
				const doc = parseDocument(t);
				if (doc.errors.length) throw doc.errors[0];
				return doc.toJS();
			});
		} catch {}
		// Groups: one row each, its name and a checkbox per box and per other group.
		const own = ans.groups ?? {};
		const setGroups = (g) => opt(ans, "groups", g);
		const renameGroup = (old, name) => {
			const next = {};
			for (const [k, v] of Object.entries(own)) next[k === old ? name : k] = v.map((m) => (m === old ? name : m));
			setGroups(next);
		};
		const groupRow = ([g, members]) => h("div", { className: "grouprow" },
			h("div", { className: "inline" },
				h("input", { value: g, className: "mono", spellcheck: false, "aria-label": "Group name", onchange: (e) => { renameGroup(g, e.target.value.trim()); rerender(); } }),
				h("button", { className: "x", title: `Remove group ${g}`, onclick: () => {
					const next = { ...own };
					delete next[g];
					for (const k of Object.keys(next)) next[k] = next[k].filter((m) => m !== g);
					setGroups(next);
					rerender();
				} }, "×")),
			h("div", { className: "reqs" },
				[...d.boxes.map((b) => b.name), ...Object.keys(own).filter((x) => x !== g)].map((m) => h("label", { className: "check" },
					h("input", { type: "checkbox", checked: members.includes(m), onchange: (e) => {
						own[g] = e.target.checked ? [...members, m] : members.filter((x) => x !== m);
						rerender();
					} }), " ", Object.hasOwn(own, m) && !d.boxes.some((b) => b.name === m) ? h("i", {}, m) : m))),
		);
		const addGroup = () => {
			let n = Object.keys(own).length + 1;
			while (Object.hasOwn(own, `group${n}`)) n++;
			setGroups({ ...own, [`group${n}`]: [] });
			rerender();
		};
		// Vars: a string stays a string; anything else is shown and read back as YAML flow (JSON) text.
		const vars = Object.entries(ans.vars ?? {});
		const show = (v) => (typeof v === "string" ? v : JSON.stringify(v));
		const read = (text, was) => {
			if (typeof was === "string" || was == null) return text;
			try { return JSON.parse(text); } catch { return text; }
		};
		const setVars = (pairs) => opt(ans, "vars", Object.fromEntries(pairs));
		const varRow = ([k, v], i) => h("div", { className: "envrow" },
			h("input", { value: k, className: "mono", spellcheck: false, placeholder: "name", "aria-label": "Variable name",
				onchange: (e) => { const p = Object.entries(ans.vars ?? {}); p[i][0] = e.target.value.trim(); setVars(p); rerender(); } }),
			h("span", { className: "eq" }, "="),
			h("input", { value: show(v), className: "mono", spellcheck: false, placeholder: "value", "aria-label": `Value of ${k}`,
				onchange: (e) => { ans.vars[k] = read(e.target.value, v); rerender(); } }),
			h("button", { className: "x", title: `Remove ${k}`, onclick: () => { setVars(vars.filter((_, j) => j !== i)); rerender(); } }, "×"));
		const addVar = () => {
			let n = vars.length + 1;
			while (ans.vars?.[`var${n}`] != null) n++;
			ans.vars = { ...(ans.vars ?? {}), [`var${n}`]: "" };
			rerender();
		};
		const nets = d.networks.map((n) => netGroup(n.name));
		return h("div", { className: "ansibleview" },
			intro, toggle,
			h("label", { className: "field" }, h("span", {}, "Playbook"),
				h("select", { onchange: (e) => { opt(ans, "playbook", e.target.value); rerender(); } },
					h("option", { value: "", selected: !ans.playbook }, `Default${main && !ans.playbook ? ` (${main})` : ""}`),
					[...new Set([...yml, ...(ans.playbook ? [ans.playbook] : [])])].map((p) => h("option", { value: p, selected: ans.playbook === p }, p))),
				h("small", {}, targets == null ? "The playbook doesn't parse yet."
					: targets.size ? `Runs on ${[...targets].join(", ")}. ${d.boxes.some((b) => targets.has(b.name) && normalizeArch(b.arch) === "amd64") ? "x86-64 boxes can't run Ansible yet; give them arm64. " : ""}`
					: "Its plays target no box: check their hosts: lines against the box and group names.")),
			h("label", { className: "field" }, h("span", {}, "Limit"),
				h("input", { value: ans.limit ?? "", className: "mono", spellcheck: false, placeholder: "every box its plays target (e.g. web:db, all:!attacker)",
					onchange: (e) => { opt(ans, "limit", e.target.value.trim()); rerender(); } }),
				h("small", {}, "Only the boxes this host pattern names run the playbook, like ansible-playbook --limit.")),
			this.filesField(ans, { ansible: true }),
			h("div", { className: "field" }, h("span", {}, "Groups"),
				h("div", { className: "groups" }, Object.entries(own).map(groupRow),
					h("div", {}, h("button", { onclick: addGroup }, "+ Add group"))),
				h("small", {}, `Plays name them in hosts:, e.g. hosts: web. Members are boxes or other groups (in italics: they become children). Every network is a group too${nets.length ? ` (${nets.join(", ")})` : ""}, and all is every box.`)),
			h("div", { className: "field" }, h("span", {}, "Variables"),
				h("div", { className: "envs" }, vars.map(varRow),
					h("div", {}, h("button", { onclick: addVar }, "+ Add variable"))),
				h("small", {}, "Extra vars (ansible-playbook -e): they win over every other variable. A value other than text is written as JSON, e.g. [1, 2] or true.")),
		);
	}

	// --- README -------------------------------------------------------------

	/** The range's readme: (Markdown), shown in its README window; written here with a live preview. */
	readmeView() {
		if (!this.parsed.spec) return this.blocked();
		const d = this.draft;
		const preview = h("article", { className: "readme preview" });
		const show = () => fill(preview, d.readme ? markdown(d.readme) : h("p", { className: "muted" }, "Nothing yet: with no README, the range has no README window."));
		show();
		return h("div", { className: "readmeview" },
			h("p", { className: "hint" }, "Notes for whoever opens this range, in its README window: what it's for, where to start, how to exploit it. Markdown: # headings, lists, ``` code ```, [links](https://…) and ![pictures](https://…). Importing a challenge with a README.md fills this in, pictures and all. It travels in the link, so keep it to text."),
			h("div", { className: "split2" },
				h("label", { className: "field" }, h("span", {}, "README"),
					h("textarea", { className: "mono", rows: 24, spellcheck: true, value: d.readme ?? "", placeholder: "# My range\n\nStart on attacker: the target is at 10.10.0.20.",
						oninput: (e) => {
							const t = e.target.value;
							if (t.trim()) d.readme = t.endsWith("\n") ? t : `${t}\n`;
							else delete d.readme;
							show();
						}, onchange: () => this.renderChrome() })),
				h("div", { className: "field" }, h("span", {}, "Preview"), preview)));
	}

	// --- CTF ----------------------------------------------------------------

	/** CTF mode (ctf.js): the ctf: section's title, description and challenges, every key of each. */
	ctfView() {
		if (!this.parsed.spec) return this.blocked();
		const d = this.draft;
		const rerender = () => this.render();
		const toggle = h("label", { className: "check" },
			h("input", { type: "checkbox", checked: !!d.ctf, onchange: (e) => {
				if (e.target.checked) d.ctf = { challenges: [] };
				else if (!d.ctf?.challenges?.length || confirm("Remove the CTF section and its challenges?")) delete d.ctf;
				else e.target.checked = true;
				rerender();
			} }), " This range is a CTF");
		const intro = h("p", { className: "hint" }, "A CTF range has a Challenges window where players read each challenge and submit its flag. Flags are checked in the page, kept as SHA-256 hashes so the link doesn't show them, and progress is kept in the player's browser. Import a CTFd, kCTF, rCDS, docker-compose, KYPO, Vagrant or containerlab challenge from Config file > Import, or ",
			h("button", { className: "link", onclick: () => { this.section = "config"; this.browsing = true; this.render(); } }, "browse ready-made challenges"), ".");
		if (!d.ctf) return h("div", {}, intro, toggle);
		const ctf = d.ctf;
		const cs = (ctf.challenges ??= []);
		const opt = (o, k, v) => {
			if (v === "" || v == null || (Array.isArray(v) && !v.length)) delete o[k];
			else o[k] = v;
		};
		this.chalIdx = Math.max(0, Math.min(this.chalIdx ?? 0, cs.length - 1));
		const field = (label, input, hint) => h(/^(INPUT|SELECT|TEXTAREA)$/.test(input.tagName) ? "label" : "div", { className: "field" },
			h("span", {}, label), input, hint && h("small", {}, hint));
		const c = cs[this.chalIdx];
		const form = c && h("div", { className: "form ctfform", style: { "--vm": "#e8590c" } },
			h("div", { className: "row" },
				field("Name", h("input", { value: c.name ?? "", oninput: (e) => {
					const old = c.name;
					c.name = e.target.value;
					for (const x of cs) if (x.requires) x.requires = x.requires.map((r) => (r === old ? c.name : r));
				}, onchange: rerender })),
				field("Category", h("input", { value: c.category ?? "", placeholder: "web, pwn, recon…", list: "webrange-ctf-cats", onchange: (e) => { opt(c, "category", e.target.value.trim()); rerender(); } })),
				field("Points", h("input", { type: "number", min: 0, step: 1, value: c.points ?? "", className: "mono", onchange: (e) => {
					const n = e.target.valueAsNumber;
					opt(c, "points", Number.isFinite(n) ? Math.max(0, Math.round(n)) : undefined);
					rerender();
				} })),
			),
			h("datalist", { id: "webrange-ctf-cats" }, [...new Set(cs.map((x) => x.category).filter(Boolean))].map((x) => h("option", { value: x }))),
			field("Description", h("textarea", { rows: 4, value: c.description ?? "", oninput: (e) => opt(c, "description", e.target.value), onchange: rerender }), "The task, as players see it."),
			h("div", { className: "row" },
				field("Box", h("select", { onchange: (e) => { opt(c, "box", e.target.value); rerender(); } },
					h("option", { value: "", selected: !c.box }, "None"),
					[...new Set([...d.boxes.map((b) => b.name), c.box].filter(Boolean))].map((n) => h("option", { value: n, selected: c.box === n }, n))),
					"Where it runs: players get its address and a terminal or web browser there."),
				field("Connection", h("input", { value: c.connection ?? "", className: "mono", spellcheck: false, placeholder: "nc target 1337, http://target/", onchange: (e) => { opt(c, "connection", e.target.value.trim()); rerender(); } })),
			),
			this.flagsField(c, field),
			field("Hints", h("div", { className: "hintlist" },
				(c.hints ?? []).map((t, i) => h("div", { className: "inline" },
					h("textarea", { rows: 1, value: t, "aria-label": `Hint ${i + 1}`, oninput: (e) => { c.hints[i] = e.target.value; }, onchange: rerender }),
					h("button", { className: "x", title: "Remove hint", onclick: () => { c.hints.splice(i, 1); opt(c, "hints", c.hints); rerender(); } }, "×"))),
				h("div", {}, h("button", { onclick: () => { c.hints = [...(c.hints ?? []), "Hint"]; rerender(); } }, "+ Add hint"))),
				"Players show them one at a time."),
			field("Requires", h("div", { className: "reqs" },
				cs.filter((x) => x !== c).map((x) => h("label", { className: "check" },
					h("input", { type: "checkbox", checked: (c.requires ?? []).includes(x.name), onchange: (e) => {
						const set = new Set(c.requires ?? []);
						if (e.target.checked) set.add(x.name);
						else set.delete(x.name);
						opt(c, "requires", cs.filter((y) => set.has(y.name)).map((y) => y.name));
						rerender();
					} }), " ", x.name)),
				cs.length < 2 && h("span", { className: "muted" }, "No other challenges.")),
				"It stays locked until these are solved."),
			h("div", { className: "danger" },
				h("button", { onclick: () => { cs.splice(this.chalIdx, 1); rerender(); } }, `Remove ${c.name || "challenge"}`)),
		);
		const list = h("ul", { className: "list" },
			cs.map((x, i) => h("li", {},
				h("button", { className: i === this.chalIdx ? "on" : "", style: { "--vm": "#e8590c" }, onclick: () => { this.chalIdx = i; rerender(); } },
					h("span", { className: "swatch" }), h("span", {}, x.name || "(unnamed)"), h("small", {}, String(x.points ?? 0))))),
			h("li", {}, h("button", { className: "add", onclick: () => {
				let n = cs.length + 1;
				while (cs.some((x) => x.name === `Challenge ${n}`)) n++;
				cs.push({ name: `Challenge ${n}`, points: 100, flags: [] });
				this.chalIdx = cs.length - 1;
				rerender();
			} }, "+ Add challenge")));
		return h("div", { className: "ctfview" },
			intro, toggle,
			h("div", { className: "row" },
				h("label", { className: "field" }, h("span", {}, "Title"), h("input", { value: ctf.title ?? "", placeholder: "Challenges", onchange: (e) => { opt(ctf, "title", e.target.value.trim()); rerender(); } }))),
			h("label", { className: "field" }, h("span", {}, "Description"),
				h("textarea", { rows: 3, value: ctf.description ?? "", placeholder: "What players are told before they start", oninput: (e) => opt(ctf, "description", e.target.value), onchange: rerender })),
			h("h3", {}, "Challenges"),
			h("div", { className: "split" }, list, form ?? h("p", { className: "empty" }, "No challenges yet.")));
	}

	/** A challenge's flags: each kept hashed (sha256:), as a regex: or in plain text; new ones are hashed unless asked not to. */
	flagsField(c, field) {
		const rerender = () => this.render();
		const flags = c.flags ?? [];
		const kind = (f) => (HASH_RE.test(f) ? "hashed" : String(f).startsWith("regex:") ? "regex" : "plain");
		const input = h("input", { className: "mono", spellcheck: false, placeholder: "flag{…} or regex:<pattern>", "aria-label": "New flag",
			onkeydown: (e) => { if (e.key === "Enter") add(); } });
		const plain = h("input", { type: "checkbox" });
		const add = () => {
			const v = input.value.trim();
			if (!v) return;
			const f = v.startsWith("regex:") || v.startsWith("sha256:") || plain.checked ? v : hashFlag(v, !!c.caseInsensitive);
			c.flags = [...new Set([...flags, f])];
			rerender();
		};
		return field("Flags", h("div", { className: "flags" },
			flags.map((f, i) => h("div", { className: "flagrow" },
				h("code", { title: f }, f),
				h("small", {}, kind(f)),
				kind(f) === "plain" && h("button", { title: "Keep it as a hash, so the link doesn't show it", onclick: () => { c.flags[i] = hashFlag(f, !!c.caseInsensitive); rerender(); } }, "Hash"),
				h("button", { className: "x", title: "Remove flag", onclick: () => { c.flags = flags.filter((_, j) => j !== i); rerender(); } }, "×"))),
			!flags.length && h("span", { className: "bad" }, "No flags yet: players can't solve it."),
			h("div", { className: "inline" }, input, h("button", { onclick: add }, "Add flag")),
			h("label", { className: "check" }, plain, " Keep the new flag in plain text"),
			h("label", { className: "check" },
				h("input", { type: "checkbox", checked: !!c.caseInsensitive, onchange: (e) => {
					if (e.target.checked) c.caseInsensitive = true;
					else delete c.caseInsensitive;
					rerender();
				} }), " Any letter case (hash flags added after this)")),
			"Flags are hashed with SHA-256 as you add them; a regex: flag must match the whole answer.");
	}

	// --- Networks -----------------------------------------------------------

	networksView() {
		if (!this.parsed.spec) return this.blocked();
		const d = this.draft;
		const rerender = () => this.render();
		return h("div", {},
			h("p", { className: "hint" }, "Each network is one switched LAN (a tcpip.js bridge). Boxes on it get their address by DHCP from the bridge, which takes the last usable address."),
			h("table", { className: "nets" },
				h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Subnet"), h("th", {}, "Bridge"), h("th", {}, "Host LAN"), h("th", {}, "Boxes"), h("th", {}))),
				h("tbody", {}, d.networks.map((n) => {
					const sn = parseSubnet(n.subnet);
					const users = d.boxes.filter((b) => b.nics?.some((c) => c.net === n.name));
					return h("tr", {},
						h("td", {}, h("input", { value: n.name, spellcheck: false, oninput: (e) => {
							const old = n.name;
							n.name = e.target.value.trim();
							for (const b of d.boxes) for (const c of b.nics ?? []) if (c.net === old) c.net = n.name;
						}, onchange: rerender })),
						h("td", {}, h("input", { value: n.subnet, className: "mono", spellcheck: false, oninput: (e) => { n.subnet = e.target.value.trim(); }, onchange: rerender })),
						h("td", { className: "mono" }, sn ? sn.bridge : "–"),
						h("td", {}, lanControl(n, false, rerender)),
						h("td", {}, users.map((b) => h("span", { className: "tag", style: { "--vm": b.color } }, b.name))),
						h("td", {}, h("button", { disabled: users.length > 0, title: users.length ? "Move its boxes first" : "Remove network", onclick: () => { d.networks.splice(d.networks.indexOf(n), 1); rerender(); } }, "Remove")),
					);
				})),
			),
			h("button", { className: "add", onclick: () => {
				let i = d.networks.length + 1;
				while (d.networks.some((n) => n.name === `net${i}`)) i++;
				const used = new Set(d.networks.map((n) => parseSubnet(n.subnet)?.net));
				let third = 10;
				while (used.has(((10 << 24) | (10 << 16) | (third << 8)) >>> 0)) third += 10;
				d.networks.push({ name: `net${i}`, subnet: `10.10.${third}.0/24` });
				rerender();
			} }, "+ Add network"),
			this.hostView(),
		);
	}

	/** The running range's helper status (it changes while Settings is open). */
	renderHostStatus() {
		const el = this.hostStatusEl;
		if (!el?.isConnected) return;
		const hn = this.app.hostNet, st = this.app.helper, local = this.app.local;
		const d = local?.docker;
		const waits = [hn && "Host LAN and forwards", local && "boxes on your computer"].filter(Boolean).join(" and ");
		fill(el,
			!st ? h("p", { className: "muted" }, "Not in use: the running range has no host LAN, forwards or boxes on your computer.")
				: st.up ? h("p", { className: "ok" }, "Helper connected.",
					hn ? ` Your computer's networks: ${hn.lan.map((c) => c.text).join(", ") || "none found"}; boxes may reach ${st.hello.allow.join(", ") || "nothing"}.` : "")
				: h("p", { className: "warn" }, `Helper not connected (${st.error ?? "connecting"}) at ${st.url}. ${waits} wait for it.`),
			st?.up && local && (d?.error ? h("p", { className: "warn" }, `Boxes on your computer: ${d.error}.`)
				: h("p", { className: "ok" }, `Boxes on your computer: ${dockerText(d)}, running ${[...local.boxes.keys()].join(", ") || "none"}.`)),
			...hostWarnings(hn).map((w) => h("p", { className: "warn" }, w)));
	}

	/**
	 * Your computer: the optional local helper (hostnet.js) that host LAN
	 * and port forwards go through, its address, its status, and forwards.
	 */
	hostView() {
		const d = this.draft;
		const rerender = () => this.render();
		queueMicrotask(() => this.renderHostStatus());
		const fwds = d.forwards ?? [];
		const setFwds = (list) => {
			if (list.length) d.forwards = list;
			else delete d.forwards;
		};
		const fwdRow = (f, i) => h("tr", {},
			h("td", {}, h("input", { type: "number", min: 1, max: 65535, value: f.port ?? "", className: "mono", oninput: (e) => { f.port = Number(e.target.value) || undefined; }, onchange: rerender })),
			h("td", {}, h("select", { onchange: (e) => { f.box = e.target.value; rerender(); } },
				[...new Set([...d.boxes.map((b) => b.name), f.box])].filter(Boolean).map((n) => h("option", { value: n, selected: f.box === n }, n)))),
			h("td", {}, h("input", { value: f.to ?? "", className: "mono", spellcheck: false, placeholder: "22 or host:port", oninput: (e) => { f.to = e.target.value.trim(); }, onchange: rerender })),
			h("td", {}, h("button", { title: "Remove forward", onclick: () => { fwds.splice(i, 1); setFwds(fwds); rerender(); } }, "Remove")));
		return h("div", { className: "hostsec" },
			h("h3", {}, "Your computer"),
			h("p", { className: "hint" }, "Optional. Run the local helper on your computer (",
				h("code", {}, "nix run github:echap1/webrange#helper"), " or ", h("code", {}, "node helper/webrange-helper.mjs"),
				") and boxes can reach your real LAN (Host LAN above, or per box), and ports on your computer can forward into the range. Browsers can't open network connections themselves; the helper does it for the page, only for WebRange pages, and only to your own subnets unless you start it with --allow."),
			this.backendField(),
			h("label", { className: "field" }, h("span", {}, "Helper address"),
				h("input", { value: d.helper ?? "", placeholder: DEFAULT_HELPER, className: "mono", spellcheck: false, oninput: (e) => { d.helper = e.target.value.trim() || undefined; }, onchange: rerender })),
			(this.hostStatusEl = h("div", { className: "hoststatus" })),
			h("div", { className: "field" }, h("span", {}, "Port forwards"),
				fwds.length ? h("table", { className: "nets fwds" },
					h("thead", {}, h("tr", {}, h("th", {}, "localhost port"), h("th", {}, "From box"), h("th", {}, "To"), h("th", {}))),
					h("tbody", {}, fwds.map(fwdRow))) : h("p", { className: "muted" }, "None."),
				h("button", { className: "add", disabled: !d.boxes.length, onclick: () => {
					let port = 2222;
					while (fwds.some((f) => Number(f.port) === port)) port++;
					fwds.push({ port, box: d.boxes[0].name, to: "22" });
					setFwds(fwds);
					rerender();
				} }, "+ Add forward"),
				h("small", {}, "localhost:port on your computer reaches To from that box: a port on the box itself, or host:port it can reach. Only programs on your computer can use them.")),
		);
	}

	/**
	 * Where container image boxes run (local.js): a choice of this browser,
	 * not part of the range (a shared link runs wherever its viewer chose).
	 */
	backendField() {
		const cur = getBackend(), running = this.app.backend;
		const eng = getEngine(), runningEng = this.app.local?.pref ?? eng;
		return h("div", { className: "field" }, h("span", {}, "Container boxes run"),
			h("div", { className: "backends" }, Object.entries(BACKENDS).map(([k, b]) =>
				h("label", { className: "radio", title: b.doc },
					h("input", { type: "radio", name: "backend", value: k, checked: cur === k, onchange: () => { setBackend(k); this.render(); } }),
					h("span", {}, b.label), h("small", {}, ` ${b.doc}`)))),
			cur === "local" && h("div", { className: "backends engines" }, h("span", {}, "In"), Object.entries(ENGINES).map(([k, b]) =>
				h("label", { className: "radio", title: b.doc },
					h("input", { type: "radio", name: "engine", value: k, checked: eng === k, onchange: () => { setEngine(k); this.render(); } }),
					h("span", {}, b.label), h("small", {}, ` ${b.doc}`)))),
			(cur !== running || (running === "local" && eng !== runningEng)) && h("p", { className: "warn" }, "Applies when the range restarts. ",
				h("button", { onclick: () => this.app.reboot() }, "Restart the range now")),
			h("small", {}, "A choice of this browser, not saved in the range: a shared link runs wherever its viewer picked. Boxes with image: or build: run as containers on your computer through the helper (below): in Docker if you have it, or in the helper's own small VM, which needs nothing installed (macOS: Apple's Virtualization framework; Linux: QEMU; Windows: WSL2 or QEMU). Plain boxes and ones Ansible provisions stay in the browser, and both kinds share the range's networks."));
	}

	// --- Storage ------------------------------------------------------------

	storageView() {
		const out = h("div", {}, h("p", {}, "Loading…"));
		Promise.all([this.app.store.info(), this.app.store.mode === "opfs" || this.app.images?.mode === "opfs" ? usage.summary().catch(() => null) : null]).then(([info, kept]) => {
			const st = this.app.store;
			fill(out, 
				h("dl", { className: "facts" },
					h("dt", {}, "Nix store"), h("dd", {}, info.mode === "opfs"
						? h("span", { className: "ok" }, "Origin private file system (kept on this device)")
						: h("span", { className: "warn" }, "Memory only: this browser gave the page no OPFS (private window or blocked site data), so packages download again next visit")),
					info.mode === "opfs" && h("dt", {}, "Eviction"),
					info.mode === "opfs" && h("dd", {}, info.persisted ? h("span", { className: "ok" }, "Persistent: the browser won't evict it")
						: h("span", {}, h("span", { className: "warn" }, "Best-effort: the browser may evict it under storage pressure. "),
							h("button", { onclick: async () => { await st.requestPersist(); this.render(); } }, "Ask to keep it"))),
					h("dt", {}, "Store paths"), h("dd", {}, String(info.paths)),
					kept && h("dt", {}, "Kept here"), kept && h("dd", {}, `Nix packages ${kept.nix.count ? `${mb(kept.nix.bytes)} (${kept.nix.count} paths)` : "none"}, image layers ${kept.oci.count ? `${mb(kept.oci.bytes)} (${kept.oci.count})` : "none"}`),
					h("dt", {}, "Site storage"), h("dd", {}, info.usage == null ? "unknown" : `${mb(info.usage)} used of ${mb(info.quota)}`),
				),
				kept && h("label", { className: "field" }, h("span", {}, "Storage limit (GB)"),
					h("input", { type: "number", min: 0, step: 0.5, value: getLimitGB(), style: "width: 6em", onchange: async (e) => {
						const v = e.target.value.trim();
						setLimitGB(v === "" ? null : Math.max(0, Number(v) || 0));
						await usage.settle();
						this.render();
					} }),
					h("small", {}, ` Past this, the packages and image layers no range has used for longest are deleted (they download again if a range needs them). Never those of the range running in any open tab. 0 for no limit; default ${defaultLimitGB()} on this device. A choice of this browser, not saved in the range.`)),
				info.mode === "opfs" && h("button", { onclick: async () => {
					if (!confirm("Delete every Nix package kept in this browser? Running boxes keep what they use until the range restarts.")) return;
					await st.clear();
					this.render();
					this.app.onStoreChanged?.();
				} }, "Clear Nix store"),
				h("h3", {}, "Container images"),
				h("p", { className: "muted" }, this.app.images?.mode === "opfs"
					? "Image layers are kept in the origin private file system, by digest; a tag is asked of the registry once, then pinned in this browser until you refresh it."
					: "Memory only: images download again next visit."),
				h("div", { className: "row" },
					h("button", { onclick: async () => {
						await this.app.images.forgetTags();
						alert("Tags will be looked up again the next time the range starts (Apply and restart, or reload). Unchanged layers aren't downloaded again.");
					} }, "Look up image tags again"),
					h("button", { onclick: async () => {
						if (!confirm("Delete every container image kept in this browser? Running image boxes may lose files until the range restarts.")) return;
						await this.app.images.clear();
						this.render();
					} }, "Clear images")),
			);
		});
		return out;
	}
}

/** Problems with the running helper setup worth showing: forwards that failed, LANs that clash with range networks. */
/** One line on the Docker local boxes run in (local.js LocalDocker.docker). */
export function dockerText(d) {
	if (!d) return "waiting for the helper";
	if (d.engine !== "vm") return `your Docker ${d.version ?? "?"} (${d.os}/${d.arch})`;
	const what = `the helper's VM (${[d.backend, d.detail].filter(Boolean).join(": ")}; ${d.os}/${d.arch}${d.arch === "arm64" ? `, amd64 images via ${d.x86}` : ""})`;
	return d.state === "ready" ? `${what}, Docker ${d.version}` : d.state === "starting" ? `${what}, starting${d.progress ? `: ${d.progress}` : ""}` : `${what}, starts when a box needs it`;
}

export function hostWarnings(hn) {
	if (!hn?.link.up) return [];
	const out = [];
	for (const [port, f] of hn.forwards) if (f.state === "failed") out.push(`Forward ${port}: ${f.error}`);
	if (hn.mapsLan) for (const c of hn.clashes) out.push(`Your network ${c.lan} overlaps range network ${c.net} (${c.subnet}): those addresses stay in the range. Change the range's subnet to reach them.`);
	return out;
}

/**
 * A hostLan: control for a network or box: off / your computer's networks
 * (true) / a list of CIDRs; boxes also have "as its networks" (unset).
 */
function lanControl(obj, isBox, rerender, inheritedFrom = []) {
	const v = obj.hostLan;
	const mode = v === undefined ? (isBox ? "inherit" : "off") : v === false ? "off" : v === true ? "lan" : "list";
	const set = (m) => {
		if (m === "inherit" || (m === "off" && !isBox)) delete obj.hostLan;
		else if (m === "off") obj.hostLan = false;
		else if (m === "lan") obj.hostLan = true;
		else obj.hostLan = Array.isArray(v) ? v : [];
		rerender();
	};
	return h("div", { className: "inline lanctl" },
		h("select", { title: "Host LAN", onchange: (e) => set(e.target.value) },
			isBox && h("option", { value: "inherit", selected: mode === "inherit" }, inheritedFrom.length ? `As its networks (on, from ${inheritedFrom.join(", ")})` : "As its networks (off)"),
			h("option", { value: "off", selected: mode === "off" }, "Off"),
			h("option", { value: "lan", selected: mode === "lan" }, "Your computer's networks"),
			h("option", { value: "list", selected: mode === "list" }, "These ranges…")),
		mode === "list" && h("input", { value: (v ?? []).join(", "), className: "mono", spellcheck: false, placeholder: "192.168.1.0/24, 10.0.0.5",
			oninput: (e) => { obj.hostLan = e.target.value.split(/[\s,]+/).filter(Boolean); }, onchange: rerender }));
}

/** Every config key, from SCHEMA, as a compact reference beside the editor. */
function reference() {
	const rows = [];
	const walk = (schema, depth) => {
		for (const [k, sub] of Object.entries(schema.map)) {
			const list = sub.type === "list";
			const type = list ? (sub.of.type === "map" ? "list" : `list of ${sub.of.type}s`) : sub.type === "map" && sub.map ? "section" : sub.enum ? [...new Set(sub.enum.map((a) => normalizeArch(a) ?? a))].join(" | ")
				: sub.type === "args" ? "list or string" : sub.type === "lan" ? "true | false | list of CIDRs" : sub.type === "map" && sub.any ? "NAME: value lines" : sub.type === "integer" ? (sub.min === sub.max ? String(sub.min) : `${sub.min}–${sub.max}`) : sub.type;
			rows.push(h("div", { className: "ref", style: { paddingLeft: `${depth * 12}px` } },
				h("code", {}, `${k}:`), " ", h("small", {}, type),
				(schema.required ?? []).includes(k) && h("small", { className: "req" }, " required"),
				sub.doc && h("div", { className: "doc" }, sub.doc)));
			if (list && sub.of.type === "map") walk(sub.of, depth + 1);
			else if (sub.type === "map" && sub.map) walk(sub, depth + 1);
		}
	};
	walk(SCHEMA, 0);
	const copy = (text, btn) => navigator.clipboard?.writeText(text).then(() => { btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy"), 1200); });
	return h("aside", { className: "reference" },
		h("h3", {}, "Settings"),
		h("p", { className: "doc" }, "Every key here is also in the Boxes and Networks forms, and form edits are written back here."),
		rows,
		h("h3", {}, "Examples"),
		h("p", { className: "doc" }, "Boxes to paste under boxes:."),
		EXAMPLES.map((ex) => h("div", { className: "refex" },
			h("strong", {}, ex.title), h("button", { title: "Copy to the clipboard", onclick: (e) => copy(ex.yaml + "\n", e.currentTarget) }, "Copy"),
			h("div", { className: "doc" }, ex.doc),
			h("pre", {}, ex.yaml))));
}

/** Bytes as text, if they are UTF-8 with no NULs (a text file); else null. */
/** Bytes in a base64 value (line breaks ignored), without decoding it. */
function base64Size(b64) {
	const t = String(b64 ?? "").replace(/\s+/g, "");
	return Math.max(0, Math.floor((t.length * 3) / 4) - (t.endsWith("==") ? 2 : t.endsWith("=") ? 1 : 0));
}

const isBase64Text = (s) => {
	const t = String(s ?? "").replace(/\s+/g, "");
	return t.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(t);
};

/** A base64 file's bytes as text (null if they aren't UTF-8 text), decoded once per value. */
const decoded = new WeakMap();
function decodedText(f) {
	const c = decoded.get(f);
	if (c && c.b64 === f.base64) return c.text;
	let text = null;
	try {
		text = asText(fileBytes(f));
	} catch {}
	decoded.set(f, { b64: f.base64, text });
	return text;
}

function asText(bytes) {
	if (bytes.includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

function download(name, text) {
	const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/yaml" })), download: name });
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const ip = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
