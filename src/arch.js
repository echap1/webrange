// A box's CPU architecture, and the engine that runs it.
//
//   arm64  (default)  unkernel: Linux compiled to WebAssembly running an
//                     aarch64 Alpine userland. Boots in about a second.
//   amd64             QEMU compiled to WebAssembly (qemu-wasm) emulating an
//                     x86_64 PC with an x86_64 Alpine guest. Slower to boot
//                     and to run, but runs x86 binaries natively.
//
// The names are Docker/OCI's, so an image's platform and a box's arch read
// the same. Everything that differs per arch lives here: the worker that
// runs the box, the Nix system its packages are built for, and how its
// extra network cards are made.

export const ARCHES = {
	arm64: {
		label: "ARM64 (unkernel, fast)",
		engine: "unkernel",
		nixSystem: "aarch64-linux",
		worker: new URL("./box-worker.js", import.meta.url),
		/** eth1+ are TAPs made in the guest by tapvsock (kwnet is a single card). */
		extraNics: "tapvsock",
		/** Usual seconds from start to a shell, for the UI. */
		bootSeconds: 2,
	},
	amd64: {
		label: "x86-64 (QEMU, slower)",
		engine: "qemu",
		nixSystem: "x86_64-linux",
		worker: new URL("./qemu-worker.js", import.meta.url),
		/** eth1+ are real virtio-net cards. */
		extraNics: "native",
		bootSeconds: 30,
		/** The page must be cross-origin isolated (SharedArrayBuffer for QEMU's threads). */
		needsIsolation: true,
		engineUrl: new URL("../vendor/qemu", import.meta.url).href,
		guestUrl: new URL("../vendor/x86", import.meta.url).href,
	},
};

export const DEFAULT_ARCH = "arm64";

const ALIASES = { arm64: "arm64", aarch64: "arm64", arm: "arm64", amd64: "amd64", x86_64: "amd64", "x86-64": "amd64", x86: "amd64", x64: "amd64" };

/** The canonical name for `a` (an alias, any case), the default for none, or null when unknown. */
export function normalizeArch(a) {
	if (a == null || a === "") return DEFAULT_ARCH;
	return ALIASES[String(a).toLowerCase()] ?? null;
}

/** A box spec's arch entry (ARCHES[...]); unknown names fall back to the default. */
export const archOf = (box) => ARCHES[normalizeArch(box?.arch) ?? DEFAULT_ARCH];

/**
 * Foreign machines' binaries in an image, run through qemu-user from the
 * Nix store (pin "qemu-user"): binfmt_misc magic and mask per Docker arch,
 * the same as unkernel's own /etc/kw-binfmt.sh and qemu's qemu-binfmt-conf.sh.
 */
export const QEMU_BINFMT = {
	amd64: ["x86_64", "\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00",
		"\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff"],
	386: ["i386", "\\x7fELF\\x01\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x03\\x00",
		"\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff"],
	arm: ["arm", "\\x7fELF\\x01\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x28\\x00",
		"\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff"],
	riscv64: ["riscv64", "\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\xf3\\x00",
		"\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff"],
};
