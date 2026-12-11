// What the Nix store (nix-store.js) and image layers (oci.js) keep in the
// origin private file system, and evicting the least recently used of it
// once the total passes a limit (Settings > Storage), so a phone that ran a
// few image ranges doesn't end up holding gigabytes it will never read again.
//
// A ledger file in the OPFS root records each entry's size and when a range
// last used it:
//   { v: 1, entries: { "nix/<basename>": { size, used }, "oci/<hex>": { size, used } } }
// Every tab of the site shares it, so it is read and written under a Web
// Lock. An entry this tab's ranges use is never evicted, nor one another
// tab used in the last RECENT_MS (running tabs touch theirs every
// REFRESH_MS). Entries the ledger doesn't know yet (from before it existed)
// are sized from their files, used as of their manifest's write time.
// Half-written entries (no manifest, from a closed tab or a full disk) are
// deleted once they are an hour old.

import { MANIFEST, STORE_DIR } from "./store-layout.js";
import { LAYER_MANIFEST, LAYER_TAR, OCI_DIR } from "./oci-fs.js";

const LEDGER = "webrange-opfs-usage-v1.json";
const LOCK = "webrange-opfs-usage";
const RECENT_MS = 15 * 60_000;
const REFRESH_MS = 5 * 60_000;
const ORPHAN_MS = 60 * 60_000;
const GB = 1e9;
const LIMIT_KEY = "webrange.storageLimitGB";

/** Phones get less: their storage is smaller and shared with everything else. */
const phone = () => globalThis.matchMedia?.("(pointer: coarse) and (max-width: 900px)").matches ?? false;
export const defaultLimitGB = () => (phone() ? 2 : 6);

/** The limit in GB this browser set (0: no limit), or the default. */
export function getLimitGB() {
	const v = globalThis.localStorage?.getItem(LIMIT_KEY);
	return v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : defaultLimitGB();
}
export function setLimitGB(n) {
	if (n == null) localStorage.removeItem(LIMIT_KEY);
	else localStorage.setItem(LIMIT_KEY, String(n));
}

async function dirs() {
	const root = await navigator.storage.getDirectory();
	const nix = await root.getDirectoryHandle(STORE_DIR).catch(() => null);
	const oci = await root.getDirectoryHandle(OCI_DIR).then((d) => d.getDirectoryHandle("layers")).catch(() => null);
	return { root, nix, oci };
}

async function readLedger(root) {
	try {
		const l = JSON.parse(await (await (await root.getFileHandle(LEDGER)).getFile()).text());
		if (l?.v === 1 && l.entries) return l;
	} catch {}
	return { v: 1, entries: {}, scanned: false };
}

async function writeLedger(root, ledger) {
	const w = await (await root.getFileHandle(LEDGER, { create: true })).createWritable();
	await w.write(JSON.stringify(ledger));
	await w.close();
}

/** Run fn with the ledger held (the lock when the browser has Web Locks). */
async function locked(fn) {
	return navigator.locks ? navigator.locks.request(LOCK, fn) : fn();
}

class OpfsUsage {
	constructor() {
		/** Keys this tab's ranges use: never evicted from here. */
		this.inUse = new Set();
		/** key -> { size, used } waiting to be written. */
		this.pending = new Map();
		this.flushing = null;
		this.timer = null;
		this.refresher = null;
		this.log = () => {};
		/** How old a half-written entry must be to be deleted (tests shorten it). */
		this.orphanMs = ORPHAN_MS;
	}

	/** The ranges here use these entries now; size when it is known (a fresh write). */
	touch(keys, size) {
		const now = Date.now();
		for (const k of keys) {
			this.inUse.add(k);
			const prev = this.pending.get(k);
			this.pending.set(k, { size: size ?? prev?.size, used: now });
		}
		this.refresher ??= setInterval(() => this.touch([...this.inUse]), REFRESH_MS);
		this.schedule();
	}

