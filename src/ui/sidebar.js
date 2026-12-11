// The status sidebar on the left: one tab per box (colour, name, address,
// state), and for the selected box its details and the status of its Nix
// packages, with download progress while they install. Editing lives in
// Settings; this panel shows what is running.

import { fill, h, mb } from "./dom.js";
import { isRouter } from "../range.js";
import { dockerText, hostWarnings } from "./settings.js";

const BOX_STATE = {
	booting: "booting",
	pulling: "pulling",
	starting: "starting VM",
	building: "building",
	installing: "installing",
	provisioning: "provisioning",
	running: "running",
	failed: "failed",
	stopped: "stopped",
};
const PROVISION = {
	queued: "waits for its packages",
	running: "running the playbook…",
	ok: "done",
	failed: "failed",
};
const PKG_STATE = {
	queued: "queued",
	resolving: "resolving",
	downloading: "downloading",
	linking: "linking",
	ready: "ready",
	failed: "failed",
};

export class Sidebar {
	/**
	 * @param {HTMLElement} root
	 * @param {object} app  { boxes, store, newWindow(box), newTab(box), uploadTo(box), boxMenu(box), openSettings(boxName?) }
	 */
	constructor(root, app) {
		this.root = root;
		this.app = app;
		this.selected = null;
		this.tabsEl = h("div", { className: "boxtabs", role: "tablist", "aria-label": "Boxes" });
		this.detailEl = h("div", { className: "detail" });
		this.storeEl = h("footer", { className: "storeline" });
		this.hostEl = h("footer", { className: "hostline", hidden: true });
		this.backendEl = h("footer", { className: "backendline", hidden: true });
		root.replaceChildren(h("h2", {}, "Boxes"), this.tabsEl, this.detailEl, this.backendEl, this.hostEl, this.storeEl);
		this.unsubs = [];
	}

	/** Show a (new) set of boxes. */
	setBoxes(boxes) {
		for (const u of this.unsubs) u();
		this.unsubs = [];
		this.tabs = new Map();
		fill(this.tabsEl, );
		for (const box of boxes) {
			const tab = {
				state: h("span", { className: "pill" }),
				ip: h("small", { title: box.nics.map((c, i) => `eth${i} ${c.ip} (${c.net})`).join("\n") }, box.nic ? box.nic.ip + (box.nics.length > 1 ? ` +${box.nics.length - 1}` : "") : "offline"),
			};
			tab.el = h("button", { className: "boxtab", role: "tab", style: { "--vm": box.color }, onclick: () => (this.app.mobile?.on ? this.app.mobile.openBox(box) : this.select(box)), ondblclick: () => this.app.newWindow(box) },
				h("span", { className: "swatch" }),
				h("span", { className: "who" }, h("b", {}, box.name), tab.ip),
				tab.state,
			);
			tab.el.contextItems = () => this.app.boxMenu(box);
			this.tabs.set(box, tab);
			this.tabsEl.append(tab.el);
			const fn = () => this.render(box);
			box.listeners.add(fn);
			this.unsubs.push(() => box.listeners.delete(fn));
			this.render(box);
		}
		if (!boxes.length) this.tabsEl.append(h("p", { className: "empty" }, "No boxes. Add one in Settings."));
		this.select(boxes.find((b) => b.name === this.selected?.name) ?? boxes[0] ?? null);
	}

	select(box) {
		this.selected = box;
		for (const [b, t] of this.tabs ?? []) {
			t.el.classList.toggle("on", b === box);
			t.el.setAttribute("aria-selected", b === box);
		}
		this.renderDetail();
	}

	render(box) {
		const t = this.tabs.get(box);
		if (!t) return;
		const pending = [...box.packages.values()].filter((p) => !["ready", "failed"].includes(p.state)).length;
		t.state.textContent = (box.state === "installing" || box.state === "pulling") && box.progress?.total
			? `${Math.round((100 * (box.progress.bytes || 0)) / (box.progress.totalBytes || 1))}%`
			: box.state === "building" && box.build?.total ? `building ${box.build.step}/${box.build.total}`
			: BOX_STATE[box.state] ?? box.state;
		t.state.dataset.state = box.state;
		t.el.title = pending ? `${pending} package(s) still installing` : "";
		if (box === this.selected) this.renderDetail();
	}

