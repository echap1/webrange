// One window per box on the desktop, framed and titled in the box's
// colour (Qubes-style), holding that box's terminals as tabs: + opens a
// login shell on a new pty, × closes it (hangs up the shell). Closing the
// window closes every terminal in it; the sidebar reopens it.

import { Terminal } from "../../vendor/xterm/xterm.mjs";
import { FitAddon } from "../../vendor/xterm/addon-fit.mjs";
import { $, dragBy, h } from "./dom.js";

let zTop = 10;

export class BoxWindow {
	constructor(box, desktop, { onClose } = {}) {
		this.box = box;
		this.tabs = [];
		this.active = null;
		this.serial = 0;
		this.onClose = onClose;
		const nic = box.nic;
		this.tabStrip = h("div", { className: "tabs", role: "tablist" });
		this.body = h("div", { className: "panes" });
		this.el = h("section", { className: "win", style: { "--vm": box.color }, dataset: { box: box.name } },
			h("header", {},
				h("span", { className: "dot" }),
				h("b", { className: "vm" }, box.name),
				h("span", { className: "title" }, nic ? nic.ip : "no network"),
				h("span", { className: "spacer" }),
				h("button", { className: "ctl close", title: `Close ${box.name}'s window and its terminals`, onclick: () => this.close() }, "×"),
			),
			h("nav", {}, this.tabStrip, h("button", { className: "newtab", title: "New terminal", onclick: () => this.addTab() }, "+")),
			this.body,
		);
		// Tile two columns across the desktop; later rows cascade.
		const W = desktop.clientWidth || 1200, H = desktop.clientHeight || 700;
		const w = Math.max(360, Math.min(680, Math.floor((W - 48) / 2)));
		const hgt = Math.max(240, Math.min(440, Math.floor((H - 48) / 2)));
		const col = box.index % 2, row = Math.floor(box.index / 2);
		this.el.style.width = `${w}px`;
		this.el.style.height = `${hgt}px`;
		this.el.style.left = `${16 + col * (w + 16) + (row > 1 ? (row - 1) * 30 : 0)}px`;
		this.el.style.top = `${16 + Math.min(row, 1) * (hgt + 16) + (row > 1 ? (row - 1) * 30 : 0)}px`;
		this.el.addEventListener("pointerdown", () => this.raise());
		dragBy($("header", this.el), this.el);
		desktop.append(this.el);
		this.raise();
		new ResizeObserver(() => this.active?.fitNow()).observe(this.body);
	}

	raise() {
		this.el.style.zIndex = ++zTop;
	}

	/** Open a new terminal tab (a login shell on its own pty). */
	async addTab() {
		const tab = new TermTab(this, ++this.serial);
		this.tabs.push(tab);
		this.tabStrip.append(tab.tabEl);
		this.body.append(tab.pane);
		this.select(tab);
		await tab.start();
		return tab;
	}

	select(tab) {
		this.active = tab;
		for (const t of this.tabs) {
			const on = t === tab;
			t.tabEl.classList.toggle("on", on);
			t.tabEl.setAttribute("aria-selected", on);
			t.pane.hidden = !on;
		}
		tab?.fitNow();
		tab?.term.focus();
	}

	closeTab(tab) {
		tab.dispose();
		const i = this.tabs.indexOf(tab);
		this.tabs.splice(i, 1);
		if (this.active === tab) this.select(this.tabs[Math.min(i, this.tabs.length - 1)] ?? null);
		if (!this.tabs.length) this.close();
	}

	close() {
		for (const t of this.tabs) t.dispose();
		this.tabs = [];
		this.el.remove();
		this.onClose?.(this);
	}
}

class TermTab {
	constructor(win, n) {
		this.win = win;
		this.n = n;
		this.pty = null;
		this.disposed = false;
		this.label = h("span", {}, `Terminal ${n}`);
		this.tabEl = h("div", { className: "tab", role: "tab", onclick: () => win.select(this) },
			this.label,
			h("button", { className: "x", title: "Close this terminal", onclick: (e) => { e.stopPropagation(); win.closeTab(this); } }, "×"),
		);
		this.pane = h("div", { className: "term" });
		this.term = new Terminal({
			fontSize: 13,
			cursorBlink: true,
			theme: { background: "#0e1116", cursor: win.box.color, selectionBackground: "#ffffff33" },
			fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
		});
		this.fit = new FitAddon();
		this.term.loadAddon(this.fit);
		this.term.open(this.pane);
		this.term.write(`\x1b[2mwaiting for ${win.box.name}…\x1b[0m\r\n`);
	}

	fitNow() {
		if (this.pane.hidden || !this.pane.isConnected) return;
		try {
			this.fit.fit();
		} catch {}
		this.pty?.resize(this.term.cols, this.term.rows);
	}

	async start() {
		const box = this.win.box;
		try {
			await box.ready;
		} catch (e) {
			this.term.write(`\r\n\x1b[31m${box.name} failed to start: ${e.message}\x1b[0m\r\n`);
			return;
		}
		if (this.disposed) return;
		this.fitNow();
		this.pty = await box.vm.spawn(undefined, undefined, { cols: this.term.cols, rows: this.term.rows });
		if (this.disposed) return void this.pty.close();
		this.term.reset();
		this.term.onData((d) => this.pty.write(d));
		this.pty.output.pipeTo(new WritableStream({ write: (b) => this.term.write(b) })).catch(() => {});
		this.pty.ended.then(() => {
			if (this.disposed) return;
			this.term.write("\r\n\x1b[2m[session ended: close this tab with ×]\x1b[0m\r\n");
			this.label.classList.add("ended");
		});
		if (this.win.active === this) this.term.focus();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.pty?.close().catch(() => {});
		this.term.dispose();
		this.tabEl.remove();
		this.pane.remove();
	}
}
