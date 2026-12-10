// Uploading files into a terminal's box (src/upload.js does the writing).
//
// Drag files (or folders) over a terminal window: an overlay names where
// they'll go (the box, the shell's working directory, its user) before
// anything happens. Dropping, or picking files with a window's File >
// Upload Files… or the box's Upload button, opens a sheet in the window
// listing each file, its size and whether it replaces one, with the
// destination editable; Upload writes them with a progress bar per file.

import { h, mb as mbOf } from "./dom.js";
import { looksExecutable, probeUpload, uploadFile, uploadTarget } from "../upload.js";

/** An upload arrow over a tray, in the current colour. */
function uploadIcon(size) {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", size);
	svg.setAttribute("height", size);
	svg.setAttribute("class", "upicon");
	svg.setAttribute("aria-hidden", "true");
	svg.innerHTML = '<path d="M12 15V4M7 9l5-5 5 5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
	return svg;
}

const mb = (n) => (n < 1000 ? `${n} B` : mbOf(n));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The shell's target, per tab, while a drag lasts (asking the box is a round trip). */
function targetOf(tab) {
	if (!tab) return Promise.reject(new Error("no shell"));
	return tab.shellUp.then((pty) => {
		const box = tab.box;
		if (box.state === "failed" || box.state === "stopped") throw new Error(`${box.name} ${box.state === "failed" ? "failed to start" : "has stopped"}`);
		if (!pty && tab.ended) throw new Error("the shell has ended");
		return uploadTarget(tab.box, pty?.pid);
	});
}

/** A file input's picks, as [{ file, path }]; `onPicked` only when something was chosen. */
export function pickFiles(onPicked) {
	const input = h("input", { type: "file", multiple: true, hidden: true });
	input.addEventListener("change", () => {
		const files = [...input.files].map((file) => ({ file, path: file.name }));
		input.remove();
		if (files.length) onPicked(files);
	});
	document.body.append(input);
	input.click();
}

/**
 * What was dropped, folders walked: [{ file, path }] with paths relative
 * to the drop. The entries must be taken during the drop event itself.
 */
async function droppedFiles(dt) {
	const entries = [...(dt.items ?? [])].filter((i) => i.kind === "file").map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
	if (!entries.length) return [...(dt.files ?? [])].map((file) => ({ file, path: file.name }));
	const out = [];
	const walk = async (entry, prefix) => {
		if (entry.isFile) out.push({ file: await new Promise((res, rej) => entry.file(res, rej)), path: prefix + entry.name });
		else if (entry.isDirectory) {
			const reader = entry.createReader();
			for (;;) {
				const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
				if (!batch.length) break;
				for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
			}
		}
	};
	for (const e of entries) await walk(e, "");
	return out;
}

/** Drag-and-drop onto a terminal window (TermWindow): the overlay while dragging, the sheet on drop. */
export function attachDrop(win) {
	const el = win.el;
	const where = h("div", { className: "dest" });
	const what = h("small", {});
	const overlay = h("div", { className: "dropzone", hidden: true },
		h("div", { className: "card" },
			uploadIcon(36),
			h("b", {}, "Drop to upload"),
			where,
			what));
	win.body.append(overlay);
	let drag = null; // { tab, target: Promise }
	const isFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
	const hide = () => {
		overlay.hidden = true;
		drag = null;
	};
	el.addEventListener("dragenter", (e) => {
		if (!isFiles(e) || win.upload) return;
		e.preventDefault();
		if (drag) return;
		const tab = win.active;
		drag = { tab, target: targetOf(tab) };
		const n = [...(e.dataTransfer.items ?? [])].filter((i) => i.kind === "file").length;
		where.replaceChildren(h("span", { className: "boxname" }, win.box.name), h("span", { className: "path mono" }, "…"));
		what.textContent = n ? `${plural(n, "item")}` : "";
		overlay.hidden = false;
		const mine = drag;
		drag.target.then((t) => {
			if (drag !== mine) return;
			where.lastChild.textContent = t.dir;
			what.textContent = [n && plural(n, "item"), `owned by ${t.user}`].filter(Boolean).join(" · ");
		}, (err) => {
			if (drag !== mine) return;
			where.lastChild.textContent = "";
			what.textContent = `Can't upload: ${err.message}`;
		});
	});
	el.addEventListener("dragover", (e) => {
		if (!drag) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = "copy";
	});
	el.addEventListener("dragleave", (e) => {
		if (drag && !el.contains(e.relatedTarget)) hide();
	});
	el.addEventListener("drop", (e) => {
		if (!drag) return;
		e.preventDefault();
		e.stopPropagation();
		const { tab, target } = drag;
		hide();
		const files = droppedFiles(e.dataTransfer);
		win.focus(false);
		showUpload(win, files, { tab, target });
	});
}

