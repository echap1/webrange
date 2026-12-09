// Headless check of web browser windows (src/browse/, src/ui/browser-window.js):
// a page loads in a window on the page as one box would load it. Three
// boxes on two networks, so requests must leave from the client box and
// cross a router:
//
//   client (dmz 10.1.0.10) ── r (router) ── web (far 10.3.0.10, busybox httpd)
//
// Checks: the page and its stylesheet load, the server sees the client's
// address, names resolve from the box's /etc/hosts, absolute-path links,
// redirects, cookies kept per box, a form POST, gzip, back/forward, and an
// error page for a closed port; HTTPS and wss:; tabs, zoom, find, view
// source, downloads and history. X86=1 makes the client an amd64 (QEMU) box,
// whose connections go through wragent instead of tcpvsock.
//
//   node scripts/browser.mjs [site-root]
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeRange } from "../src/range.js";

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const port = 18000 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, [fileURLToPath(new URL("serve.mjs", import.meta.url)), ...process.argv.slice(2)],
	{ env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((r) => server.stdout.once("data", r));
process.on("exit", () => server.kill());

const x86 = !!process.env.X86;
// The web box's HTTPS certificate, from a range CA the client box doesn't trust until told to.
const pki = mkdtempSync(join(tmpdir(), "webrange-pki-"));
const ossl = (...a) => execFileSync("openssl", a, { cwd: pki, stdio: ["ignore", "ignore", "pipe"] });
ossl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Range CA");
ossl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "web.key", "-out", "web.csr", "-subj", "/CN=web");
writeFileSync(join(pki, "ext"), "subjectAltName=DNS:web,IP:10.3.0.10\n");
ossl("x509", "-req", "-in", "web.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "web.pem", "-days", "2", "-extfile", "ext");
const pem = (f) => readFileSync(join(pki, f), "utf8");
// The web box's site: a small Python server (Nix python3).
const pages = {
	"/": `<!doctype html><html><head><title>Web box</title><link rel="stylesheet" href="/style.css"></head>
<body><h1 id="hello">hello from web</h1><p><a id="abs" href="/page2.html">page two</a></p>
<form id="f" method="post" action="/echo"><input name="q" value="a b&c"><button>send</button></form></body></html>`,
	"/style.css": "h1 { color: rgb(1, 2, 3); }",
	"/dark.html": `<!doctype html><style>html { color-scheme: light dark; }</style><h1 id="d">both schemes</h1>`,
	"/nav.html": `<!doctype html><title>Nav</title><p id="nav">nav page</p>
<button id="loc" onclick="location.href='/page2.html'">location</button>
<button id="assign" onclick="location.assign('http://web/page2.html')">assign</button>
<button id="wopen" onclick="window.open('/page2.html')">open</button>
<button id="push" onclick="history.pushState({}, '', '/pushed?x=1'); document.title = 'Pushed'">push</button>
<a id="blank" href="/page2.html" target="_blank">new window</a>
<form id="sub" method="post" action="/echo"><input name="via" value="submit()"></form>
<button id="fsub" onclick="document.getElementById('sub').submit()">form.submit</button>
<button id="top" onclick="try { document.title = 'parent ' + parent.document.title } catch (e) { document.title = 'blocked ' + e.name }">parent</button>`,
	"/cookiejs.html": `<!doctype html><title>Cookies</title><p id="seen"></p><p id="sent"></p><script>
document.getElementById("seen").textContent = "seen=" + document.cookie;
document.cookie = "js=1; path=/";
fetch("/cookie").then((r) => r.text()).then((t) => { document.getElementById("sent").textContent = t.trim(); });
</script>`,
	"/ws.html": `<!doctype html><title>WS</title><p id="ws">connecting</p><script>
const out = [];
const ws = new WebSocket(location.search === "?s" ? "wss://web/ws" : "ws://" + location.host + "/ws");
ws.binaryType = "arraybuffer";
ws.onopen = () => { ws.send("hello"); ws.send(new Uint8Array([1, 2, 3])); ws.send("x".repeat(70000)); };
ws.onmessage = (e) => {
	out.push(typeof e.data === "string" ? (e.data.length > 100 ? "long" + e.data.length : e.data) : "bin" + new Uint8Array(e.data).join(","));
	if (out.length === 3) ws.close(1000, "done");
};
ws.onclose = (e) => { document.getElementById("ws").textContent = out.join(" ") + " closed " + e.code + " " + e.wasClean; };
</script>`,
	"/abs.html": `<!doctype html><title>Abs</title><link rel="stylesheet" href="http://web/abs.css">
<img id="i" src="http://web/pic.png" srcset="http://web/pic.png 1x, //web/pic.png 2x"><div id="bg" style="background:url('http://web/pic.png')">bg</div>
<p id="t">see http://web/ here</p><p id="f"></p><img id="j">
<script>fetch("http://web/whoami").then((r) => r.text()).then((t) => { document.getElementById("f").textContent = t.trim(); });
document.getElementById("j").src = "http://web/pic.png";</script>`,
	"/abs.css": "#t { color: rgb(4, 5, 6); } #bg { background-image: url(http://web/pic.png); }",
	"/find.html": `<!doctype html><title>Find</title><p>needle one</p><p>hay NEEDLE two</p><script>var x = "needle";</script><p id="f3">needle three</p>`,
	"/dl.html": `<!doctype html><title>Downloads</title><a id="att" href="/file.bin">attachment</a> <a id="dla" href="/plain.txt" download="saved.txt">download attribute</a>`,
	"/page2.html": `<!doctype html><title>Page two</title><p id="p2">this is page two</p><a id="up" href="http://web/">home</a>`,
};
const serverPy = `
import base64, gzip, http.server, json
PAGES = json.loads(${JSON.stringify(JSON.stringify(pages))})
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def send(self, code, body, ctype="text/plain", extra=()):
        body = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in extra: self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        p = self.path.split("?", 1)[0]
        if p in PAGES: return self.send(200, PAGES[p], "text/css" if p.endswith(".css") else "text/html")
        if p == "/pic.png": return self.send(200, base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), "image/png")
        if p == "/file.bin": return self.send(200, bytes(range(256)) * 4, "application/octet-stream", extra=[("Content-Disposition", 'attachment; filename="report.bin"')])
        if p == "/plain.txt": return self.send(200, "plain text")
        if p == "/port": return self.send(200, str(self.client_address[1]))
        if p in ("/secret", "/other/secret"):
            users = {"/secret": "admin:pw", "/other/secret": "bob:x"}
            got = self.headers.get("Authorization", "")
            if got == "Basic " + base64.b64encode(users[p].encode()).decode(): return self.send(200, "welcome " + users[p].split(":")[0])
            return self.send(401, "who are you", extra=[("WWW-Authenticate", 'Basic realm="Lab"')])
        if p == "/whoami": return self.send(200, "remote=" + self.client_address[0])
        if p == "/cookie": return self.send(200, "cookie=" + (self.headers.get("Cookie") or ""), extra=[("Set-Cookie", "visit=yes; Path=/")])
        if p == "/redir": return self.send(302, "", extra=[("Location", "/page2.html")])
        if p == "/setcookies": return self.send(200, "set", extra=[("Set-Cookie", "visit=yes; Path=/"), ("Set-Cookie", "secret=s; Path=/; HttpOnly")])
        if p == "/ws" and self.headers.get("Upgrade", "").lower() == "websocket": return self.websocket()
        if p == "/csp": return self.send(200, "<!doctype html><title>CSP page</title><p id=csp>strict</p>", "text/html", extra=[("Content-Security-Policy", "default-src 'self'; script-src 'self'")])
        if p == "/gz": return self.send(200, gzip.compress(b"zipped hello"), extra=[("Content-Encoding", "gzip")])
        if p == "/chunked":
            self.send_response(200); self.send_header("Content-Type", "text/plain"); self.send_header("Transfer-Encoding", "chunked"); self.end_headers()
            for part in (b"one ", b"two ", b"three"): self.wfile.write(b"%x\\r\\n%s\\r\\n" % (len(part), part))
            self.wfile.write(b"0\\r\\n\\r\\n"); return
        self.send(404, "not found")
    def websocket(self):
        import base64, hashlib, struct
        key = self.headers["Sec-WebSocket-Key"]
        acc = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.wfile.write(("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + acc + "\\r\\n\\r\\n").encode())
        self.wfile.flush()
        r = self.rfile
        while True:
            b1, b2 = r.read(2)
            op, n = b1 & 15, b2 & 127
            if n == 126: n = struct.unpack(">H", r.read(2))[0]
            elif n == 127: n = struct.unpack(">Q", r.read(8))[0]
            mask = r.read(4)
            data = bytes(c ^ mask[i % 4] for i, c in enumerate(r.read(n)))
            if op == 8:
                self.wfile.write(bytes([0x88, len(data)]) + data); self.wfile.flush(); self.close_connection = True; return
            hdr = bytes([0x80 | op]) + (bytes([n]) if n < 126 else bytes([126]) + struct.pack(">H", n) if n < 65536 else bytes([127]) + struct.pack(">Q", n))
            self.wfile.write(hdr + data); self.wfile.flush()
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        self.send(200, "method=POST body=" + self.rfile.read(n).decode())
import ssl, threading
tls = http.server.ThreadingHTTPServer(("", 443), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain("/web.pem", "/web.key")
tls.socket = ctx.wrap_socket(tls.socket, server_side=True)
threading.Thread(target=tls.serve_forever, daemon=True).start()
http.server.ThreadingHTTPServer(("", 80), H).serve_forever()
`;
const init = `cat > /srv.py <<'PYEOF'\n${serverPy}\nPYEOF\n` +
	`cat > /web.pem <<'PEM'\n${pem("web.pem")}PEM\ncat > /web.key <<'PEM'\n${pem("web.key")}PEM\nsetsid python3 /srv.py </dev/null >/var/log/srv.log 2>&1 &`;

const spec = {
	v: 1,
	networks: [{ name: "dmz", subnet: "10.1.0.0/24" }, { name: "far", subnet: "10.3.0.0/24" }],
	boxes: [
		{ name: "client", distro: "alpine", color: "#d9480f", nics: [{ net: "dmz", ip: "10.1.0.10" }], ...(x86 ? { arch: "amd64", memoryMiB: 512 } : {}) },
		{ name: "r", distro: "alpine", color: "#1971c2", nics: [{ net: "dmz", ip: "10.1.0.1" }, { net: "far", ip: "10.3.0.1" }] },
		{ name: "web", distro: "alpine", color: "#2f9e44", nics: [{ net: "far", ip: "10.3.0.10" }], packages: ["python3"], init },
	],
};

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "chromium", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

let ok = true;
const check = (label, cond, extra = "") => {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? `: ${extra}` : ""}`);
	ok &&= !!cond;
};

const t0 = Date.now();
await page.goto(`http://localhost:${port}/#${await encodeRange(spec)}`);
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 300_000 });
check(`range up in ${((Date.now() - t0) / 1000).toFixed(1)} s`, true);
const httpd = await page.evaluate(async () => (await window.webrange.boxes.get("web").vm.exec("sh", ["-c", "for i in $(seq 100); do netstat -ltn | grep -q ':80 ' && break; sleep 0.2; done; netstat -ltn"], { user: "root" })).stdout);
check("web serves :80", /:80 /.test(httpd), httpd.split("\n").find((l) => /:80 /.test(l)) ?? httpd);
if (!/:80 /.test(httpd)) console.log(await page.evaluate(async () => (await window.webrange.boxes.get("web").vm.exec("sh", ["-c", "cat /var/log/webrange-init.log /var/log/srv.log"], { user: "root" })).stdout));