	renderDetail() {
		const box = this.selected;
		if (!box) return void fill(this.detailEl, );
		const p = box.progress;
		const pct = p ? (p.totalBytes ? (100 * p.bytes) / p.totalBytes : p.total ? (100 * p.done) / p.total : 100) : 0;
		const pkgs = [...box.packages];
		const progress = p && h("div", { className: "progress" },
			h("div", { className: "bar", style: { "--vm": box.color } }, h("i", { style: { width: `${pct.toFixed(1)}%` } })),
			h("small", {}, box.state === "pulling"
				? (p.total ? `${p.done}/${p.total} layers · ${mb(p.bytes)} of ${mb(p.totalBytes)}` : "asking the registry…")
				: p.total ? `${p.done}/${p.total} store paths · ${mb(p.bytes)} of ${mb(p.totalBytes)}` : "already in the store"),
		);
		const img = box.image;
		const arch = img?.platform?.architecture;
		const plat = img ? [img.platform.os, arch, img.platform.variant].filter(Boolean).join("/") : "";
		fill(this.detailEl, 
			h("div", { className: "dhead", style: { "--vm": box.color } },
				h("b", {}, box.name),
				h("span", { className: "pill", dataset: { state: box.state } }, BOX_STATE[box.state] ?? box.state),
			),
			box.error && h("p", { className: "err" }, box.error),
			box.state === "starting" && h("p", { className: "muted" }, `The helper's VM: ${box.vmStatus ?? "starting"}. Once, while the helper runs.`),
			box.state === "booting" && box.arch === "amd64" && !box.local && h("p", { className: "muted" }, "x86-64 boxes boot an emulated PC: this takes about a minute. ",
				box.isImage && "With Docker on your computer, image boxes can run there instead, at full speed (Settings > Networks > Your computer)."),
			h("dl", {},
				...(box.nics.length ? box.nics.flatMap((c, i) => [
					h("dt", { className: "mono" }, `eth${i}`),
					h("dd", { title: box.macOf(i) }, h("span", { className: "mono" }, c.ip), ` on ${c.net}`),
				]) : [h("dt", {}, "Network"), h("dd", {}, "none")]),
				box.nics.length > 1 && h("dt", {}, "Routing"), box.nics.length > 1 && h("dd", {}, isRouter(box.spec) ? "forwards between its networks" : "off"),
				h("dt", {}, "CPU"), h("dd", { title: box.autoArched ? "The image is x86-64 only, so the box is a whole x86-64 PC (faster than qemu-user once up). Set arch: arm64 to run it under qemu-user instead." : "" }, box.archInfo.label, box.autoArched ? h("small", {}, " · for its x86-64 image") : ""),
				h("dt", {}, "Memory"), h("dd", {}, box.local ? "as Docker allows" : `${box.spec.memoryMiB ?? 256} MiB`),
				box.provision && h("dt", {}, "Ansible"),
				box.provision && h("dd", { className: "ansible", dataset: { state: box.provision.state }, title: [box.provision.error, `Output: ${box.isImage ? "(in the image) " : ""}/var/log/webrange-ansible.log`].filter(Boolean).join("\n") },
					PROVISION[box.provision.state] ?? box.provision.state,
					box.provision.recap ? h("small", {}, ` · ${box.provision.recap.replace(/ (unreachable|rescued|ignored)=0/g, "")}`) : "",
					box.provision.secs != null ? h("small", {}, ` · ${box.provision.secs} s`) : ""),
			),
			box.provision?.state === "failed" && h("p", { className: "err" }, box.provision.error, h("br"), h("small", {}, "The whole output is in /var/log/webrange-ansible.log on the box.")),
			h("div", { className: "actions" },
				h("button", { onclick: () => this.app.newWindow(box) }, "New window"),
				h("button", { title: "A web browser window whose requests go out from this box", onclick: () => this.app.newBrowser(box) }, "Web browser"),
				h("button", { title: "Upload files from your computer into the box's terminal's directory (or drop them on a terminal)", onclick: () => this.app.uploadTo(box) }, "Upload…"),
				h("button", { onclick: () => this.app.openSettings(box.name) }, "Configure…"),
			),
			box.isImage && h("h3", {}, "Container image"),
			box.state === "building" && box.build && h("div", { className: "progress build" },
				h("div", { className: "bar", style: { "--vm": box.color } }, h("i", { style: { width: `${box.build.total ? ((100 * Math.max(0, box.build.step - 1)) / box.build.total).toFixed(1) : 0}%` } })),
				h("small", {}, box.build.total ? `Step ${box.build.step}/${box.build.total}: ` : "", h("span", { className: "mono" }, box.build.text ?? "")),
				box.build.output && h("pre", { className: "buildout" }, box.build.output)),
			box.isImage && h("dl", { className: "image" },
				h("dt", {}, "Image"), h("dd", { className: "mono", title: img?.digest ?? "" }, box.spec.image ?? "built from its Dockerfile"),
				img && h("dt", {}, "Platform"),
				img && h("dd", {}, plat, arch && arch !== box.arch && !box.local ? h("small", {}, " · emulated (qemu-user)") : ""),
				img && h("dt", {}, "Size"), img && h("dd", {}, `${mb(img.size)} in ${img.layers.length} layer${img.layers.length === 1 ? "" : "s"}`),
				img && h("dt", {}, "Command"),
				img && h("dd", { className: "mono", title: box.local ? "ENTRYPOINT + CMD: the container's own (docker logs)" : "ENTRYPOINT + CMD; output in /var/log/webrange-image.log (host side)" },
					[...(img.config?.Entrypoint ?? []), ...(img.config?.Cmd ?? [])].join(" ") || "none"),
				box.spec.build && box.buildLog && h("dt", {}, "Build log"),
				box.spec.build && box.buildLog && h("dd", {}, h("span", { className: "mono" }, "/var/log/webrange-build.log"), " in the box"),
			),
			box.state === "pulling" && progress,
			h("h3", {}, "Nix packages"),
			box.state !== "pulling" && progress,
			pkgs.length
				? h("ul", { className: "pkgs" }, pkgs.map(([name, st]) =>
					h("li", { title: st.error ?? st.storePath ?? "", contextItems: () => [
						{ label: `Copy ${st.storePath ? "Store Path" : "Name"}`, action: () => navigator.clipboard.writeText(st.storePath ?? name).catch(() => {}) },
						st.error && { label: "Copy Error", action: () => navigator.clipboard.writeText(st.error).catch(() => {}) },
						"-",
						{ label: `Remove ${name} from ${box.name}`, danger: true, action: () => box.removePackage(name) },
					] },
						h("span", { className: "dotstate", dataset: { state: st.state } }),
						h("span", { className: "name" }, name),
						h("span", { className: "pstate", dataset: { state: st.state } }, PKG_STATE[st.state] ?? st.state),
					)))
				: h("p", { className: "empty" }, "None. Add packages in Settings."),
			pkgs.some(([, st]) => st.state === "failed") && h("p", { className: "hint" }, "Hover a failed package for the reason."),
		);
	}

