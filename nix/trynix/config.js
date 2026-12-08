// WebRange's stand-in for Trynix's site/js/config.js: the constants the
// Trynix modules we reuse (closure, substituters, multiverse, nar, hash,
// cache) import. Trynix's own picks an engine from the page's query
// string; WebRange boxes are always unkernel, so always aarch64-linux.

export const CACHE_URL = "https://cache.nixos.org";
export const MULTIVERSE_URL = "https://nixmultiverse.com";
export const SYSTEM = "aarch64-linux";
export const MULTIVERSE_SITE_SYSTEM = "x86_64-linux";
export const DIGEST_LENGTH = 32;
export const DIGEST_PATTERN = /^[0-9a-z]{32}$/;
export const FETCH_CONCURRENCY = 20;
export const NAR_CONCURRENCY = 4;
// Trynix serves GL drivers from its own origin; WebRange has none yet,
// so the manifest 404s and the site substituter holds nothing.
export const GL_CACHE = new URL("./site-cache", import.meta.url).href;
export const GL_DRIVERS = new URL("./site-cache/drivers.json", import.meta.url).href;
