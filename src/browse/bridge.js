// The WebRange tab's bridge on the view origin: a hidden frame the tab
// (client.js) embeds at bridge.html?app=<id>&parent=<tab origin>. It
// registers the view service worker (sw.js) on this origin, then passes
// the worker's requests to the tab over a MessagePort the tab hands it.
// The worker finds this frame by its URL (the app id), so a restarted
// worker reaches the tab again.

const params = new URLSearchParams(location.search);
const parentOrigin = params.get("parent");
const app = params.get("app");
let port = null;
const early = [];

const say = (m) => parent.postMessage({ webrangeBridge: app, ...m }, parentOrigin);

window.addEventListener("message", (e) => {
	if (e.source !== parent || e.origin !== parentOrigin || e.data?.webrangeBridge !== app || e.data.t !== "port") return;
	port = e.ports[0];
	for (const [data, ports] of early.splice(0)) port.postMessage(data, ports);
});

navigator.serviceWorker.addEventListener("message", (e) => {
	if (e.data?.t !== "webrange-browse") return;
	const transfer = [...e.ports];
	if (e.data.body) transfer.push(e.data.body);
	if (port) port.postMessage(e.data, transfer);
	else early.push([e.data, transfer]);
});
navigator.serviceWorker.startMessages();

try {
	if (!parentOrigin || !app) throw new Error("bridge.html needs ?app= and ?parent=");
	const reg = await navigator.serviceWorker.register(new URL("sw.js", import.meta.url), { scope: new URL("view/", import.meta.url).href });
	const sw = reg.active ?? (await activated(reg.installing ?? reg.waiting));
	if (!sw) throw new Error("the view service worker didn't start");
	say({ t: "ready", base: new URL("view/", import.meta.url).href });
} catch (e) {
	say({ t: "failed", message: e?.message ?? String(e) });
}

function activated(sw) {
	return new Promise((resolve, reject) => {
		if (!sw) return reject(new Error("the view service worker didn't install"));
		if (sw.state === "activated") return resolve(sw);
		sw.addEventListener("statechange", () => {
			if (sw.state === "activated") resolve(sw);
			else if (sw.state === "redundant") reject(new Error("the view service worker failed to install"));
		});
	});
}
