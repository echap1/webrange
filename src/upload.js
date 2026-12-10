// Uploads into a box (ui/upload.js draws them): files dropped on a
// terminal, or picked with the Upload button, written into the shell's
// working directory, owned by the shell's user.
//
// The shell's directory and user come from /proc/<pid> in the box (the
// pty's pid: the box's own for terminals in the browser, and for local
// Docker boxes the pid the login shell printed as it started, local.js).
// Without a shell, the box's default user's home (or the image's working
// directory) is the target.
//
// Bytes go the way box.writeFiles() sends `files:`: in the browser, base64
// in chunks small enough for any exec, decoded in the box; to a local
// Docker box, raw over exec's stdin (bigger chunks, and no base64 needed in
// the image). Each file is written beside its destination under a hidden
// name, then owned, given its mode and renamed over it, so a cancelled or
// failed upload never leaves half a file under the real name.

import { bytesToBase64 } from "./range.js";

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Base64 characters per exec in the browser (as box.js CHUNK). */
const B64_CHUNK = 48 * 1024;
/** Raw bytes per exec to a local Docker box (stdin of docker exec). */
const RAW_CHUNK = 1024 * 1024;

/**
 * Shell lines that walk `rest` (a path relative to the root $R) the way
 * the box would, resolving symlinks inside the root (an image's
 * /var/run -> /run is its own /run), making missing directories with
 * `mkdirCmd` (on "$R$cur"). They leave the parent in $cur and the last
 * part in $name. Box `files:` and uploads share them.
 */
export function resolveSh(mkdirCmd = `mkdir -p "$R$cur"`) {
	return [
		"cur= n=0 name=",
		"while [ -n \"$rest\" ]; do",
		"  c=${rest%%/*}; case $rest in */*) rest=${rest#*/};; *) rest=;; esac",
		"  case $c in ''|.) continue;; esac",
		"  [ -n \"$rest\" ] || { name=$c; break; }",
		"  case $c in ..) cur=${cur%/*}; continue;; esac",
		"  if [ -L \"$R$cur/$c\" ]; then",
		"    n=$((n+1)); [ $n -lt 40 ] || { echo 'too many symlinks' >&2; exit 1; }",
		"    t=$(readlink \"$R$cur/$c\"); case $t in /*) cur=;; esac; rest=$t/$rest",
		`  else cur=$cur/$c; [ -d "$R$cur" ] || ${mkdirCmd}; fi`,
		"done",
	];
}

/** Where the box's files are, for shell commands run as root by box.sh: "" or an in-browser image box's root. */
const rootOf = (box) => (box.local ? "" : box.root);

/** Reads a process's uid and gid ($p) into $u $g, and their names from $R's passwd/group into $un $gn, in plain sh. */
const WHO_SH = [
	"u= g=; while read -r k a b; do case $k in Uid:) u=$a;; Gid:) g=$a;; esac; done < /proc/$p/status",
	"un= gn=; while IFS=: read -r n x i rest; do [ \"$i\" = \"$u\" ] && { un=$n; break; }; done < \"$R/etc/passwd\" 2>/dev/null",
	"while IFS=: read -r n x i rest; do [ \"$i\" = \"$g\" ] && { gn=$n; break; }; done < \"$R/etc/group\" 2>/dev/null",
	"printf '%s\\n%s\\n%s\\n%s\\n%s\\n' \"$d\" \"$u\" \"$g\" \"$un\" \"$gn\"",
];

function parseWho(out, root = "") {
	const [d = "", u = "", g = "", un = "", gn = ""] = String(out).split("\n");
	let dir = d.trim();
	if (root && (dir === root || dir.startsWith(root + "/"))) dir = dir.slice(root.length) || "/";
	if (!dir.startsWith("/")) throw new Error("couldn't read the shell's directory");
	const uid = /^\d+$/.test(u) ? +u : 0, gid = /^\d+$/.test(g) ? +g : uid;
	return { dir, uid, gid, user: un || String(uid), group: gn || String(gid) };
}

/**
 * Where an upload goes and who will own it: { dir, uid, gid, user, group }.
 * `pid` is the shell's (its working directory and user), else the box's
 * default user's home (an image box's: its working directory, or home).
 */
export async function uploadTarget(box, pid) {
	if (box.state === "failed" || box.state === "stopped") throw new Error(`${box.name} isn't running`);
	await box.ready;
	if (pid) {
		const R = rootOf(box);
		const r = await box.sh([
			`p=${Number(pid)} R=${shq(R)}`,
			"d=$(readlink /proc/$p/cwd 2>/dev/null) || d=$(cd /proc/$p/cwd 2>/dev/null && pwd -P) || { echo \"the shell has gone\" >&2; exit 1; }",
			...WHO_SH,
		].join("\n"));
		if (!r.exitCode) return parseWho(r.stdout, R);
	}
	const sh = [
		"p=$$ R=",
		"d=$(pwd); if [ \"$d\" = / ] && [ -n \"$HOME\" ] && [ -d \"$HOME\" ]; then d=$HOME; fi",
		...WHO_SH,
	].join("\n");
	let r;
	if (box.local) r = await box.vm.exec("/bin/sh", ["-c", sh]);
	else if (box.isImage) r = await box.enterSh(sh, { user: box.image?.config?.User || "0" });
	else r = await box.vm.exec("sh", ["-c", sh]);
	if (r.exitCode) throw new Error(r.stderr?.trim() || `exit ${r.exitCode}`);
	return parseWho(r.stdout);
}

