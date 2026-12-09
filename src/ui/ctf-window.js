// The Challenges window, for a range with a `ctf:` section (ctf.js): every
// challenge with its points, task, box and hints, a box to submit its flag,
// and the score. A desktop window like the terminals (drag, resize,
// maximize, close; the top bar's Challenges button opens it again).

import { $, dragBy, fill, h, raise } from "./dom.js";
import { CtfProgress, checkFlag, score, unlocked } from "../ctf.js";

export class CtfWindow {
	/** @param {object} app { spec, boxes, desktop, newWindow(box), newBrowser(box, url), focusGui(frame) } */
	constructor(app) {
		this.app = app;
		this.ctf = app.spec.ctf;
		this.progress = new CtfProgress(this.ctf);
		/** Challenge names shown open. */
		this.open = new Set();
		/** name -> { ok, text } after a submit */
		this.result = new Map();
		this.listeners = new Set();
		this.bodyEl = h("div", { className: "ctfbody" });
		this.el = h("section", { className: "win ctfwin", style: { "--vm": "#e8590c" }, "aria-label": "Challenges" },
			h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
				h("span", { className: "label" }, h("span", { className: "dot" }), "CTF"),
				h("span", { className: "title" }, this.ctf.title || "Challenges"),
				h("span", { className: "ctls" },
					h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" })),
					h("button", { className: "ctl close", title: "Close (the Challenges button opens it again)", "aria-label": "Close", onclick: () => this.hide() }, h("i", { className: "ico close" })),
				),
			),
			this.bodyEl,
		);
		this.el.addEventListener("pointerdown", () => this.focus(), true);
		dragBy($(".titlebar", this.el), this.el);
		const W = app.desktop.clientWidth || 1200, H = app.desktop.clientHeight || 700;
		const w = Math.min(460, W - 32), hh = Math.min(620, H - 32);
		Object.assign(this.el.style, { width: `${w}px`, height: `${hh}px`, left: `${Math.max(16, W - w - 16)}px`, top: "16px" });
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

	/** "2/5 solved · 150/400 pts", for the top bar. */
	summary() {
		const cs = this.ctf.challenges ?? [];
		const n = cs.filter((c) => this.progress.solved[c.name]).length;
		const { got, of } = score(this.ctf, this.progress);
		return `${n}/${cs.length} solved${of ? ` · ${got}/${of} pts` : ""}`;
	}

	/** Submit an answer for a challenge (by name): true when it's right. */
	submit(name, answer) {
		const c = (this.ctf.challenges ?? []).find((x) => x.name === name);
		if (!c || !unlocked(c, this.progress)) return false;
		const ok = checkFlag(c, answer);
		if (ok) {
			this.progress.solved[name] ??= Date.now();
			this.result.set(name, { ok: true, text: "Correct!" });
		} else {
			this.progress.wrong[name] = (this.progress.wrong[name] ?? 0) + 1;
			this.result.set(name, { ok: false, text: "Not the flag. Try again." });
		}
		this.progress.save();
		this.render();
		this.changed();
		return ok;
	}

	render() {
		const ctf = this.ctf, p = this.progress;
		const cs = ctf.challenges ?? [];
		const { got, of } = score(ctf, p);
		const cats = [...new Set(cs.map((c) => c.category || ""))];
		const card = (c) => {
			const solved = !!p.solved[c.name];
			const open = unlocked(c, p);
			const expanded = this.open.has(c.name);
			const box = c.box && this.app.boxes?.get(c.box);
			const hintsShown = Math.min(p.hints[c.name] ?? 0, (c.hints ?? []).length);
			const res = this.result.get(c.name);
			const input = h("input", { className: "mono", placeholder: "flag", spellcheck: false, autocomplete: "off", "aria-label": `Flag for ${c.name}`,
				onkeydown: (e) => { if (e.key === "Enter") this.submit(c.name, input.value); } });
			return h("li", { className: `chal${solved ? " solved" : ""}${open ? "" : " locked"}`, dataset: { name: c.name } },
				h("button", { className: "chead", "aria-expanded": String(expanded), onclick: () => { expanded ? this.open.delete(c.name) : this.open.add(c.name); this.render(); } },
					h("span", { className: "mark", "aria-hidden": "true" }, solved ? "✓" : open ? "" : "🔒"),
					h("span", { className: "cname" }, c.name),
					h("span", { className: "pts" }, `${c.points ?? 0}`)),
				expanded && h("div", { className: "cbody" },
					!open ? h("p", { className: "muted" }, `Solve ${(c.requires ?? []).filter((r) => !p.solved[r]).join(", ")} first.`) : [
						c.description && h("p", { className: "desc" }, c.description),
						(c.box || c.connection) && h("div", { className: "where" },
							c.box && h("span", { className: "tag", style: { "--vm": box?.color ?? "#868e96" } }, c.box, box?.nic ? ` ${box.nic.ip}` : ""),
							c.connection && h("code", {}, c.connection),
							box && h("button", { title: `A terminal on ${c.box}`, onclick: () => this.app.newWindow(box) }, "Terminal"),
							box && h("button", { title: `A web browser on ${c.box}`, onclick: () => this.app.newBrowser(box) }, "Web browser")),
						(c.hints ?? []).length > 0 && h("div", { className: "hints" },
							c.hints.slice(0, hintsShown).map((t, i) => h("p", { className: "hint" }, h("b", {}, `Hint ${i + 1}: `), t)),
							hintsShown < c.hints.length && h("button", { className: "link", onclick: () => { p.hints[c.name] = hintsShown + 1; p.save(); this.render(); } },
								`Show hint ${hintsShown + 1} of ${c.hints.length}`)),
						solved ? h("p", { className: "ok" }, "Solved.")
							: !(c.flags ?? []).length ? h("p", { className: "muted" }, "No flag set for this one yet (Settings > CTF).")
							: h("div", { className: "submit" }, input, h("button", { className: "primary", onclick: () => this.submit(c.name, input.value) }, "Submit")),
						res && !solved && h("p", { className: res.ok ? "ok" : "bad" }, res.text, p.wrong[c.name] ? ` (${p.wrong[c.name]} wrong so far)` : ""),
					]),
			);
		};
		fill(this.bodyEl,
			h("div", { className: "ctfhead" },
				h("div", { className: "score" }, h("b", {}, `${got}`), h("span", {}, ` / ${of} points`), h("small", {}, this.summary().split(" · ")[0])),
				h("button", { title: "Forget what's solved in this browser", onclick: () => {
					if (!confirm("Reset your progress on these challenges?")) return;
					p.reset();
					this.result.clear();
					this.render();
					this.changed();
				} }, "Reset")),
			ctf.description && h("p", { className: "desc intro" }, ctf.description),
			!cs.length && h("p", { className: "empty" }, "No challenges yet: add some in Settings > CTF."),
			cats.map((cat) => h("section", {},
				cat && h("h3", {}, cat),
				h("ul", { className: "chals" }, cs.filter((c) => (c.category || "") === cat).map(card)))),
			h("p", { className: "muted small" }, "Flags are checked in this page and progress is kept in this browser."),
		);
	}

	destroy() {
		this.el.remove();
		this.listeners.clear();
	}
}