// The frame of the window's tab in front, and its target address (the address bar).
async function activeFrame() {
	const name = await page.getAttribute(".win.browser", "data-tab").catch(() => null);
	return page.frames().find((f) => f.name() === name) ?? null;
}
const frame = () => ({
	evaluate: async (...a) => (await activeFrame()).evaluate(...a),
	click: async (...a) => (await activeFrame()).click(...a),
	textContent: async (...a) => (await activeFrame())?.textContent(...a),
});
const addr = () => page.inputValue(".win.browser .addr");
async function settle(pred, what, timeout = 30_000) {
	const end = Date.now() + timeout;
	let last;
	while (Date.now() < end) {
		try {
			last = await pred();
			if (last) return last;
		} catch (e) {
			last = e.message;
		}
		await page.waitForTimeout(150);
	}
	console.log(`  (timed out waiting for ${what}; last: ${JSON.stringify(last)?.slice(0, 200)})`);
	return null;
}
const text = async (sel) => (await frame().textContent(sel, { timeout: 3000 }).catch(() => null))?.trim();

// The sidebar's button opens a window on its start page, which lists the range's addresses.
await page.click(".boxtab:has-text('client')");
await page.click("#sidebar .actions button:has-text('Web browser')");
await page.waitForSelector(".win.browser .start .hosts button");
check("start page lists web's address", (await page.textContent(".win.browser .start")).includes("http://10.3.0.10/"));
await page.fill(".win.browser .addr", "web");
await page.press(".win.browser .addr", "Enter");

