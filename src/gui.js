// GUI apps: Wayland (and, through xwayland-satellite, X11) programs in a
// box open as windows on the page's desktop, framed in the box's colour
// like its terminals.
//
// Each box runs wland's relay (wlandr, served at /opt/webrange) with its
// Wayland socket at $XDG_RUNTIME_DIR/wayland-0. The relay dials vsock
// GUI_PORT only when the first app connects (--link-on-demand), so an idle
// box costs nothing; box-worker.js hands that connection to the page as a
// byte stream, and wland's compositor (wasm, vendor/wland) runs here, one
// per box, painting each app surface into a canvas. Pixels travel as the
// relay's compressed damage rectangles (--buffers copy); Vulkan apps'
// frames come from the box's WebGPU renderer as images, by id
// (--external-buffers).
//
// wland draws no window frames: with decorations "server", apps that let
// the compositor decorate them (Qt apps such as Wireshark, SDL, foot) get
// a GuiWindow title bar from us; apps that draw their own (GTK) get only
// the coloured border. Moves and resizes the app asks for (its title bar,
// its edges) and Alt+drag move our frame.

import { EDGE_BOTTOM, EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, createStreamLink, createWland } from "../vendor/wland/client.mjs";
import { $, dragBy, h, raise } from "./ui/dom.js";

const TITLE_H = 30;
const BORDER = 1;

/** One box's compositor: started by the relay's first connection, kept across its reconnects. */
export class BoxGui {
	/**
	 * @param {import("./box.js").Box} box
	 * @param {object} app the range (desktop, focusWindow())
	 */
	constructor(box, app) {
		this.box = box;
		this.app = app;
		this.wl = null;
		this.layer = null;
		/** The frame last focused (new windows open over it). */
		this.focused = null;
		/** wland window key -> GuiWindow */
		this.frames = new Map();
		this.pending = [];
		this.waiting = null;
		this.disposed = false;
		this.listeners = new Set();
	}

	/** Open app windows (for the sidebar and tests). */
	get windows() {
		return [...this.frames.values()];
	}

	changed() {
		for (const fn of this.listeners) fn(this);
	}

	/** A connection from the box's relay (RemoteVm onGui). */
	connect(stream) {
		if (this.disposed) return void stream.close();
		if (this.waiting) {
			this.waiting(stream);
			this.waiting = null;
		} else this.pending.push(stream);
		this.started ??= this.start().catch((e) => {
			console.error(`[${this.box.name}] GUI:`, e);
			this.started = null;
		});
	}

	/** The relay's connections, one after another (it redials when an app comes after a drop). */
	async *streams() {
		while (!this.disposed) {
			yield this.pending.shift() ?? (await new Promise((r) => (this.waiting = r)));
		}
	}

	async start() {
		const desktop = this.app.desktop;
		this.layer = h("div", { className: "gui-layer", dataset: { box: this.box.name } });
		desktop.append(this.layer);
		this.wl = await createWland({
			container: this.layer,
			link: createStreamLink(this.streams()),
			// Present on a CPU-backed 2D canvas (flake.nix patches wland's), not WebGL: Chromium with
			// its Vulkan backend on (Linux) shows WebGL and GPU-backed 2D canvases black. The pixels come from an emulated CPU (or as ImageBitmaps from
			// the Vulkan renderer), so WebGL saves little. WEBRANGE_WEBGL = "auto" | "always" overrides.
			webgl: globalThis.WEBRANGE_WEBGL ?? "off",
			// Apps render at scale 1: every pixel is drawn by an emulated CPU.
			scale: 1,
			decorations: "server",
			mount: (w) => this.mount(w),
			unmount: (w) => this.unmount(w),
			onWindowsChange: () => this.sync(),
			interactive: (ev, press) => this.interactive(ev, press),
			// The page's own Alt+F9/F10/F11 stay; Alt+drag moves our frame (interactive).
			shortcuts: { keys: true, drag: true },
			// Vulkan apps (unkernel's ICD, on the box worker's WebGPU) present
			// swapchain images by id: the worker copies each to an ImageBitmap,
			// GPU to GPU. Where it can't, the ICD falls back to shared memory.
			// Without WebGPU (no guest Vulkan) apps aren't offered external buffers at all.
			gpu: this.box.vm?.vk ? {
				resolveExternal: (ref) => this.box.vm?.vkImage(ref).catch(() => null) ?? null,
				release: (img) => img.close?.(),
			} : undefined,
		});
		const bounds = () => {
			const W = desktop.clientWidth, H = desktop.clientHeight;
			this.wl?.engine.setBounds(W, H, W - 2 * BORDER, H - TITLE_H - 2 * BORDER);
		};
		new ResizeObserver(bounds).observe(desktop);
		bounds();
	}

