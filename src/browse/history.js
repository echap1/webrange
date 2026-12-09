// What a box's web browser windows have visited and downloaded, kept in
// localStorage like a browser profile's history: per box, so a box's
// windows share it and it outlives the windows (and a reload of the tab).

const KEY = "webrange-browse-history-v1";
const MAX_VISITS = 500;
const MAX_DOWNLOADS = 100;

export class BrowseHistory {
	constructor(storage = globalThis.localStorage) {
		this.storage = storage;
		this.listeners = new Set();
		try {
			this.data = JSON.parse(storage?.getItem(KEY) ?? "null") ?? {};
		} catch {
			this.data = {};
		}
	}

	of(box) {
		return (this.data[box] ??= { visits: [], downloads: [] });
	}

	/** Visits, newest first: { url, title, t }. One entry per URL (its latest visit). */
	visits(box) {
		return this.of(box).visits;
	}

	/** Downloads, newest first: { url, name, size, type, t }. */
	downloads(box) {
		return this.of(box).downloads;
	}

	/** A page was shown: it moves to the top (its title kept if this visit has none yet). */
	visit(box, url, title = "") {
		const list = this.of(box).visits;
		const i = list.findIndex((v) => v.url === url);
		const old = i >= 0 ? list.splice(i, 1)[0] : null;
		list.unshift({ url, title: title || old?.title || "", t: Date.now() });
		list.length = Math.min(list.length, MAX_VISITS);
		this.save();
	}

	/** The page at `url` got its title (after its visit was recorded). */
	title(box, url, title) {
		const v = this.of(box).visits.find((x) => x.url === url);
		if (!v || !title || v.title === title) return;
		v.title = title;
		this.save();
	}

	download(box, d) {
		const list = this.of(box).downloads;
		list.unshift({ ...d, t: Date.now() });
		list.length = Math.min(list.length, MAX_DOWNLOADS);
		this.save();
	}

	clear(box, what = "visits") {
		this.of(box)[what] = [];
		this.save();
	}

	/** Remove one visit (the History page's ×). */
	forget(box, url) {
		const o = this.of(box);
		o.visits = o.visits.filter((v) => v.url !== url);
		this.save();
	}

	save() {
		try {
			this.storage?.setItem(KEY, JSON.stringify(this.data));
		} catch {}
		for (const f of this.listeners) f();
	}

	onChange(f) {
		this.listeners.add(f);
		return () => this.listeners.delete(f);
	}
}