const t1 = Date.now();
check("page loads by name, through the router", await settle(async () => (await text("#hello")) === "hello from web", "index"), `${Date.now() - t1} ms`);
check("its stylesheet applies", await settle(async () => (await frame().evaluate(() => getComputedStyle(document.querySelector("h1")).color)) === "rgb(1, 2, 3)", "css"));
check("address bar", (await addr()) === "http://web/", await addr());
check("window title is the page's", await settle(async () => (await page.textContent(".win.browser .titlebar .title")) === "Web box", "title"));
await page.screenshot({ path: `${process.env.SHOT ?? "/tmp/"}browser-window.png` });

await frame().click("#abs");
check("absolute-path link stays in the box's view", await settle(async () => (await text("#p2")) === "this is page two", "page2"), await addr());
check("address follows the link", (await settle(async () => (await addr()) === "http://web/page2.html", "addr")) != null, await addr());
await frame().click("#up");
check("http://<name>/ link stays in the view", await settle(async () => (await text("#hello")) === "hello from web", "index again"));
await page.click(".win.browser .nav[aria-label=Back]");
check("Back", await settle(async () => (await text("#p2")) === "this is page two", "back"), await addr());
await page.click(".win.browser .nav[aria-label=Forward]");
check("Forward", await settle(async () => (await text("#hello")) === "hello from web", "forward"), await addr());