	/** The helper line, when the range uses host LAN, forwards (hostnet.js) or boxes on this computer (local.js). */
	renderHost() {
		this.renderBackend();
		const hn = this.app.hostNet, link = this.app.helper, local = this.app.local;
		this.hostEl.hidden = !link;
		if (!link) return void fill(this.hostEl);
		const up = link.up;
		const fw = hn ? [...hn.forwards].filter(([, f]) => f.state === "listening").map(([p]) => p) : [];
		const d = local?.docker;
		const warn = up && (hostWarnings(hn).length || d?.error);
		const dname = d?.engine === "vm" ? "VM" : "Docker";
		const waits = [hn && "host LAN and forwards", local && "boxes on your computer"].filter(Boolean).join(" and ");
		fill(this.hostEl,
			h("span", { className: `led ${up ? (warn ? "meh" : "ok") : "warn"}` }),
			h("span", { title: up ? [hn && `Host LAN: ${hn.lan.map((c) => c.text).join(", ")}`, d && (d.error ? `${dname}: ${d.error}` : dockerText(d)), ...hostWarnings(hn)].filter(Boolean).join("\n") : link.error ?? "" },
				up ? `Helper: connected${local ? (d?.error ? ` · no ${dname}` : d?.engine === "vm" && d.state !== "ready" ? ` · VM ${d.state === "starting" ? "starting" : "off"}` : ` · ${dname}`) : ""}${fw.length ? ` · forwarding ${fw.map((p) => `:${p}`).join(" ")}` : ""}${warn ? " · see Details" : ""}`
					: `Helper: not running (${waits} wait for it)`),
			h("button", { className: "link", onclick: () => this.app.openSettings(null, "networks") }, "Details"),
		);
	}

	/** Where the range's container boxes run (local.js), for a range that has some: one click from changing it. */
	renderBackend() {
		const any = this.app.spec?.boxes.some((b) => b.image || b.build);
		this.backendEl.hidden = !any;
		if (!any) return void fill(this.backendEl);
		const local = this.app.backend === "local";
		fill(this.backendEl,
			h("span", { className: `led ${local ? "ok" : "off"}` }),
			h("span", { title: local ? "Container image boxes run as Docker containers on your computer, through the local helper." : "Container image boxes are emulated in this page. With Docker and the local helper, they can run on your computer instead, at native speed." },
				`Container boxes: ${local ? "on your computer" : "in this browser"}`),
			h("button", { className: "link", onclick: () => this.app.openSettings(null, "networks") }, "Change"),
		);
	}

	/** The store line at the bottom: where packages live. */
	async renderStore() {
		const info = await this.app.store.info();
		fill(this.storeEl, 
			h("span", { className: `led ${info.mode === "opfs" ? (info.persisted ? "ok" : "meh") : "warn"}` }),
			h("span", {}, info.mode === "opfs"
				? `Nix store: ${info.paths} paths in OPFS${info.persisted ? "" : " (best-effort)"}`
				: "Nix store: memory only (no OPFS)"),
			h("button", { className: "link", onclick: () => this.app.openSettings(null, "storage") }, "Details"),
		);
	}
}
