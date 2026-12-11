// Tiny DOM helpers for the range UI (no framework, no build step).

/** h("div", { className, dataset, style, onclick, ... }, ...children) */
export function h(tag, props = {}, ...kids) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props ?? {})) {
		if (v == null || v === false) continue;
		if (k === "dataset") Object.assign(el.dataset, v);
		else if (k === "style" && typeof v === "object") for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`), sv);
		else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
		else if ((k in el && k !== "list") || typeof v === "function") el[k] = v;
		else el.setAttribute(k, v === true ? "" : v);
	}
	for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
	return el;
}

export const $ = (sel, el = document) => el.querySelector(sel);

export const mb = (n) => (n == null ? "?" : n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(n < 1e8 ? 1 : 0)} MB`);

/** Drag `el` by `handle` (buttons inside the handle still click); `onEnd` after each drag. */
export function dragBy(handle, el, onEnd) {
	handle.addEventListener("pointerdown", (e) => {
		if (e.target.closest("button, input")) return;
		const x0 = e.clientX - el.offsetLeft, y0 = e.clientY - el.offsetTop;
		const move = (ev) => {
			el.style.left = `${Math.max(0, ev.clientX - x0)}px`;
			el.style.top = `${Math.max(0, ev.clientY - y0)}px`;
		};
		handle.setPointerCapture(e.pointerId);
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", () => {
			handle.removeEventListener("pointermove", move);
			onEnd?.();
		}, { once: true });
	});
}

let zTop = 10;

/** Told of every raise(el): the phone layout (mobile.js) shows the window last raised. */
export const raiseHooks = new Set();

/** Bring a desktop window (terminal or Settings) to the front: they share one stacking order. */
export function raise(el) {
	if (el.style.zIndex != zTop) el.style.zIndex = ++zTop;
	for (const fn of raiseHooks) fn(el);
}

/** el.replaceChildren(...kids), skipping null/false/undefined (for `cond && h(...)`). */
export function fill(el, ...kids) {
	el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
	return el;
}