const go = async (url) => {
	await page.fill(".win.browser .addr", url);
	await page.press(".win.browser .addr", "Enter");
};
const body = () => text("body");
await go("http://10.3.0.10/whoami");
const who = await settle(async () => /remote=/.test(await body()) && (await body()), "whoami");
check("the server sees the client box's address", who === `remote=10.1.0.10`, who);

await go("http://web/cookie");
check("first visit has no cookie", (await settle(async () => /cookie=/.test(await body()) && (await body()), "cookie 1")) === "cookie=");
await page.click(".win.browser .nav[aria-label=Reload]");
check("the box's cookie goes back", await settle(async () => (await body()) === "cookie=visit=yes", "cookie 2"), await body());

await go("web/redir");
check("redirect lands in the view", await settle(async () => (await text("#p2")) === "this is page two", "redirect"));
check("address shows where it landed", (await settle(async () => (await addr()) === "http://web/page2.html", "addr")) != null, await addr());

await go("web/");
await settle(async () => (await text("#hello")) === "hello from web", "index");
await frame().click("#f button");
check("form POST", await settle(async () => (await body()) === "method=POST body=q=a+b%26c", "post"), await body());

await go("web/gz");
check("gzip body decoded", await settle(async () => (await body()) === "zipped hello", "gzip"), await body());

await go("web/chunked");
check("chunked body", await settle(async () => (await body()) === "one two three", "chunked"), await body());

// document.cookie: the box's cookies, not HttpOnly ones; a script's cookie goes out with requests.
await go("web/setcookies");
await settle(async () => (await body()) === "set", "setcookies");
await go("web/cookiejs.html");
check("document.cookie shows the box's cookies, not HttpOnly", await settle(async () => (await text("#seen")) === "seen=visit=yes", "seen"), await text("#seen"));
const sent = await settle(async () => { const t = await text("#sent"); return /cookie=/.test(t) && t; }, "sent");
check("a cookie set by script goes out with requests (and HttpOnly ones too)", /js=1/.test(sent) && /secret=s/.test(sent) && /visit=yes/.test(sent), sent);

// WebSockets from the box: text, binary, a 70 KB message, a clean close.
await go("web/ws.html");
const ws = await settle(async () => { const t = await text("#ws"); return /closed/.test(t) && t; }, "websocket");
check("WebSocket echo through the box", ws === "hello bin1,2,3 long70000 closed 1000 true", ws);

