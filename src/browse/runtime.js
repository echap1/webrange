// The view runtime: put at the top of every HTML page a web browser window
// shows (sw.js inserts it inline, first thing in <head>). It keeps the page
// inside its view and tells the window what it's showing:
//
// - Navigations (links, forms, location = ..., meta refresh, window.open,
//   history.pushState) that would leave the view are mapped back into it:
//   absolute paths ("/x") onto the page's own host, and http(s)://host/...
//   onto that host as the same box sees it. The Navigation API sees every
//   navigation; where a browser lacks it, clicks and submits are fixed up.
// - Links and window.open() aimed at a new window open in the browser
//   window instead (the WebRange window decides: a new tab).
// - The address (including pushState and #hash changes) and title go to
//   the WebRange window, which can't read them: the frame is on its own
//   origin.
//
// - document.cookie reads and writes the box's cookie jar (kept by the
//   WebRange tab, which sends the cookies with the box's requests), apart
//   from HttpOnly cookies, as in a browser.
// - WebSocket is a stand-in that asks the WebRange window for a socket,
//   which the tab opens from the box (src/browse/ws.js).
// - The window's keys (find, zoom, view source, history, address, reload)
//   reach it from inside the page too, and it finds text for the window's
//   find bar (window.find, with a count of the matches).
//
// It runs before the page's own scripts. ASCII only, and the same text on
// every page, so sw.js can allow it by hash in a page's CSP. Its settings
// come in its data-webrange attribute.
(function () {
	"use strict";
	var me = document.currentScript;
	var cfg = JSON.parse(me.getAttribute("data-webrange"));
	me.parentNode && me.parentNode.removeChild(me);
	var PREFIX = cfg.prefix; // <view base>view/<app>/<win>/<box>/
	var top = window.parent;
	var send = function (m) {
		m.webrange = 1;
		try { top.postMessage(m, cfg.appOrigin); } catch (e) {}
	};

	/** The target URL a view URL stands for, or null. */
	function targetOf(href) {
		if (String(href).indexOf(PREFIX) !== 0) return null;
		var m = /^(https?|wss?)\/([^/?#]+)(.*)$/.exec(String(href).slice(PREFIX.length));
		if (!m) return null;
		try {
			return new URL(m[1] + "://" + m[2] + (m[3].charAt(0) === "/" ? m[3] : "/" + m[3]));
		} catch (e) {
			return null;
		}
	}

	/** A URL as the page meant it, as a view URL in this box; null for what isn't ours (data:, blob:, javascript:, ...). */
	function toView(u, base) {
		try {
			u = new URL(String(u), base || document.baseURI);
		} catch (e) {
			return null;
		}
		if (u.href.indexOf(PREFIX) === 0) return u.href;
		if (u.origin === location.origin) {
			var t = targetOf(location.href);
			if (!t) return null;
			u = new URL(u.pathname + u.search + u.hash, t);
		} else if (!/^(https?|wss?):$/.test(u.protocol)) return null;
		return PREFIX + u.protocol.slice(0, -1) + "/" + u.host + u.pathname + u.search + u.hash;
	}
	window.__webrangeView = { toView: toView, targetOf: targetOf, send: send, cfg: cfg };

	// --- the address and title, for the window --------------------------
	var queued = false;
	function report() {
		if (queued) return;
		queued = true;
		setTimeout(function () {
			queued = false;
			var t = targetOf(location.href);
			if (t) send({ t: "loc", href: t.href, title: document.title || "" });
		}, 0);
	}
	report();
	document.addEventListener("DOMContentLoaded", function () {
		report();
		try {
			new MutationObserver(report).observe(document.head || document.documentElement, { childList: true, subtree: true, characterData: true });
		} catch (e) {}
	});
	window.addEventListener("load", report);
	window.addEventListener("hashchange", report);
	window.addEventListener("popstate", report);
	["pushState", "replaceState"].forEach(function (k) {
		var orig = history[k];
		history[k] = function (state, unused, url) {
			var args = [state, unused];
			if (url != null) args.push(toView(url) || url);
			var r = orig.apply(this, args);
			report();
			return r;
		};
	});

	// --- navigations -------------------------------------------------------
	var named = function (t) {
		if (!t || /^_self$/i.test(t)) return false;
		if (/^_(blank|top|parent)$/i.test(t)) return true;
		try { return !window.frames[t]; } catch (e) { return true; }
	};
	if (window.navigation && navigation.addEventListener) {
		navigation.addEventListener("navigate", function (e) {
			var dest = e.destination && e.destination.url;
			if (!dest || dest.indexOf(PREFIX) === 0 || !e.cancelable) return;
			var to = toView(dest);
			if (!to) return;
			e.preventDefault();
			if (e.formData) return post(to, e.formData);
			if (e.navigationType === "replace") location.replace(to);
			else location.assign(to);
		});
	}
	/** A form post the page sent outside the view: sent again to the view (form.submit() skips submit events). */
	function post(action, data) {
		var f = document.createElement("form");
		f.method = "post";
		f.action = action;
		f.style.display = "none";
		data.forEach(function (v, k) {
			if (typeof v !== "string") return;
			var i = document.createElement("input");
			i.type = "hidden";
			i.name = k;
			i.value = v;
			f.appendChild(i);
		});
		(document.body || document.documentElement).appendChild(f);
		HTMLFormElement.prototype.submit.call(f);
	}
	function fixLink(e) {
		var a = e.target && e.target.closest && e.target.closest("a[href], area[href]");
		if (!a) return;
		var to = toView(a.href);
		if (to && to !== a.href) a.href = to;
	}
	document.addEventListener("click", fixLink, true);
	// Last, after the page's own handlers: a link to a new window opens as a new tab of the browser window.
	window.addEventListener("click", function (e) {
		var a = e.target && e.target.closest && e.target.closest("a[href], area[href]");
		// A download link: the browser saves it; the window lists it (blob: and data: ones too).
		if (a && !e.defaultPrevented && e.button === 0 && a.hasAttribute("download"))
			return send({ t: "download", url: targetOf(a.href) ? targetOf(a.href).href : a.href.slice(0, 2000), name: a.getAttribute("download") || "" });
		if (!a || e.defaultPrevented || e.button !== 0 || !named(a.getAttribute("target"))) return;
		var to = toView(a.href);
		if (!to) return;
		e.preventDefault();
		send({ t: "open", url: to });
	});
	document.addEventListener("auxclick", fixLink, true);
	function fixForm(f) {
		var to = toView(f.action || location.href);
		if (to && to !== f.action) f.action = to;
		if (named(f.getAttribute("target"))) f.target = "_self";
	}
	document.addEventListener("submit", function (e) { fixForm(e.target); }, true);
	var submit = HTMLFormElement.prototype.submit;
	HTMLFormElement.prototype.submit = function () {
		fixForm(this);
		return submit.call(this);
	};
	var open = window.open;
	window.open = function (url, target, features) {
		var to = url == null || url === "" ? null : toView(url);
		if (target && !named(target)) {
			// This window or one of its frames.
			return open.call(window, to || url, target, features);
		}
		if (target && /^_(top|parent)$/i.test(target)) {
			if (to) location.assign(to);
			return window;
		}
		send({ t: "open", url: to });
		return null;
	};

	// --- script requests to absolute URLs ------------------------------------
	// http://host/... from a script would be mixed content on an HTTPS WebRange
	// before the worker could map it: map it here (page URLs and data: stay).
	var abs = function (u) {
		var s = String(u);
		if (!/^(https?:)?\/\//i.test(s.trim())) return u;
		var v = toView(s);
		return v || u;
	};
	var origFetch = window.fetch;
	window.fetch = function (input, init) {
		if (typeof input === "string" || input instanceof URL) input = abs(input);
		else if (input && input.url && abs(input.url) !== input.url) input = new Request(abs(input.url), input);
		return origFetch.call(this, input, init);
	};
	var xopen = XMLHttpRequest.prototype.open;
	XMLHttpRequest.prototype.open = function (method, url) {
		var args = Array.prototype.slice.call(arguments);
		args[1] = abs(url);
		return xopen.apply(this, args);
	};
	if (window.EventSource) {
		var ES = window.EventSource;
		window.EventSource = function (url, init) { return new ES(abs(url), init); };
		window.EventSource.prototype = ES.prototype;
		["CONNECTING", "OPEN", "CLOSED"].forEach(function (k) { window.EventSource[k] = ES[k]; });
	}
	// Elements given absolute URLs by script.
	var URL_PROPS = { HTMLImageElement: ["src"], HTMLScriptElement: ["src"], HTMLLinkElement: ["href"], HTMLIFrameElement: ["src"],
		HTMLSourceElement: ["src"], HTMLMediaElement: ["src"], HTMLEmbedElement: ["src"], HTMLObjectElement: ["data"], HTMLTrackElement: ["src"],
		HTMLInputElement: ["src"] };
	Object.keys(URL_PROPS).forEach(function (cls) {
		var C = window[cls];
		if (!C) return;
		URL_PROPS[cls].forEach(function (prop) {
			var d = Object.getOwnPropertyDescriptor(C.prototype, prop);
			if (!d || !d.set) return;
			Object.defineProperty(C.prototype, prop, { configurable: true, enumerable: d.enumerable, get: d.get,
				set: function (v) { d.set.call(this, abs(v)); } });
		});
	});
	var setAttr = Element.prototype.setAttribute;
	Element.prototype.setAttribute = function (name, value) {
		var n = String(name).toLowerCase();
		if ((n === "src" || n === "href" || n === "data" || n === "poster" || n === "action") && !(this instanceof HTMLAnchorElement)) value = abs(value);
		return setAttr.call(this, name, value);
	};

	// --- document.cookie --------------------------------------------------
	// The jar's cookies for this page's host (not HttpOnly), kept fresh by the window.
	var jar = cfg.cookies || [];
	var pathMatch = function (p, cp) { return p === cp || (p.indexOf(cp) === 0 && (cp.charAt(cp.length - 1) === "/" || p.charAt(cp.length) === "/")); };
	try {
		Object.defineProperty(document, "cookie", {
			configurable: true,
			get: function () {
				var t = targetOf(location.href), now = Date.now();
				if (!t) return "";
				return jar.filter(function (c) { return (c.expires == null || c.expires > now) && pathMatch(t.pathname, c.path); })
					.sort(function (a, b) { return b.path.length - a.path.length; })
					.map(function (c) { return c.name + "=" + c.value; }).join("; ");
			},
			set: function (v) {
				v = String(v);
				var t = targetOf(location.href);
				if (!t) return;
				var parts = v.split(";"), eq = parts[0].indexOf("=");
				if (eq < 0) return;
				var c = { name: parts[0].slice(0, eq).trim(), value: parts[0].slice(eq + 1).trim(), path: "/", expires: null };
				var dir = t.pathname.slice(0, t.pathname.lastIndexOf("/"));
				c.path = dir || "/";
				parts.slice(1).forEach(function (a) {
					var i = a.indexOf("="), k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase(), val = i < 0 ? "" : a.slice(i + 1).trim();
					if (k === "path" && val.charAt(0) === "/") c.path = val;
					else if (k === "max-age" && /^-?\d+$/.test(val)) c.expires = Date.now() + Number(val) * 1000;
					else if (k === "expires" && c.expires == null && !isNaN(Date.parse(val))) c.expires = Date.parse(val);
				});
				jar = jar.filter(function (o) { return !(o.name === c.name && o.path === c.path); });
				if (c.expires == null || c.expires > Date.now()) jar.push(c);
				send({ t: "cookie", value: v, url: t.href });
			},
		});
	} catch (e) {}

	// --- WebSocket -----------------------------------------------------------
	var NativeEvent = window.Event;
	function WebSocketShim(url, protocols) {
		if (!(this instanceof WebSocketShim)) throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator");
		var et = new EventTarget(), self = this;
		["addEventListener", "removeEventListener", "dispatchEvent"].forEach(function (k) { self[k] = et[k].bind(et); });
		var u;
		try {
			u = new URL(String(url), document.baseURI);
		} catch (e) {
			throw new DOMException("Failed to construct 'WebSocket': The URL '" + url + "' is invalid.", "SyntaxError");
		}
		// Addresses on the view's own origin (ws://" + location.host + "/...) mean the page's host.
		var t = targetOf(location.href);
		if (u.host === location.host && t) u = new URL((t.protocol === "https:" ? "wss://" : "ws://") + t.host + u.pathname + u.search);
		else if (u.href.indexOf(PREFIX) === 0) {
			var inner = targetOf(u.href);
			if (inner) u = new URL(inner.href.replace(/^http/, "ws"));
		}
		if (u.protocol === "http:") u.protocol = "ws:";
		if (u.protocol === "https:") u.protocol = "wss:";
		if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new DOMException("Failed to construct 'WebSocket': The URL's scheme must be either 'ws' or 'wss'.", "SyntaxError");
		protocols = protocols == null ? [] : typeof protocols === "string" ? [protocols] : Array.prototype.slice.call(protocols);
		this.url = u.href;
		this.readyState = 0;
		this.protocol = "";
		this.extensions = "";
		this.bufferedAmount = 0;
		this.binaryType = "blob";
		this.onopen = this.onmessage = this.onerror = this.onclose = null;
		var ch = new MessageChannel(), port = (this._port = ch.port1);
		var fire = function (ev, prop) {
			et.dispatchEvent(ev);
			if (typeof self[prop] === "function") self[prop].call(self, ev);
		};
		var queue = Promise.resolve();
		this._send = function (data) {
			queue = queue.then(function () {
				if (typeof Blob !== "undefined" && data instanceof Blob) return data.arrayBuffer();
				return data;
			}).then(function (d) {
				if (self.readyState === 1) port.postMessage({ t: "send", data: d });
			});
		};
		port.onmessage = function (e) {
			var m = e.data;
			if (m.t === "open") {
				self.readyState = 1;
				self.protocol = m.protocol || "";
				fire(new NativeEvent("open"), "onopen");
			} else if (m.t === "message") {
				var d = m.data;
				if (typeof d !== "string" && self.binaryType === "blob") d = new Blob([d]);
				fire(new MessageEvent("message", { data: d, origin: u.origin }), "onmessage");
			} else if (m.t === "error") fire(new NativeEvent("error"), "onerror");
			else if (m.t === "close") {
				self.readyState = 3;
				port.close();
				fire(new CloseEvent("close", { code: m.code, reason: m.reason, wasClean: m.wasClean }), "onclose");
			}
		};
		top.postMessage({ webrange: 1, t: "ws", url: u.href, protocols: protocols, page: t ? t.href : null }, cfg.appOrigin, [ch.port2]);
	}
	WebSocketShim.prototype.send = function (data) {
		if (this.readyState === 0) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", "InvalidStateError");
		if (this.readyState !== 1) return;
		if (ArrayBuffer.isView(data)) data = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		else if (!(data instanceof ArrayBuffer) && !(typeof Blob !== "undefined" && data instanceof Blob)) data = String(data);
		this._send(data);
	};
	WebSocketShim.prototype.close = function (code, reason) {
		if (this.readyState >= 2) return;
		this.readyState = 2;
		this._port.postMessage({ t: "close", code: code, reason: reason });
	};
	["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k, i) { WebSocketShim[k] = WebSocketShim.prototype[k] = i; });
	window.WebSocket = WebSocketShim;

	// --- the window's requests -------------------------------------------
	// --- the window's keys, pressed inside the page -----------------------
	// (A page sees its own keys first, as in a browser; what it leaves goes to the window.)
	window.addEventListener("keydown", function (e) {
		if (e.defaultPrevented || e.isComposing) return;
		var k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
		var c = (e.ctrlKey || e.metaKey) && !e.altKey;
		var ours = (c && !e.shiftKey && /^[flu=+\-0rhj]$/.test(k)) || (c && e.shiftKey && /^[tw+]$/.test(k)) ||
			k === "F5" || k === "F6" || k === "F3" || (e.altKey && !c && (k === "ArrowLeft" || k === "ArrowRight" || k === "Home"));
		if (k === "Escape") return send({ t: "key", key: k });
		if (!ours) return;
		e.preventDefault();
		send({ t: "key", key: k, ctrl: c, shift: e.shiftKey, alt: e.altKey });
	});

	// --- find in page (the window's find bar) -----------------------------
	var found = { q: "", n: 0, i: 0 };
	function countMatches(q) {
		if (!q || !document.body) return 0;
		var n = 0, needle = q.toLowerCase();
		var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
		for (var t = w.nextNode(); t; t = w.nextNode()) {
			var p = t.parentNode && t.parentNode.nodeName;
			if (p === "SCRIPT" || p === "STYLE" || p === "NOSCRIPT") continue;
			var s = t.nodeValue.toLowerCase();
			for (var at = s.indexOf(needle); at >= 0; at = s.indexOf(needle, at + needle.length)) n++;
		}
		return n;
	}
	function find(q, back) {
		var sel = window.getSelection();
		if (!q) {
			sel && sel.removeAllRanges();
			found = { q: "", n: 0, i: 0 };
			return send({ t: "found", q: q, n: 0, i: 0 });
		}
		if (q !== found.q) {
			// A new search starts from the top.
			sel && sel.removeAllRanges();
			found = { q: q, n: countMatches(q), i: 0 };
			back = false;
		}
		var ok = found.n > 0 && typeof window.find === "function" && window.find(q, false, !!back, true, false, false, false);
		if (ok) found.i = back ? (found.i <= 1 ? found.n : found.i - 1) : (found.i >= found.n ? 1 : found.i + 1);
		send({ t: "found", q: q, n: found.n, i: ok ? found.i : 0 });
	}

	window.addEventListener("message", function (e) {
		if (e.source !== top || e.origin !== cfg.appOrigin || !e.data || !e.data.webrange) return;
		if (e.data.t === "reload") location.reload();
		else if (e.data.t === "cookies" && Array.isArray(e.data.list)) jar = e.data.list;
		else if (e.data.t === "find") find(String(e.data.q || ""), !!e.data.back);
	});
})();
