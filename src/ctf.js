// CTF mode: a range whose config has a `ctf:` section is a set of
// challenges played in the boxes, with flags checked in the page.
//
//   ctf:
//     title: Two-subnet pivot
//     description: Get from the attacker box to the database.
//     challenges:
//       - name: Open ports
//         category: recon
//         points: 100
//         description: Which port is the web server on?
//         box: target                  # where it runs (shown with its address)
//         connection: http://target/   # how to reach it
//         flags: [sha256:9f86d0…]      # sha256:<hex of the flag>, regex:<pattern>, or the flag itself
//         caseInsensitive: false
//         hints: [Try nmap.]
//         requires: [Warmup]           # locked until these are solved
//
// There is no server, so flags are checked here, in the page: a flag kept
// as `sha256:<hex>` is the SHA-256 of the flag (of its lowercase form with
// caseInsensitive), so the link doesn't spell it out. That keeps honest
// players honest; it can't stop anyone reading the boxes themselves, which
// hold the flags in plain text.
//
// Progress (solved challenges, hints shown) is kept in this browser's
// localStorage, per range (a hash of its ctf section).

import { Sha256 } from "./sha256.js";

const enc = new TextEncoder();

/** SHA-256 of a string, as lowercase hex (synchronous: no SubtleCrypto needed, works on http:// too). */
export function sha256Hex(text) {
	const h = new Sha256();
	h.update(enc.encode(text));
	return h.hex();
}

export const HASH_RE = /^sha256:[0-9a-f]{64}$/;

/** A flag as kept in the config: `sha256:` and the hash of `flag` (lowercased first when caseInsensitive). */
export function hashFlag(flag, caseInsensitive = false) {
	return "sha256:" + sha256Hex(caseInsensitive ? flag.toLowerCase() : flag);
}

/** Whether `answer` is one of a challenge's flags. */
export function checkFlag(challenge, answer) {
	const a = String(answer ?? "").trim();
	if (!a) return false;
	const ci = !!challenge.caseInsensitive;
	for (const f of challenge.flags ?? []) {
		const flag = String(f);
		if (HASH_RE.test(flag)) {
			if (flag === hashFlag(a, ci)) return true;
		} else if (flag.startsWith("regex:")) {
			try {
				if (new RegExp(`^(?:${flag.slice(6)})$`, ci ? "i" : "").test(a)) return true;
			} catch {}
		} else if (ci ? flag.toLowerCase() === a.toLowerCase() : flag === a) return true;
	}
	return false;
}

/** Problems with a spec's ctf section, as rangeProblems() strings. */
export function ctfProblems(spec) {
	const ctf = spec.ctf;
	if (!ctf) return [];
	const out = [];
	const names = new Set();
	const boxes = new Set((spec.boxes ?? []).map((b) => b.name));
	for (const c of ctf.challenges ?? []) {
		const where = `challenge ${JSON.stringify(c.name ?? "")}`;
		if (!String(c.name ?? "").trim()) out.push(`${where}: needs a name`);
		else if (names.has(c.name)) out.push(`two challenges are named ${JSON.stringify(c.name)}`);
		names.add(c.name);
		for (const f of c.flags ?? []) {
			const s = String(f);
			if (/^sha256:/.test(s) && !HASH_RE.test(s)) out.push(`${where}: flag ${JSON.stringify(s)} is not sha256: and 64 lowercase hex digits`);
			if (s.startsWith("regex:")) {
				try {
					new RegExp(s.slice(6));
				} catch (e) {
					out.push(`${where}: flag ${JSON.stringify(s)} is not a valid regex`);
				}
			}
		}
		if (c.box != null && !boxes.has(c.box)) out.push(`${where}: unknown box ${JSON.stringify(c.box)}`);
		if (c.points != null && !(Number.isInteger(c.points) && c.points >= 0)) out.push(`${where}: points must be a whole number, 0 or more`);
	}
	for (const c of ctf.challenges ?? []) for (const r of c.requires ?? []) {
		if (!names.has(r)) out.push(`challenge ${JSON.stringify(c.name ?? "")}: requires unknown challenge ${JSON.stringify(r)}`);
		else if (r === c.name) out.push(`challenge ${JSON.stringify(c.name)}: requires itself`);
	}
	return out;
}

/** Solved challenges and shown hints for one range, kept in localStorage. */
export class CtfProgress {
	constructor(ctf) {
		this.key = "webrange-ctf:" + sha256Hex(JSON.stringify(ctf)).slice(0, 24);
		let saved = {};
		try {
			saved = JSON.parse(localStorage.getItem(this.key) ?? "{}") ?? {};
		} catch {}
		/** name -> solved time (ms) */
		this.solved = saved.solved ?? {};
		/** name -> number of hints shown */
		this.hints = saved.hints ?? {};
		/** name -> wrong answers */
		this.wrong = saved.wrong ?? {};
		this.started = saved.started ?? Date.now();
		this.save();
	}

	save() {
		try {
			localStorage.setItem(this.key, JSON.stringify({ solved: this.solved, hints: this.hints, wrong: this.wrong, started: this.started }));
		} catch {}
	}

	reset() {
		this.solved = {};
		this.hints = {};
		this.wrong = {};
		this.started = Date.now();
		this.save();
	}
}

/** Whether a challenge is open: everything it requires is solved. */
export const unlocked = (c, progress) => (c.requires ?? []).every((r) => progress.solved[r]);

/** Points scored and possible. */
export function score(ctf, progress) {
	let got = 0, of = 0;
	for (const c of ctf.challenges ?? []) {
		of += c.points ?? 0;
		if (progress.solved[c.name]) got += c.points ?? 0;
	}
	return { got, of };
}