// Absolute http:// URLs in pages, style sheets and scripts go through the view (no mixed content on an HTTPS WebRange).
await go("web/abs.html");
await settle(async () => (await text("#f")) === "remote=10.1.0.10", "abs page");
const abs = await frame().evaluate(() => {
	const v = (sel, a) => document.querySelector(sel).getAttribute(a);
	return { src: v("#i", "src"), srcset: v("#i", "srcset"), style: v("#bg", "style"), text: document.getElementById("t").textContent,
		color: getComputedStyle(document.getElementById("t")).color, loaded: document.getElementById("i").naturalWidth,
		setByScript: document.getElementById("j").getAttribute("src"), origin: location.origin,
		bg: getComputedStyle(document.getElementById("bg")).backgroundImage };
});
const inView = (u) => typeof u === "string" && u.startsWith(abs.origin + "/src/browse/view/");
check("img src and srcset rewritten into the view", inView(abs.src) && abs.srcset.split(",").every((p) => inView(p.trim().split(" ")[0])) && abs.loaded === 1, `${abs.src} | ${abs.srcset}`);
check("style attribute and style sheet url() rewritten", /src\/browse\/view\//.test(abs.style) && abs.bg.includes("/src/browse/view/"), `${abs.style} | ${abs.bg}`);
check("absolute style sheet loads", abs.color === "rgb(4, 5, 6)", abs.color);
check("page text keeps its URLs", abs.text === "see http://web/ here", abs.text);
check("script-set img.src and fetch('http://web/...') go through the view", inView(abs.setByScript), abs.setByScript);

// Kept-alive connections: two requests in a row use one connection from the box.
await go("web/page2.html");
await settle(async () => (await text("#p2")) === "this is page two", "page2");
const ports = await frame().evaluate(async () => [await (await fetch("/port")).text(), await (await fetch("/port")).text()]);
check("requests reuse a kept-alive connection", ports[0] === ports[1], ports.join(" "));

// HTTP Basic auth: the window asks, a wrong password asks again, user:pass@ in the address works.
await go("web/secret");
await page.waitForSelector(".win.browser form.auth", { timeout: 20_000 });
await page.fill(".win.browser form.auth input[type=text]", "admin");
await page.fill(".win.browser form.auth input[type=password]", "nope");
await page.click(".win.browser form.auth button.primary");
await page.waitForSelector(".win.browser form.auth .err", { timeout: 20_000 });
check("a wrong password asks again", true);
await page.fill(".win.browser form.auth input[type=text]", "admin");
await page.fill(".win.browser form.auth input[type=password]", "pw");
await page.click(".win.browser form.auth button.primary");
check("Basic auth sign-in", await settle(async () => (await body()) === "welcome admin", "auth"), await body());
await go("web/secret?again");
check("credentials sent again without asking", await settle(async () => (await addr()) === "http://web/secret?again" && (await body()) === "welcome admin", "auth again") && !(await page.$(".win.browser form.auth")), await body());
await go("bob:x@web/other/secret");
check("user:password@host in the address", await settle(async () => (await body()) === "welcome bob", "userinfo"), await body());
check("the address hides the password", !(await addr()).includes("x@"), await addr());

// Script navigations stay in the view (the runtime), and the page can't reach the WebRange tab.
const nav = async (btn, want, label) => {
	await go("web/nav.html");
	await settle(async () => (await text("#nav")) === "nav page", "nav page");
	await frame().click(btn);
	const ok = await settle(async () => (await want()), label);
	check(label, ok, await addr());
	if (!ok) console.log("  frames:", JSON.stringify(page.frames().map((f) => [f.name(), f.url().slice(-60)])), "front:", await page.getAttribute(".win.browser", "data-tab"), "status:", await page.textContent(".win.browser .bstatus"));
};
const onPage2 = async () => (await text("#p2")) === "this is page two" && (await addr()) === "http://web/page2.html";
await nav("#loc", onPage2, "script location = '/path' stays in the view");
await nav("#assign", onPage2, "location.assign('http://web/...') stays in the view");
const tabCount = () => page.locator(".win.browser .tab").count();
await nav("#wopen", onPage2, "window.open() opens a new tab, in front");
check("window.open() made a second tab", (await tabCount()) === 2, await tabCount());
await nav("#blank", onPage2, "target=_blank link opens a new tab");
check("the _blank link made a third tab", (await tabCount()) === 3, await tabCount());
// Back to one tab: close the others with their × buttons.
while ((await tabCount()) > 1) await page.click(".win.browser .tab:not(.on) .x", { force: true });
check("closing tabs leaves one", (await tabCount()) === 1);
await nav("#fsub", async () => (await body()) === "method=POST body=via=submit%28%29", "form.submit() posts through the view");
await nav("#push", async () => (await addr()) === "http://web/pushed?x=1" && (await page.textContent(".win.browser .titlebar .title")) === "Pushed", "pushState: address and title follow");
await go("web/nav.html");
// (The pushed page is nav.html's document too: wait for the new load.)
await settle(async () => (await page.textContent(".win.browser .titlebar .title")) === "Nav" && (await text("#nav")) === "nav page", "nav page");
const viewAt = (await activeFrame()).url();
check("the page runs on its own origin", new URL(viewAt).origin !== new URL(page.url()).origin, new URL(viewAt).origin);
await frame().click("#top");
check("the page can't script the WebRange tab", await settle(async () => /^blocked/.test(await page.textContent(".win.browser .titlebar .title")), "blocked"), await page.textContent(".win.browser .titlebar .title"));
// (innerHTML skips the runtime's wrappers, as a page's own tricks might.)
const other = await frame().evaluate(() => new Promise((resolve) => {
	const d = document.createElement("div");
	d.innerHTML = `<iframe src="${location.href.replace("/client/http/", "/web/http/").replace("nav.html", "whoami")}"></iframe>`;
	const f = d.firstChild;
	f.onload = () => resolve(f.contentDocument?.body?.textContent ?? "");
	document.body.append(d);
}));
check("a page can't load as another box sees it", /can't load addresses as web sees them/.test(other), other.slice(0, 100));
await go("web/csp");
check("a page with a strict CSP still runs the runtime", await settle(async () => (await page.textContent(".win.browser .titlebar .title")) === "CSP page", "csp title"));

// HTTPS from the box: TLS inside the box, the page sees plaintext; wss: too.
const lock = () => page.evaluate(() => { const l = document.querySelector(".win.browser .lock"); return l && !l.hidden ? { cls: l.className, title: l.title } : null; });
await go("https://web/");
check("https page loads through the box", await settle(async () => (await text("#hello")) === "hello from web", "https index"), await body());
check("https page's stylesheet loads", await settle(async () => (await frame().evaluate(() => getComputedStyle(document.querySelector("h1")).color)) === "rgb(1, 2, 3)", "https css"));
const l1 = await settle(lock, "lock");
check("padlock warns of an unverified certificate", /warn/.test(l1?.cls) && /CN=web/.test(l1?.title) && /TLS/.test(l1?.title), JSON.stringify(l1));
await go("https://web/whoami");
check("https request leaves from the client box", await settle(async () => (await body()) === "remote=10.1.0.10", "https whoami"), await body());
await go("https://web/ws.html?s");
const wss = await settle(async () => { const t = await text("#ws"); return /closed/.test(t) && t; }, "wss");
check("wss: WebSocket echo through the box", wss === "hello bin1,2,3 long70000 closed 1000 true", wss);
await page.evaluate(async (ca) => window.webrange.boxes.get("client").vm.exec("sh", ["-c", `mkdir -p /etc/ssl/certs && cat >> /etc/ssl/certs/ca-certificates.crt <<'PEM'\n${ca}PEM`], { user: "root" }), pem("ca.pem"));
await go("https://10.3.0.10/page2.html");
await settle(async () => (await text("#p2")) === "this is page two", "https page2");
const l2 = await settle(async () => { const l = await lock(); return /ok/.test(l?.cls) && l; }, "verified lock");
check("padlock shows a certificate the box's CAs verify", !!l2, JSON.stringify(await lock()));
await go("https://web:80/");
check("TLS to a plain-HTTP port gives an error page", await settle(async () => /couldn't connect/.test(await body()), "tls error page"), (await body())?.slice(0, 160));
await go("http://web/page2.html");
check("no padlock on http", await settle(async () => (await text("#p2")) === "this is page two" && !(await lock()), "no lock"));

// --- browser features: tabs, zoom, find, view source, history, downloads ---
const ui = (sel) => page.locator(`.win.browser ${sel}`);
const uiText = async (sel) => (await ui(sel).textContent().catch(() => null))?.trim();
await page.click(".win.browser .newtab");
check("+ opens a new tab on its start page", (await tabCount()) === 2 && (await ui(".bpane:not([hidden]) .start h2").textContent()).startsWith("Browse from client") && (await addr()) === "");
await go("web/find.html");
await settle(async () => (await text("#f3")) === "needle three", "find page");
await page.click(".win.browser .tab:not(.on)");
check("switching tabs shows the other tab's address", await settle(async () => (await addr()) !== "http://web/find.html" && (await addr()).startsWith("http"), "tab switch"), await addr());
await page.click(".win.browser .tab:not(.on)");
await settle(async () => (await addr()) === "http://web/find.html", "back to find tab");

// Zoom from inside the page (the runtime passes the keys on), kept per site.
const innerW = () => frame().evaluate(() => innerWidth).catch(() => null);
const w100 = await innerW();
await (await activeFrame()).click("#f3");
await page.keyboard.press("Control+Equal");
await page.keyboard.press("Control+Equal");
const zoomed = await settle(async () => (await uiText(".zoom")) === "125%" && (await innerW()), "zoom 125%");
check("Ctrl+= in the page zooms it (laid out smaller, drawn larger)", zoomed && Math.abs(zoomed - w100 / 1.25) <= 2, `${w100} -> ${zoomed}, badge ${await uiText(".zoom")}`);
await go("http://10.3.0.10/find.html");
check("zoom is per site", await settle(async () => (await addr()) === "http://10.3.0.10/find.html" && (await text("#f3")) === "needle three" &&
	(await ui(".zoom").isHidden()) && Math.abs((await innerW()) - w100) <= 2, "other site at 100%"), await innerW());
await go("web/find.html");
await settle(async () => (await addr()) === "http://web/find.html" && (await page.textContent(".win.browser .titlebar .title")) === "Find" && (await text("#f3")) === "needle three", "find page again");
check("the site's zoom comes back", await settle(async () => (await uiText(".zoom")) === "125%", "zoom back"));
await page.click(".win.browser .zoom");
check("the zoom badge resets to 100%", await settle(async () => (await ui(".zoom").isHidden()) && Math.abs((await innerW()) - w100) <= 2, "zoom reset"));

// Find in page: Ctrl+F from inside the page, matches counted outside scripts, Enter / Shift+Enter.
await (await activeFrame()).click("#f3");
await page.keyboard.press("Control+f");
check("Ctrl+F in the page opens the find bar", await settle(async () => (await ui(".findbar").isVisible()) && (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Find in page", "find bar"));
await page.keyboard.type("needle");
check("find counts the page's matches (not in scripts)", await settle(async () => (await uiText(".findbar .count")) === "1 of 3", "1 of 3"), await uiText(".findbar .count"));
const selected = () => frame().evaluate(() => getSelection().toString());
check("the match is selected in the page", /^needle$/i.test(await selected()), await selected());
await page.screenshot({ path: `${process.env.SHOT ?? "/tmp/"}browser-find.png` });
await page.keyboard.press("Enter");
check("Enter: next match", await settle(async () => (await uiText(".findbar .count")) === "2 of 3", "2 of 3"), await uiText(".findbar .count"));
await page.keyboard.press("Shift+Enter");
check("Shift+Enter: previous match", await settle(async () => (await uiText(".findbar .count")) === "1 of 3", "1 of 3 again"), await uiText(".findbar .count"));
await page.fill(".win.browser .findbar input", "zzz");
check("no matches says so", await settle(async () => (await uiText(".findbar .count")) === "No matches", "no matches"));
await page.press(".win.browser .findbar input", "Escape");
check("Escape closes the find bar", await ui(".findbar").isHidden());

// View source (Ctrl+U in the page): a new tab, fetched from the box again; find works there too.
await (await activeFrame()).click("#f3");
await page.keyboard.press("Control+u");
check("Ctrl+U opens view-source in a new tab", await settle(async () => (await addr()) === "view-source:http://web/find.html" && (await tabCount()) === 3, "view-source tab"), await addr());
const src = await settle(async () => (await ui(".bpane:not([hidden]) pre.src").textContent().catch(() => "")) || null, "source text");
check("the source is the page's HTML, scripts and all", /^<!doctype html><title>Find<\/title>/.test(src ?? "") && src.includes('var x = "needle"'), src?.slice(0, 80));
await page.keyboard.press("Control+f");
await page.fill(".win.browser .findbar input", "needle");
await page.waitForTimeout(300);
await page.screenshot({ path: `${process.env.SHOT ?? "/tmp/"}browser-source.png` });

check("find in the source counts the script's match too", await settle(async () => (await uiText(".findbar .count")) === "1 of 4", "source find"), await uiText(".findbar .count"));
await page.press(".win.browser .findbar input", "Escape");
await page.click(".win.browser .tab.on .x");

// Downloads: an attachment, and a link with a download attribute; the tab stays on its page.
await go("web/dl.html");
await settle(async () => (await text("#att")) === "attachment", "downloads page");
let dl = page.waitForEvent("download", { timeout: 30_000 }).catch(() => null);
await frame().click("#att");
dl = await dl;
check("an attachment downloads with its file name", dl?.suggestedFilename() === "report.bin", dl?.suggestedFilename());
const dlPath = dl && (await dl.path().catch(() => null));
check("the downloaded file is the box's bytes", dlPath && readFileSync(dlPath).length === 1024, dlPath);
check("the tab stays on its page", (await addr()) === "http://web/dl.html" && (await text("#att")) === "attachment", await addr());
dl = page.waitForEvent("download", { timeout: 30_000 }).catch(() => null);
await frame().click("#dla");
dl = await dl;
check("a download-attribute link downloads", dl?.suggestedFilename() === "saved.txt", dl?.suggestedFilename());
check("still on the page after it", (await addr()) === "http://web/dl.html", await addr());

// History and Downloads pages (Ctrl+H / Ctrl+J), kept after the window closes.
await page.click(".win.browser .addr");
await page.keyboard.press("Control+h");
check("Ctrl+H opens the box's history", await settle(async () => (await addr()) === "about:history" && (await ui(".bpane:not([hidden]) .visits").count()) > 0, "history page"), await addr());
const histText = await ui(".bpane:not([hidden]) .start").textContent();
check("history lists visited pages with their titles", histText.includes("http://web/find.html") && histText.includes("Find") && histText.includes("http://web/dl.html"), histText.slice(0, 200));
await page.screenshot({ path: `${process.env.SHOT ?? "/tmp/"}browser-history.png` });
await page.fill(".win.browser .bpane:not([hidden]) .phead input", "dl.html");
check("history search filters", await settle(async () => (await ui(".bpane:not([hidden]) .visits li").count()) === 1, "filter"));
await page.click(".win.browser .addr");
await page.keyboard.press("Control+j");
const dlText = await settle(async () => { const t = await ui(".bpane:not([hidden]) .downloads").textContent().catch(() => ""); return /report\.bin/.test(t) && t; }, "downloads page");
check("Ctrl+J lists the downloads", dlText && dlText.includes("saved.txt"), dlText?.slice(0, 160));
await page.click(".win.browser .titlebar .ctl.close");
await page.click("#sidebar .actions button:has-text('Web browser')");
await page.waitForSelector(".win.browser .addr");
check("a new window's start page lists recent visits", await settle(async () => (await ui(".start .visits").textContent().catch(() => "")).includes("http://web/"), "recent"));
await page.fill(".win.browser .addr", "about:history");
await page.press(".win.browser .addr", "Enter");
check("history outlives the window", await settle(async () => (await ui(".bpane:not([hidden]) .start").textContent()).includes("http://web/find.html"), "history after close"));
await go("web/page2.html");
await settle(async () => (await text("#p2")) === "this is page two", "page2 after history");

await go("web:81/");
check("closed port gives an error page", await settle(async () => /couldn't connect/.test(await body()), "error page"), (await body())?.slice(0, 120));

// Rendering: a page with no colour scheme is black on white; one that supports dark
// (nginx's default page) draws on its own dark canvas when dark is preferred, not light text on white.
async function pixel() {
	const box = await page.locator(".win.browser .bbody").boundingBox();
	const png = await page.screenshot({ clip: { x: box.x + 4, y: box.y + box.height - 8, width: 2, height: 2 } });
	return page.evaluate(async (b64) => {
		const bm = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
		const c = new OffscreenCanvas(bm.width, bm.height).getContext("2d");
		c.drawImage(bm, 0, 0);
		return [...c.getImageData(0, 0, 1, 1).data.slice(0, 3)];
	}, png.toString("base64"));
}
const bright = (p) => p.reduce((a, b) => a + b, 0) / 3;
await go("web/page2.html");
await settle(async () => (await text("#p2")) === "this is page two", "page2");
check("plain page: white canvas", bright(await pixel()) > 240, JSON.stringify(await pixel()));
await page.emulateMedia({ colorScheme: "dark" });
await go("web/dark.html");
await settle(async () => (await text("#d")) === "both schemes", "dark page");
const textColor = await frame().evaluate(() => getComputedStyle(document.querySelector("h1")).color);
check("light-dark page, dark preferred: dark canvas under its light text", bright(await pixel()) < 60 && /rgb\((2[0-9]{2}|1[5-9][0-9])/.test(textColor), `${JSON.stringify(await pixel())} text ${textColor}`);
await page.emulateMedia({ colorScheme: "light" });
await page.click(".win.browser .nav[aria-label=Reload]");
await settle(async () => (await text("#d")) === "both schemes", "dark page reload");
await page.waitForTimeout(300);
check("light-dark page, light preferred: white canvas", bright(await pixel()) > 240, JSON.stringify(await pixel()));
await page.screenshot({ path: `${process.env.SHOT ?? "/tmp/"}browser-light-dark.png` });

// fetch() from the framed page's own script goes out from the box too.
await go("web/");
await settle(async () => (await text("#hello")) === "hello from web", "index");
const viaFetch = await frame().evaluate(async () => (await (await fetch("/whoami")).text()).trim());
check("page script fetch() goes through the box", viaFetch === "remote=10.1.0.10", viaFetch);

// Cookies outlive a reload of the WebRange tab, like a browser profile's.
await page.reload();
await page.waitForFunction(() => window.webrange?.ready, null, { timeout: 300_000 });
await page.evaluate(async () => window.webrange.boxes.get("web").vm.exec("sh", ["-c", "for i in $(seq 100); do netstat -ltn | grep -q ':80 ' && break; sleep 0.2; done"], { user: "root" }));
await page.click(".boxtab:has-text('client')");
await page.click("#sidebar .actions button:has-text('Web browser')");
await page.waitForSelector(".win.browser .addr");
await go("web/cookie");
check("cookies kept across a reload of WebRange", await settle(async () => /visit=yes/.test(await body()), "cookie after reload"), await body());

await browser.close();
console.log(ok ? "\nPASS" : "\nFAIL");
process.exit(ok ? 0 : 1);