/**
 * The upload sheet in a terminal window, for `files` ([{ file, path }] or
 * a promise of them) into the active tab's directory (or `tab`'s, with
 * its already-asked `target`).
 */
export function showUpload(win, files, { tab = win.active, target = null } = {}) {
	win.upload?.close();
	const sheet = new UploadSheet(win, tab);
	win.upload = sheet;
	sheet.start(Promise.resolve(files), target ?? targetOf(tab));
	return sheet;
}

class UploadSheet {
	constructor(win, tab) {
		this.win = win;
		this.tab = tab;
		this.box = win.box;
		this.files = [];
		this.target = null;
		this.probe = null;
		this.forceExec = false;
		this.state = "loading"; // loading | ready | uploading | done | failed
		this.abort = { aborted: false };
		this.dirInput = h("input", { className: "mono", spellcheck: false, "aria-label": "Destination directory",
			oninput: () => this.reprobe(), onkeydown: (e) => this.onKey(e) });
		this.list = h("ul", { className: "upfiles" });
		this.note = h("p", { className: "note" });
		this.err = h("p", { className: "err", hidden: true });
		this.execBox = h("input", { type: "checkbox", onchange: (e) => ((this.forceExec = e.target.checked), this.render()) });
		this.cancelBtn = h("button", { onclick: () => this.cancel() }, "Cancel");
		this.goBtn = h("button", { className: "primary", disabled: true, onclick: () => this.go() }, "Upload");
		this.el = h("div", { className: "upsheet", role: "dialog", "aria-label": `Upload to ${this.box.name}`, onkeydown: (e) => this.onKey(e) },
			h("div", { className: "panel" },
				h("header", {}, uploadIcon(16), h("span", { className: "htitle" }, "Upload to "), h("span", { className: "boxname" }, this.box.name)),
				h("label", { className: "destrow" }, h("span", {}, "Into"), this.dirInput),
				this.list,
				h("label", { className: "check" }, this.execBox, " Make every file executable"),
				this.note,
				this.err,
				h("footer", {}, this.cancelBtn, this.goBtn)));
		win.body.append(this.el);
	}

	async start(files, target) {
		this.render();
		try {
			const [list, t] = await Promise.all([files, target]);
			if (this.closed) return;
			this.files = list.map((f) => ({ ...f, exec: false, sent: 0, state: "" }));
			this.target = t;
			this.dirInput.value = t.dir;
			await Promise.all(this.files.map(async (f) => (f.exec = await looksExecutable(f.file).catch(() => false))));
			await this.reprobe(true);
			this.state = "ready";
			this.render();
			this.goBtn.focus();
		} catch (e) {
			this.fail(e);
		}
	}

	/** Look again at what the destination holds (debounced while typing). */
	reprobe(now = false) {
		clearTimeout(this.probeTimer);
		const run = async () => {
			const dir = this.dirInput.value.trim();
			if (!dir.startsWith("/")) {
				this.probe = { bad: "The destination must be an absolute path (it starts with /)." };
				return this.render();
			}
			const seq = (this.probeSeq = (this.probeSeq ?? 0) + 1);
			try {
				const p = await probeUpload(this.box, dir, this.files.map((f) => f.path));
				if (seq === this.probeSeq) this.probe = { ...p, dir };
			} catch (e) {
				if (seq === this.probeSeq) this.probe = { bad: e.message };
			}
			this.render();
		};
		if (now === true) return run();
		this.probeTimer = setTimeout(run, 250);
	}

	get total() {
		return this.files.reduce((n, f) => n + f.file.size, 0);
	}

	/** Why Upload can't go ahead, if it can't. */
	blocker() {
		const p = this.probe;
		if (!this.files.length) return "Nothing to upload (empty folders are skipped).";
		if (!p) return "";
		if (p.bad) return p.bad;
		const dirs = this.files.filter((f) => p.dirs.has(f.path));
		if (dirs.length) return `${dirs.map((f) => f.path).join(", ")} ${dirs.length === 1 ? "is a directory" : "are directories"} there: rename or pick another destination.`;
		const replaced = this.files.filter((f) => p.existing.has(f.path)).reduce((n, f) => n + f.file.size, 0);
		if (p.availKB != null && (this.total - replaced) / 1024 > p.availKB) return `Not enough room: ${mb(this.total)} to upload, ${mb(p.availKB * 1024)} free there.`;
		return "";
	}