	/** Write what was touched, then evict down to the limit (soon, once, off the boot path). */
	schedule(delay = 10_000) {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.settle().catch((e) => this.log(`[storage] ${e?.message ?? e}`)), delay);
	}

	async settle() {
		if (!navigator.storage?.getDirectory) return null;
		this.flushing ??= locked(() => this.settleLocked()).finally(() => (this.flushing = null));
		return this.flushing;
	}

	async settleLocked() {
		const { root, nix, oci } = await dirs();
		const ledger = await readLedger(root);
		const pending = this.pending;
		this.pending = new Map();
		for (const [k, v] of pending) {
			const e = (ledger.entries[k] ??= { size: null, used: 0 });
			if (v.size != null) e.size = v.size;
			e.used = Math.max(e.used, v.used);
		}
		await this.reconcile(ledger, nix, oci);
		const evicted = await this.evict(ledger, nix, oci);
		await writeLedger(root, ledger);
		return evicted;
	}

	/** Bring the ledger in line with what is really there; size what it lacks; drop half-written leftovers. */
	async reconcile(ledger, nix, oci) {
		const now = Date.now();
		const seen = new Set();
		const kinds = [["nix", nix, MANIFEST], ["oci", oci, LAYER_MANIFEST]];
		for (const [kind, dir, manifestName] of kinds) {
			if (!dir) continue;
			for await (const [name, h] of dir.entries()) {
				if (h.kind !== "directory") continue;
				const key = `${kind}/${name}`;
				const e = ledger.entries[key];
				if (e?.size != null) {
					seen.add(key);
					continue;
				}
				let manifest;
				try {
					manifest = await (await h.getFileHandle(manifestName)).getFile();
				} catch {
					// No manifest: being written by some tab now, or left half-written.
					if (!this.inUse.has(key) && (await newest(h)) < now - this.orphanMs) {
						await dir.removeEntry(name, { recursive: true }).catch(() => {});
						this.log(`[storage] removed half-written ${key}`);
					}
					continue;
				}
				seen.add(key);
				const size = kind === "nix" ? nixSize(JSON.parse(await manifest.text())) : (await (await h.getFileHandle(LAYER_TAR)).getFile()).size;
				ledger.entries[key] = { size, used: Math.max(e?.used ?? 0, manifest.lastModified) };
			}
		}
		for (const key of Object.keys(ledger.entries)) if (!seen.has(key)) delete ledger.entries[key];
	}

	async evict(ledger, nix, oci) {
		const limit = getLimitGB() * GB;
		let total = Object.values(ledger.entries).reduce((n, e) => n + (e.size ?? 0), 0);
		if (!limit || total <= limit) return [];
		const now = Date.now();
		const victims = Object.entries(ledger.entries)
			.filter(([k, e]) => !this.inUse.has(k) && e.used < now - RECENT_MS)
			.sort((a, b) => a[1].used - b[1].used);
		const evicted = [];
		for (const [key, e] of victims) {
			if (total <= limit) break;
			const [kind, name] = key.split("/");
			const dir = kind === "nix" ? nix : oci;
			try {
				await dir.removeEntry(name, { recursive: true });
			} catch {
				continue;
			}
			delete ledger.entries[key];
			total -= e.size ?? 0;
			evicted.push(key);
		}
		if (evicted.length) this.log(`[storage] over ${getLimitGB()} GB: removed ${evicted.length} least recently used entries`);
		return evicted;
	}

	/** { nix: { count, bytes }, oci: { count, bytes }, limit } for Settings. */
	async summary() {
		await this.settle();
		const { root } = await dirs();
		const ledger = await readLedger(root);
		const out = { nix: { count: 0, bytes: 0 }, oci: { count: 0, bytes: 0 }, limit: getLimitGB() * GB };
		for (const [k, e] of Object.entries(ledger.entries)) {
			const s = out[k.split("/")[0]];
			if (!s) continue;
			s.count++;
			s.bytes += e.size ?? 0;
		}
		return out;
	}
}

const nixSize = (manifest) => manifest.entries.reduce((n, r) => n + (r.t === "f" ? r.s : 0), 0);

/** The latest write time of anything in a directory (0 when empty). */
async function newest(dir) {
	let t = 0;
	for await (const [, h] of dir.entries()) {
		if (h.kind === "file") t = Math.max(t, (await h.getFile()).lastModified);
		else t = Math.max(t, await newest(h));
	}
	return t;
}

/** The one ledger keeper for this page. */
export const usage = new OpfsUsage();