	mount(w) {
		const frame = new GuiWindow(this, w);
		this.frames.set(w.key, frame);
		this.changed();
	}

	unmount(w) {
		const frame = this.frames.get(w.key);
		this.frames.delete(w.key);
		frame?.remove();
		this.changed();
	}

	/** Titles, decorations and states changed: bring the frames up to date. */
	sync() {
		const entries = new Map(this.wl?.windows().map((e) => [e.key, e]) ?? []);
		for (const w of this.wl?.view.windows() ?? []) this.frames.get(w.key)?.update(w, entries.get(w.key));
		this.changed();
	}

	/** An app's move/resize request, or Alt+drag: our frame does it. */
	interactive(ev, press) {
		const frame = [...this.frames.values()].find((f) => f.conn === ev.conn && f.surface === ev.surface);
		if (!frame) return false;
		const grab = this.wl.input.grab(press.pointerId);
		if (!grab.active) return true;
		if (ev.type === "resize") frame.resizeDrag(press, ev.edges, grab);
		else frame.moveDrag(press, grab);
		return true;
	}

	/** The range stops (restart, box removed): close every window and the compositor. */
	dispose() {
		this.disposed = true;
		this.waiting?.({ readable: new ReadableStream({ start: (c) => c.close() }), writable: new WritableStream(), close() {} });
		for (const f of this.frames.values()) f.remove();
		this.frames.clear();
		this.wl?.dispose();
		this.layer?.remove();
		for (const s of this.pending.splice(0)) s.close();
	}
}

let cascade = 0;

/** The frame around one app window: a title bar in the box's colour (when the app has none of its own), and its content. */
class GuiWindow {
	constructor(gui, w) {
		this.gui = gui;
		this.key = w.key;
		this.conn = w.conn;
		this.surface = w.surface;
		this.element = w.element;
		this.title = w.title;
		this.maximized = false;
		/** A window opened while another of the app's is focused is likely its dialog: centre it over that one. */
		this.over = gui.focused?.el.isConnected && !gui.focused.el.hidden ? gui.focused : null;
		this.placed = false;
		const box = gui.box;
		this.titleEl = h("span", { className: "title" });
		this.body = h("div", { className: "gbody" }, w.element);
		this.maxBtn = h("button", { className: "ctl", title: "Maximize", "aria-label": "Maximize", onclick: () => this.toggleMax() }, h("i", { className: "ico max" }));
		this.el = h("section", { className: "win gui", style: { "--vm": box.color }, dataset: { box: box.name, wland: w.key } },
			h("header", { className: "titlebar", ondblclick: (e) => !e.target.closest("button") && this.toggleMax() },
				h("span", { className: "label" }, h("span", { className: "dot" }), box.name),
				this.titleEl,
				h("span", { className: "ctls" },
					this.maxBtn,
					h("button", { className: "ctl close", title: "Close", "aria-label": "Close window", onclick: () => this.close() }, h("i", { className: "ico close" })),
				),
			),
			this.body,
		);
		this.el.contextItems = (e) => (e.target.closest(".titlebar") ? this.menu() : null);
		const desktop = gui.app.desktop;
		const n = cascade++ % 8;
		Object.assign(this.el.style, { left: `${60 + n * 32}px`, top: `${40 + n * 28}px` });
		this.el.addEventListener("pointerdown", () => this.focus(), true);
		// Title bar buttons must not take the keyboard from the app.
		this.el.querySelector(".titlebar").addEventListener("mousedown", (e) => e.preventDefault());
		dragBy($(".titlebar", this.el), this.el, () => this.tellPosition());
		desktop.append(this.el);
		// The content's size is the app's (the view sizes the element to its window geometry).
		this.ro = new ResizeObserver(() => this.fit());
		this.ro.observe(w.element);
		this.update(w);
		this.focus();
	}

	fit() {
		if (this.maximized) return;
		const w = this.element.offsetWidth, hh = this.element.offsetHeight;
		this.body.style.width = `${w}px`;
		this.body.style.height = `${hh}px`;
		if (!this.placed && w && hh) {
			this.placed = true;
			this.place();
		}
	}

	/** First size known: centre over the window it was opened from, and keep the title bar on the desktop. */
	place() {
		const d = this.gui.app.desktop, W = d.clientWidth, H = d.clientHeight;
		const w = this.el.offsetWidth, hh = this.el.offsetHeight;
		let x = this.el.offsetLeft, y = this.el.offsetTop;
		const o = this.over?.el;
		if (o?.isConnected) {
			x = o.offsetLeft + (o.offsetWidth - w) / 2;
			y = o.offsetTop + Math.max(TITLE_H, (o.offsetHeight - hh) / 3);
		}
		x = Math.max(0, Math.min(x, W - w));
		y = Math.max(0, Math.min(y, H - hh));
		Object.assign(this.el.style, { left: `${Math.round(x)}px`, top: `${Math.round(y)}px` });
		this.tellPosition();
	}

