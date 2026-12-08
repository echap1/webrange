// The Settings dialog: the range's configuration, edited on a draft copy.
//
//   Boxes     add / remove boxes; per box: name, colour, network, address,
//             memory, Nix packages, startup script
//   Networks  add / remove networks and set their subnets
//   Storage   where the shared Nix store lives, keeping it, clearing it
//
// Apply checks the draft (rangeProblems) and then either applies package
// changes to the running boxes in place, or, when anything else changed
// (boxes, addresses, networks, memory, scripts), restarts the range in
// the page with the new spec. Either way the range link is updated.

import { fill, h, mb } from "./dom.js";
import { PackageSearch } from "./package-search.js";
import { PALETTE, nextFreeIp, parseSubnet, rangeProblems } from "../range.js";

const MEMORY = [128, 256, 512, 1024, 2048];
const strip = (spec) => JSON.stringify({ ...spec, boxes: spec.boxes.map(({ packages, ...b }) => b) });

export class Settings {
	/**
	 * @param {object} app { spec, store, applyPackages(draft), restart(draft) }
	 */
	constructor(app) {
		this.app = app;
		this.dialog = h("dialog", { className: "settings", onclose: () => this.onClosed() });
		this.dialog.addEventListener("cancel", (e) => {
			if (this.dirty() && !confirm("Discard your changes?")) e.preventDefault();
		});
		document.body.append(this.dialog);
		this.section = "boxes";
		this.boxIdx = 0;
		this.picker = new PackageSearch({ pins: () => this.app.store.pinnedPackages(), onChange: () => this.render() });
		/** package spec -> Promise of why no box can fetch it (null: fine or unknown). */
		this.problems = new Map();
	}

	/** Open on a box (by name) or a section ("boxes" | "networks" | "storage"). */
	async open(boxName = null, section = "boxes") {
		this.draft = structuredClone(this.app.spec);
		this.original = JSON.stringify(this.app.spec);
		this.section = section;
		const i = this.draft.boxes.findIndex((b) => b.name === boxName);
		this.boxIdx = i >= 0 ? i : Math.min(this.boxIdx, Math.max(0, this.draft.boxes.length - 1));
		this.pins = await this.app.store.pinnedPackages();
		this.render();
		this.dialog.showModal();
	}

	dirty() {
		return this.draft && JSON.stringify(this.draft) !== this.original;
	}

	onClosed() {
		this.draft = null;
	}

	render() {
		const nav = (id, label) => h("button", { className: this.section === id ? "on" : "", onclick: () => { this.section = id; this.render(); } }, label);
		const body = this.section === "boxes" ? this.boxesView() : this.section === "networks" ? this.networksView() : this.storageView();
		const problems = rangeProblems(this.draft);
		const structural = strip(this.draft) !== strip(JSON.parse(this.original));
		fill(this.dialog, 
			h("header", {}, h("h2", {}, "Range settings"), h("button", { className: "ctl", title: "Close", onclick: () => this.close() }, "×")),
			h("div", { className: "shell" },
				h("nav", {}, nav("boxes", `Boxes (${this.draft.boxes.length})`), nav("networks", `Networks (${this.draft.networks.length})`), nav("storage", "Storage")),
				h("div", { className: "body" }, body),
			),
			h("footer", {},
				problems.length
					? h("ul", { className: "problems" }, problems.slice(0, 3).map((p) => h("li", {}, p)), problems.length > 3 && h("li", {}, `and ${problems.length - 3} more`))
					: h("span", { className: "note" }, !this.dirty() ? "No changes." : structural ? "Applying restarts every box (Nix packages stay cached)." : "Package changes apply to the running boxes."),
				h("span", { className: "spacer" }),
				h("button", { onclick: () => this.close() }, "Cancel"),
				h("button", { className: "primary", disabled: !this.dirty() || problems.length > 0, onclick: () => this.apply(structural) }, structural ? "Apply and restart" : "Apply"),
			),
		);
	}

	close() {
		if (this.dirty() && !confirm("Discard your changes?")) return;
		this.dialog.close();
	}

	async apply(structural) {
		const draft = this.draft;
		this.dialog.close();
		if (structural) await this.app.restart(draft);
		else await this.app.applyPackages(draft);
	}

	// --- Boxes --------------------------------------------------------------

