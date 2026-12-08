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
		if (!a || e.defaultPrevented || e.button !== 0 || a.hasAttribute("download") || !named(a.getAttribute("target"))) return;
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

	// --- the window's requests -------------------------------------------
	window.addEventListener("message", function (e) {
		if (e.source !== top || e.origin !== cfg.appOrigin || !e.data || !e.data.webrange) return;
		if (e.data.t === "reload") location.reload();
	});
})();
