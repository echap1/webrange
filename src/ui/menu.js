// Menus: the right-click menu everywhere on the page (the browser's own is
// kept only in text fields, where its spelling and paste are worth more),
// and the drop-down menus of a terminal window's menu bar. One menu is open
// at a time; Escape, a click elsewhere, a scroll or a blur closes it.
//
// An item: { label, action, shortcut?, disabled?, checked?, danger?, items? }
// (items: a submenu), or "-" for a separator. Falsy entries are skipped, so
// `cond && { ... }` works in a list.

import { h } from "./dom.js";

let open = null;

/** Show `items` at (x, y) (clamped to the viewport). Returns a close function. */
export function showMenu(items, x, y, { onClose } = {}) {
	closeMenu();
	const root = build(items, () => closeMenu());
	document.body.append(root);
	place(root, x, y);
	// A press on a menu bar's button is that button's to handle (it toggles).
	const away = (e) => {
		if (!e.target.closest?.(".menu, .menubar .mbtn")) closeMenu();
	};
	const key = (e) => {
		if (e.key === "Escape") {
			e.preventDefault();
			closeMenu();
		} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const menu = document.activeElement?.closest(".menu") ?? root;
			const btns = [...menu.querySelectorAll(":scope > li > button:not(:disabled)")];
			const i = btns.indexOf(document.activeElement);
			btns[(i + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length]?.focus();
		}
	};
	setTimeout(() => {
		addEventListener("pointerdown", away, true);
		addEventListener("blur", closeMenu);
		addEventListener("resize", closeMenu);
	});
	addEventListener("keydown", key, true);
	open = {
		root,
		close() {
			removeEventListener("pointerdown", away, true);
			removeEventListener("blur", closeMenu);
			removeEventListener("resize", closeMenu);
			removeEventListener("keydown", key, true);
			root.remove();
			onClose?.();
		},
	};
	root.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
	return closeMenu;
}

export function closeMenu() {
	const o = open;
	open = null;
	o?.close();
}

export const menuOpen = () => open !== null;

function build(items, done) {
	const ul = h("ul", { className: "menu", role: "menu" });
	for (const it of items) {
		if (!it) continue;
		if (it === "-") {
			if (ul.lastChild && !ul.lastChild.classList.contains("sep")) ul.append(h("li", { className: "sep", role: "separator" }));
			continue;
		}
		const btn = h("button", {
			role: "menuitem",
			disabled: !!it.disabled,
			className: [it.danger && "danger", it.items && "sub"].filter(Boolean).join(" "),
			onclick: it.items ? null : (e) => {
				e.stopPropagation();
				done();
				it.action?.();
			},
		},
			h("span", { className: "check" }, it.checked ? "✓" : it.color ? h("i", { style: { background: it.color } }) : ""),
			h("span", { className: "label" }, it.label),
			h("span", { className: "key" }, it.items ? "›" : it.shortcut ?? ""),
		);
		const li = h("li", {}, btn);
		if (it.items) {
			let sub = null;
			const show = () => {
				if (sub) return;
				for (const other of ul.querySelectorAll(":scope > li > .menu")) other.remove();
				sub = build(it.items, done);
				li.append(sub);
				const r = btn.getBoundingClientRect();
				place(sub, r.right - 2, r.top - 4, r.left + 2);
			};
			li.addEventListener("pointerenter", show);
			li.addEventListener("pointerleave", (e) => {
				if (sub && !sub.contains(e.relatedTarget)) {
					sub.remove();
					sub = null;
				}
			});
			btn.addEventListener("click", (e) => {
				e.stopPropagation();
				show();
				sub?.querySelector("button")?.focus();
			});
			btn.addEventListener("keydown", (e) => {
				if (e.key === "ArrowRight") {
					show();
					sub?.querySelector("button")?.focus();
				}
			});
		}
		ul.append(li);
	}
	if (ul.lastChild?.classList.contains("sep")) ul.lastChild.remove();
	return ul;
}

/** Put a menu at (x, y), flipping left (to `altX`) or up when it would leave the viewport. */
function place(el, x, y, altX = x) {
	el.style.left = "0px";
	el.style.top = "0px";
	const r = el.getBoundingClientRect();
	const W = innerWidth, H = innerHeight;
	let left = x + r.width > W - 4 ? Math.max(4, altX - r.width) : x;
	let top = y + r.height > H - 4 ? Math.max(4, H - 4 - r.height) : y;
	el.style.left = `${left}px`;
	el.style.top = `${top}px`;
}

/** A menu bar: buttons that drop their menus down, hover switching between open ones. */
export function menuBar(menus) {
	const bar = h("div", { className: "menubar", role: "menubar" });
	let active = null;
	for (const m of menus) {
		const btn = h("button", { role: "menuitem", className: "mbtn" }, m.label);
		const drop = () => {
			const r = btn.getBoundingClientRect();
			active = btn;
			btn.classList.add("on");
			showMenu(typeof m.items === "function" ? m.items() : m.items, r.left, r.bottom, {
				onClose: () => {
					btn.classList.remove("on");
					if (active === btn) active = null;
				},
			});
		};
		btn.addEventListener("pointerdown", (e) => {
			e.stopPropagation();
			if (active === btn) closeMenu();
			else drop();
		});
		btn.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
				e.preventDefault();
				drop();
			}
		});
		btn.addEventListener("pointerenter", () => {
			if (active && active !== btn && menuOpen()) drop();
		});
		bar.append(btn);
	}
	return bar;
}