/**
 * What an upload of `paths` (relative to `dir`) would do: { dirExists,
 * existing: Set of paths already there, dirs: Set of those that are
 * directories, availKB (null if the box has no df) }.
 */
export async function probeUpload(box, dir, paths) {
	const R = rootOf(box);
	const r = await box.sh([
		`R=${shq(R)} D=${shq(R + dir.replace(/\/+$/, ""))}`,
		"[ -d \"$D/\" ] && echo 'dir:'",
		"t=$D; while [ -n \"$t\" ] && [ ! -d \"$t\" ]; do t=${t%/*}; done; [ -n \"$t\" ] || t=/",
		"df -kP \"$t\" 2>/dev/null | { read -r h; read -r a b c av rest; [ -n \"$av\" ] && echo \"avail:$av\"; }",
		`for f in ${paths.map(shq).join(" ")}; do`,
		"  if [ -d \"$D/$f\" ] && [ ! -L \"$D/$f\" ]; then printf 'd:%s\\n' \"$f\"",
		"  elif [ -e \"$D/$f\" ] || [ -L \"$D/$f\" ]; then printf 'x:%s\\n' \"$f\"; fi",
		"done",
		"true",
	].join("\n"));
	const out = { dirExists: false, existing: new Set(), dirs: new Set(), availKB: null };
	for (const line of String(r.stdout).split("\n")) {
		if (line === "dir:") out.dirExists = true;
		else if (line.startsWith("avail:")) out.availKB = +line.slice(6) || 0;
		else if (line.startsWith("x:")) out.existing.add(line.slice(2));
		else if (line.startsWith("d:")) (out.existing.add(line.slice(2)), out.dirs.add(line.slice(2)));
	}
	return out;
}

/**
 * Write one File (or Blob) to `dir`/`path` in the box, as `who` (uid,
 * gid) with `mode` (octal string). `onProgress(bytesSent)` after each
 * chunk; `signal.aborted` stops between chunks (and removes the partial
 * file).
 */
export async function uploadFile(box, dir, path, file, { uid = 0, gid = 0, mode = "644" } = {}, onProgress = () => {}, signal = {}) {
	const R = rootOf(box);
	const run = async (cmd, what) => {
		const r = await box.sh(cmd);
		if (r.exitCode) throw new Error(`${what}: ${(r.stderr || r.stdout || "").trim() || `exit ${r.exitCode}`}`);
		return r.stdout;
	};
	// Make the parents (owned by the uploader), and name the destination and its partial file.
	const own = `chown ${uid}:${gid} "$R$cur"`;
	const out = await run([
		"set -e",
		`R=${shq(R)} rest=${shq(`${dir.replace(/\/+$/, "")}/${path}`.replace(/^\/+/, ""))}`,
		...resolveSh(`{ mkdir -p "$R$cur" && ${own}; }`),
		"[ -n \"$name\" ] || { echo 'no file name' >&2; exit 1; }",
		"p=$R$cur/$name",
		"if [ -d \"$p\" ] && [ ! -L \"$p\" ]; then echo \"$cur/$name is a directory\" >&2; exit 1; fi",
		"printf '%s\\n%s' \"$p\" \"$R$cur/.$name.webrange-part\"",
	].join("\n"), "making its directory");
	const [p, part] = out.split("\n");
	const tmp = `/tmp/.webrange-upload-${Math.random().toString(36).slice(2)}.b64`;
	const cleanup = () => box.sh(`rm -f ${shq(part)} ${shq(tmp)}`).catch(() => {});
	try {
		let sent = 0;
		if (box.local) {
			// Raw bytes on stdin; the first chunk (or none, for an empty file) starts the part file.
			await run(`: > ${shq(part)}`, "writing");
			for (let off = 0; off < file.size; off += RAW_CHUNK) {
				if (signal.aborted) throw new DOMException("cancelled", "AbortError");
				const bytes = new Uint8Array(await file.slice(off, off + RAW_CHUNK).arrayBuffer());
				const r = await box.vm.exec("/bin/sh", ["-c", "cat >> \"$1\"", "sh", part], { user: "root", stdin: bytes });
				if (r.exitCode) throw new Error(`writing: ${r.stderr?.trim() || `exit ${r.exitCode}`}`);
				onProgress((sent += bytes.length));
			}
		} else {
			await run(`: > ${tmp}`, "writing");
			const raw = (B64_CHUNK / 4) * 3;
			for (let off = 0; off < file.size; off += raw) {
				if (signal.aborted) throw new DOMException("cancelled", "AbortError");
				const bytes = new Uint8Array(await file.slice(off, off + raw).arrayBuffer());
				await run(`printf '%s' ${shq(bytesToBase64(bytes))} >> ${tmp}`, "writing");
				onProgress((sent += bytes.length));
			}
			await run(`base64 -d ${tmp} > ${shq(part)}; s=$?; rm -f ${tmp}; exit $s`, "decoding");
		}
		if (signal.aborted) throw new DOMException("cancelled", "AbortError");
		await run(`chown ${uid}:${gid} ${shq(part)} && chmod ${mode} ${shq(part)} && mv -f ${shq(part)} ${shq(p)}`, "saving");
		onProgress(file.size);
	} catch (e) {
		await cleanup();
		throw e;
	}
}

/** ELF binaries and #! scripts: uploaded executable. */
export async function looksExecutable(file) {
	if (!file.size) return false;
	const b = new Uint8Array(await file.slice(0, 4).arrayBuffer());
	return (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) || (b[0] === 0x23 && b[1] === 0x21);
}