	boxesView() {
		const boxes = this.draft.boxes;
		this.boxIdx = Math.min(this.boxIdx, boxes.length - 1);
		const list = h("ul", { className: "list" },
			boxes.map((b, i) => h("li", {},
				h("button", { className: i === this.boxIdx ? "on" : "", style: { "--vm": b.color }, onclick: () => { this.boxIdx = i; this.render(); } },
					h("span", { className: "swatch" }), h("span", {}, b.name || "(unnamed)"), h("small", {}, b.nics?.[0]?.ip ?? "")))),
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
		const nic = b.nics?.[0];
		const sn = nic && parseSubnet(this.draft.networks.find((n) => n.name === nic.net)?.subnet);
		const netSelect = h("select", {
			onchange: (e) => {
				const v = e.target.value;
				b.nics = v ? [{ net: v, ip: nextFreeIp({ ...this.draft, boxes: this.draft.boxes.filter((x) => x !== b) }, v) }] : [];
				rerender();
			},
		}, h("option", { value: "" }, "(no network)"), this.draft.networks.map((n) => h("option", { value: n.name, selected: nic?.net === n.name }, `${n.name} · ${n.subnet}`)));
		return h("div", { className: "form", style: { "--vm": b.color } },
			h("div", { className: "row" },
				field("Name", h("input", { value: b.name, spellcheck: false, oninput: (e) => { b.name = e.target.value.trim(); }, onchange: rerender })),
				field("Colour", h("div", { className: "swatches" },
					PALETTE.map((c) => h("button", { className: `sw${b.color === c ? " on" : ""}`, style: { "--c": c }, title: c, onclick: () => { b.color = c; rerender(); } })),
					h("input", { type: "color", value: b.color, onchange: (e) => { b.color = e.target.value; rerender(); } }))),
			),
			h("div", { className: "row" },
				field("Network", netSelect),
				field("Address", h("div", { className: "inline" },
					h("input", { value: nic?.ip ?? "", disabled: !nic, className: "mono", spellcheck: false, oninput: (e) => { nic.ip = e.target.value.trim(); }, onchange: rerender }),
					h("button", { disabled: !nic, title: "Pick the next free address", onclick: () => { nic.ip = nextFreeIp({ ...this.draft, boxes: this.draft.boxes.filter((x) => x !== b) }, nic.net); rerender(); } }, "Auto")),
					sn ? `usable ${ip(sn.first)} – ${ip(sn.last)}` : null),
				field("Memory", h("select", { onchange: (e) => { b.memoryMiB = Number(e.target.value); rerender(); } },
					MEMORY.map((m) => h("option", { value: m, selected: (b.memoryMiB ?? 256) === m }, `${m} MiB`)))),
			),
			field("Nix packages", h("div", { className: "pkgfield" },
				h("div", { className: "chips" },
					(b.packages ?? []).map((p) => this.chip(b, p)),
					!(b.packages ?? []).length && h("span", { className: "muted" }, "No packages yet.")),
				this.picker.setBox(b),
			), "Searches every package nixpkgs has shipped (the nixpkgs-multiverse index trynix.dev uses); boxes fetch aarch64-linux builds from cache.nixos.org. Packages marked pinned come from this site's own nixpkgs."),
			field("Startup script", h("textarea", { rows: 4, spellcheck: false, value: b.init ?? "", oninput: (e) => { b.init = e.target.value || undefined; }, onchange: rerender }),
				"Runs as root once the network is up, detached (services it starts keep running)."),
			h("div", { className: "danger" },
				h("button", { onclick: () => { this.draft.boxes.splice(this.boxIdx, 1); rerender(); } }, `Remove ${b.name || "box"}`)),
		);
	}

	chip(b, p) {
		const el = h("span", { className: "chip" }, p,
			h("button", { title: `Remove ${p}`, onclick: () => { b.packages = b.packages.filter((x) => x !== p); this.render(); } }, "×"));
		if (!this.problems.has(p)) this.problems.set(p, PackageSearch.problem(p, this.pins));
		this.problems.get(p).then((why) => {
			if (!why) return;
			el.classList.add("bad");
			el.title = why;
		});
		return el;
	}

	// --- Networks -----------------------------------------------------------

	networksView() {
		const d = this.draft;
		const rerender = () => this.render();
		return h("div", {},
			h("p", { className: "hint" }, "Each network is one switched LAN (a tcpip.js bridge). Boxes on it get their address by DHCP from the bridge, which takes the last usable address."),
			h("table", { className: "nets" },
				h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Subnet"), h("th", {}, "Bridge"), h("th", {}, "Boxes"), h("th", {}))),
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
		);
	}

	// --- Storage ------------------------------------------------------------

	storageView() {
		const out = h("div", {}, h("p", {}, "Loading…"));
		this.app.store.info().then((info) => {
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
					h("dt", {}, "Site storage"), h("dd", {}, info.usage == null ? "unknown" : `${mb(info.usage)} used of ${mb(info.quota)}`),
				),
				info.mode === "opfs" && h("button", { onclick: async () => {
					if (!confirm("Delete every Nix package kept in this browser? Running boxes keep what they use until the range restarts.")) return;
					await st.clear();
					this.render();
					this.app.onStoreChanged?.();
				} }, "Clear Nix store"),
			);
		});
		return out;
	}
}

const ip = (n) => `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