	render() {
		const busy = this.state === "uploading" || this.state === "done";
		this.dirInput.disabled = busy || this.state === "loading";
		this.execBox.disabled = busy;
		const p = this.probe;
		this.list.replaceChildren(...(this.state === "loading" ? [h("li", { className: "muted" }, "Reading the files and asking the box…")] : []),
			...this.files.map((f) => {
				const replaces = p?.existing?.has(f.path) && !p.dirs.has(f.path);
				const pct = f.file.size ? Math.round((100 * f.sent) / f.file.size) : f.state === "ok" ? 100 : 0;
				return h("li", { dataset: { state: f.state } },
					h("span", { className: "name mono", title: f.path }, f.path),
					(f.exec || this.forceExec) && h("span", { className: "tag", title: "Uploaded executable (mode 755)" }, "+x"),
					replaces && h("span", { className: "tag replaces", title: "A file with this name is there: it will be replaced" }, "replaces"),
					p?.dirs?.has(f.path) && h("span", { className: "tag replaces" }, "is a directory"),
					h("span", { className: "size" }, f.state === "ok" ? "✓" : f.state === "err" ? "failed" : mb(f.file.size)),
					(f.state === "up" || f.state === "ok") && h("i", { className: "fbar" }, h("i", { style: { width: `${pct}%` } })));
			}));
		const block = this.state === "ready" ? this.blocker() : "";
		const t = this.target;
		const owner = t ? `owned by ${t.user}${t.user !== t.group ? `:${t.group}` : ""} (${t.uid}:${t.gid})` : "";
		const free = p?.availKB != null ? `${mb(p.availKB * 1024)} free` : "";
		const newDir = p && !p.bad && !p.dirExists ? "the directory will be made" : "";
		if (this.state === "done") this.note.textContent = `Uploaded ${plural(this.files.length, "file")} (${mb(this.total)}) to ${this.probe?.dir ?? ""}.`;
		else if (this.state === "uploading") {
			const sent = this.files.reduce((n, f) => n + f.sent, 0);
			this.note.textContent = `Uploading… ${mb(sent)} of ${mb(this.total)}`;
		} else this.note.textContent = this.files.length ? [`${plural(this.files.length, "file")}, ${mb(this.total)}`, owner, newDir, free].filter(Boolean).join(" · ") : "";
		this.note.classList.toggle("ok", this.state === "done");
		if (this.state !== "failed") {
			this.err.hidden = !block;
			this.err.textContent = block;
		}
		this.goBtn.textContent = this.state === "done" ? "Done" : this.files.length > 1 ? `Upload ${this.files.length} files` : "Upload";
		this.goBtn.disabled = !(this.state === "done" || (this.state === "ready" && this.probe && !block));
		this.cancelBtn.hidden = this.state === "done";
	}

	async go() {
		if (this.state === "done") return this.close();
		if (this.state !== "ready" || this.blocker()) return;
		this.state = "uploading";
		const dir = this.probe.dir;
		this.render();
		const t = this.target;
		let last = 0;
		try {
			for (const f of this.files) {
				f.state = "up";
				this.render();
				await uploadFile(this.box, dir, f.path, f.file, { uid: t.uid, gid: t.gid, mode: f.exec || this.forceExec ? "755" : "644" }, (n) => {
					f.sent = n;
					if (Date.now() - last > 100) (last = Date.now(), this.render());
				}, this.abort);
				f.state = "ok";
			}
		} catch (e) {
			if (e.name === "AbortError") return;
			const f = this.files.find((x) => x.state === "up");
			if (f) f.state = "err";
			return this.fail(e);
		}
		this.state = "done";
		this.render();
		this.goBtn.focus();
		// It goes by itself, unless the pointer is on it: then when the pointer leaves.
		this.doneTimer = setTimeout(() => (this.el.matches(".panel:hover, :has(.panel:hover)") ? this.el.addEventListener("pointerleave", () => this.close(), { once: true }) : this.close()), 3500);
	}

	fail(e) {
		this.state = "failed";
		this.render();
		this.err.hidden = false;
		this.err.textContent = `Couldn't upload: ${e.message}`;
		this.goBtn.disabled = true;
		this.cancelBtn.textContent = "Close";
	}

	cancel() {
		this.abort.aborted = true;
		this.close();
	}

	onKey(e) {
		e.stopPropagation();
		if (e.key === "Escape") (e.preventDefault(), this.state === "done" ? this.close() : this.cancel());
		else if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey) (e.preventDefault(), this.go());
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.doneTimer);
		clearTimeout(this.probeTimer);
		this.el.remove();
		if (this.win.upload === this) this.win.upload = null;
		this.tab?.focus();
	}
}
