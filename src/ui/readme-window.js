// The README window, for a range with a `readme:` (config.js): its notes
// rendered from Markdown, pictures and all (ui/markdown.js). Importing a
// challenge with a README fills `readme:`, so a Vulhub environment's
// walkthrough stays at hand while you exploit it. A desktop window like the
// Challenges window (drag, maximize, close; the top bar's README button
// opens it again).

import { $, dragBy, fill, h, raise } from "./dom.js";
import { markdown } from "./markdown.js";

export class ReadmeWindow {
	/**
	 * @param {object} app  { spec, desktop, focusGui(frame) }
	 * @param {object} geo  { x, y, w, h } where it opens
	 */
	constructor(app, geo) {
		this.app = app;
		this.listeners = new Set();
		this.bodyEl = h("article", { className: "readme rbody" });
		const heading = /^#{1,2}\s+(.+?)\s*#*\s*$/m.exec(app.spec.readme ?? "")?.[1];
		this.el = h("section", { className: "win readmewin", style: { "--vm": "#5c7cfa" }, "aria-label": "README" },
			h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
				h("span", { className: "label" }, h("span", { className: "dot" }), "README"),
				h("span", { className: "title" }, heading ? heading.replace(/[*_`]/g, "") : "About this range"),
				h("span", { className: "ctls" },
					h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" })),
					h("button", { className: "ctl close", title: "Close (the README button opens it again)", "aria-label": "Close", onclick: () => this.hide() }, h("i", { className: "ico close" })),
				),
			),
			this.bodyEl,
		);
		this.el.addEventListener("pointerdown", () => this.focus(), true);
		dragBy($(".titlebar", this.el), this.el);
		Object.assign(this.el.style, { width: `${geo.w}px`, height: `${geo.h}px`, left: `${geo.x}px`, top: `${geo.y}px` });
		this.el.hidden = true;
		app.desktop.append(this.el);
		this.render();
	}

	get shown() {
		return !this.el.hidden && this.el.isConnected;
	}

	show() {
		if (!this.el.isConnected) this.app.desktop.append(this.el);
		this.el.hidden = false;
		this.focus();
		this.changed();
	}

	hide() {
		this.el.hidden = true;
		this.changed();
	}

	toggle() {
		if (this.shown) this.hide();
		else this.show();
	}

	focus() {
		raise(this.el);
		this.app.focusGui?.({ el: this.el });
	}

	toggleMax() {
		this.el.classList.toggle("max");
	}

	changed() {
		for (const fn of this.listeners) fn();
	}

	render() {
		// Relative targets have nowhere to point inside the range: markdown() shows them as text.
		fill(this.bodyEl, markdown(this.app.spec.readme ?? "", { link: (u) => u }));
	}

	destroy() {
		this.el.remove();
		this.listeners.clear();
	}
}