	update(w, entry) {
		this.title = w.title;
		this.titleEl.textContent = w.title === w.key ? "" : w.title;
		this.el.setAttribute("aria-label", `${this.gui.box.name}: ${w.title}`);
		this.el.classList.toggle("csd", !w.decorated);
		this.maximized = w.maximized || w.fullscreen;
		this.el.classList.toggle("max", this.maximized);
		this.el.classList.toggle("fs", w.fullscreen);
		this.el.hidden = w.minimized;
		// The phone layout (ui/mobile.js) shows one window at a time, filling the page.
		if (!this.maximized && !this.autoMax && this.gui.app.mobile?.on) {
			this.autoMax = true;
			this.toggleMax();
		}
		if (!this.maximized) this.fit();
		else this.body.style.width = this.body.style.height = "";
		if (entry?.focused) this.focus(false);
		this.tellPosition();
	}

	/** Where the content sits on the output (the desktop), so the app's menus stay on screen. */
	tellPosition() {
		const r = this.body.getBoundingClientRect(), d = this.gui.app.desktop.getBoundingClientRect();
		this.gui.wl?.engine.setWindowPosition(this.conn, this.surface, Math.round(r.left - d.left), Math.round(r.top - d.top));
	}

	focus(andApp = true) {
		this.gui.focused = this;
		raise(this.el);
		this.gui.app.focusGui?.(this);
		if (andApp) this.gui.wl?.input.focus(this.conn, this.surface);
	}

	toggleMax() {
		this.gui.wl?.engine.setMaximized(this.conn, this.surface, !this.maximized);
	}

	close() {
		this.gui.wl?.engine.close(this.conn, this.surface);
	}

	menu() {
		return [
			{ label: this.maximized ? "Restore" : "Maximize", action: () => this.toggleMax() },
			{ label: "Minimize", action: () => this.gui.wl?.wm.minimize(this.conn, this.surface) },
			"-",
			{ label: "Close", danger: true, action: () => this.close() },
		];
	}

	/** The app asked to be moved (a press on its own title bar), or Alt+drag. */
	moveDrag(press, grab) {
		if (this.maximized) return grab.end();
		const x0 = press.clientX - this.el.offsetLeft, y0 = press.clientY - this.el.offsetTop;
		this.track(press, grab, (ev) => {
			this.el.style.left = `${ev.clientX - x0}px`;
			this.el.style.top = `${Math.max(0, ev.clientY - y0)}px`;
		}, () => this.tellPosition());
	}

	/** The app asked to be resized from an edge: ask it for sizes as the pointer moves. */
	resizeDrag(press, edges, grab) {
		if (this.maximized) return grab.end();
		const w0 = this.element.offsetWidth, h0 = this.element.offsetHeight;
		const l0 = this.el.offsetLeft, t0 = this.el.offsetTop;
		this.track(press, grab, (ev) => {
			const dx = ev.clientX - press.clientX, dy = ev.clientY - press.clientY;
			const w = Math.max(64, Math.round(edges & EDGE_LEFT ? w0 - dx : edges & EDGE_RIGHT ? w0 + dx : w0));
			const hh = Math.max(48, Math.round(edges & EDGE_TOP ? h0 - dy : edges & EDGE_BOTTOM ? h0 + dy : h0));
			this.gui.wl?.engine.requestResize(this.conn, this.surface, w, hh);
			// Keep the opposite edge still (the app answers with its size a frame later).
			if (edges & EDGE_LEFT) this.el.style.left = `${l0 + (w0 - w)}px`;
			if (edges & EDGE_TOP) this.el.style.top = `${t0 + (h0 - hh)}px`;
		}, () => this.tellPosition());
	}

	/** Follow one pointer until it is released or the grab ends. */
	track(press, grab, onMove, onEnd) {
		const id = press.pointerId;
		const move = (ev) => ev.pointerId === id && grab.active && onMove(ev);
		const end = (ev) => {
			if (ev && ev.pointerId !== id) return;
			document.removeEventListener("pointermove", move, true);
			document.removeEventListener("pointerup", end, true);
			document.removeEventListener("pointercancel", end, true);
			grab.end?.();
			onEnd?.();
		};
		document.addEventListener("pointermove", move, true);
		document.addEventListener("pointerup", end, true);
		document.addEventListener("pointercancel", end, true);
	}

	remove() {
		if (this.gui.focused === this) this.gui.focused = this.over?.el.isConnected ? this.over : null;
		this.ro.disconnect();
		this.el.remove();
	}
}

export { TITLE_H };
