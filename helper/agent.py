import os, sys, socket, struct, selectors, fcntl, ctypes, json, subprocess, errno
# webrange agent: runs in a helper container on the user's machine (see webrange-helper.mjs).
#  pump MAC...    carry Ethernet frames between stdio and the interfaces with these MACs
#  side CONF      in a box's network namespace: checksum/TSO offloads off, routes, TCP relay,
#                 and (conf gui: a unix socket path) the box's wland relay's link to the page
# stdio messages: u8 type, u32 id, u32 length, payload.
FRAME, OPEN, DATA, SHUT, CLOSE, OPENED, LOG, ACCEPT = 1, 2, 3, 4, 5, 6, 7, 8
# Connections the agent accepted (the GUI link) have ids with the top bit set; the page's are below it.
ACCEPTED = 0x80000000
import threading
out = os.fdopen(1, "wb", buffering=0)
out_lock = threading.Lock()
def send(t, i, p=b""):
    with out_lock: out.write(struct.pack(">BII", t, i, len(p)) + p)
def log(s):
    send(LOG, 0, s.encode())

def offloads_off(ifname):
    # ETHTOOL_STXCSUM, ETHTOOL_SSG, ETHTOOL_STSO, ETHTOOL_SGSO, ETHTOOL_SGRO: off
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    for cmd in (0x1f, 0x24, 0x2c, 0x19, 0x17):
        val = ctypes.create_string_buffer(struct.pack("II", cmd, 0))
        req = struct.pack("16sQ", ifname.encode(), ctypes.addressof(val))
        try: fcntl.ioctl(s, 0x8946, req)
        except OSError as e: pass
    s.close()

def ifaces():
    out = {}
    for n in os.listdir("/sys/class/net"):
        if n == "lo": continue
        try: out[open(f"/sys/class/net/{n}/address").read().strip().lower()] = n
        except OSError: pass
    return out

sel = selectors.DefaultSelector()
inbuf = bytearray()
stdin = os.fdopen(0, "rb", buffering=0)
os.set_blocking(0, False)
nics = {}   # index -> packet socket
conns = {}  # id -> {"s": socket, "open": bool, "wq": bytearray, "shut": bool}
accepted = 0

def on_gui(lsock):
    """The box's wland relay dialed its link (an app started): a stream to the page, ACCEPT first."""
    global accepted
    try: s, _ = lsock.accept()
    except OSError: return
    s.setblocking(False)
    accepted = (accepted + 1) & 0x7fffffff
    i = ACCEPTED | accepted
    conns[i] = {"s": s, "open": True, "wq": bytearray(), "shut": False, "eof": False, "reg": False}
    send(ACCEPT, i)
    update(i)

def on_packet(idx, s):
    try:
        while True:
            data, addr = s.recvfrom(65600)
            if addr[2] == socket.PACKET_OUTGOING: continue
            send(FRAME, idx, data)
    except BlockingIOError: pass
    except OSError: pass

def close_conn(i, tell=True):
    c = conns.pop(i, None)
    if not c: return
    if c.get("tls"):
        try: c["s"] and c["s"].close()
        except Exception: pass
        return
    if c["reg"]: sel.unregister(c["s"])
    c["s"].close()
    if tell: send(CLOSE, i)

def update(i):
    c = conns.get(i)
    if not c: return
    ev = 0
    if c["open"] and not c["eof"]: ev |= selectors.EVENT_READ
    if not c["open"] or c["wq"]: ev |= selectors.EVENT_WRITE
    if not ev:
        if c["reg"]: sel.unregister(c["s"]); c["reg"] = False
    elif c["reg"]: sel.modify(c["s"], ev, ("conn", i))
    else: sel.register(c["s"], ev, ("conn", i)); c["reg"] = True

def finish(i):
    """Both sides done: the box's peer sent EOF and everything the page sent is out."""
    c = conns.get(i)
    if c and c["eof"] and c["shut"] and not c["wq"]: close_conn(i)

def on_conn(i, mask):
    c = conns.get(i)
    if not c: return
    s = c["s"]
    if not c["open"]:
        err = s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
        if err:
            conns.pop(i); sel.unregister(s); s.close()
            send(OPENED, i, f"{errno.errorcode.get(err, 'EIO')} {os.strerror(err)}".encode())
            return
        c["open"] = True
        send(OPENED, i)
        update(i)
        return
    if mask & selectors.EVENT_WRITE and c["wq"]:
        try:
            n = s.send(c["wq"])
            del c["wq"][:n]
        except BlockingIOError: pass
        except OSError: return close_conn(i)
        if not c["wq"] and c["shut"]:
            try: s.shutdown(socket.SHUT_WR)
            except OSError: pass
    if mask & selectors.EVENT_READ:
        try: d = s.recv(65536)
        except BlockingIOError: d = None
        except OSError: return close_conn(i)
        if d: send(DATA, i, d)
        elif d is not None:
            send(SHUT, i)
            c["eof"] = True
    update(i)
    finish(i)

def tls_conn(i, host, port, sni):
    """TLS from the box (web browser windows' https): a thread of its own, blocking. OPENED carries "version|cipher|verified|subject"."""
    import ssl
    c = {"tls": True, "s": None, "closed": False}
    conns[i] = c
    try:
        raw = socket.create_connection((host, port), timeout=15)
        raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        verified = "1"
        ctx = ssl.create_default_context()
        try:
            s = ctx.wrap_socket(raw, server_hostname=sni or None) if sni else None
            if s is None:
                ctx.check_hostname = False
                s = ctx.wrap_socket(raw)
        except ssl.SSLCertVerificationError:
            raw = socket.create_connection((host, port), timeout=15)
            ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
            s = ctx.wrap_socket(raw, server_hostname=sni or None)
            verified = "0"
        if not sni and verified == "1": verified = "0"
        s.settimeout(None)
        c["s"] = s
        try:
            subj = ""
            cert = s.getpeercert()
            if cert: subj = ", ".join("=".join(x) for rdn in cert.get("subject", ()) for x in rdn)
        except Exception: subj = ""
        send(OPENED, i, f"|{s.version()}|{(s.cipher() or ('',))[0]}|{verified}|{subj}".encode())
        while True:
            d = s.recv(65536)
            if not d: break
            send(DATA, i, d)
        send(SHUT, i)
    except OSError as e:
        if c["s"] is None:
            conns.pop(i, None)
            code = errno.errorcode.get(e.errno, "EIO") if isinstance(e.errno, int) and e.errno and e.errno > 0 else ("ETIMEDOUT" if isinstance(e, socket.timeout) else "EIO")
            send(OPENED, i, f"{code} {e.strerror or e}".encode())
            return
    if conns.pop(i, None) is not None: send(CLOSE, i)
    try: c["s"].close()
    except Exception: pass

def open_conn(i, payload):
    parts = payload.decode().split(" ")
    host, port = parts[0], parts[1]
    if len(parts) > 2 and parts[2] == "tls":
        sni = parts[3] if len(parts) > 3 and parts[3] != "-" else ""
        threading.Thread(target=tls_conn, args=(i, host, int(port), sni), daemon=True).start()
        return
    try:
        ai = socket.getaddrinfo(host, int(port), socket.AF_UNSPEC, socket.SOCK_STREAM)[0]
        s = socket.socket(ai[0], socket.SOCK_STREAM)
        s.setblocking(False)
        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        try: s.connect(ai[4])
        except BlockingIOError: pass
    except OSError as e:
        code = errno.errorcode.get(e.errno, "EIO") if isinstance(e.errno, int) and e.errno > 0 else "ENOTFOUND"
        send(OPENED, i, f"{code} {e.strerror or e}".encode())
        return
    conns[i] = {"s": s, "open": False, "wq": bytearray(), "shut": False, "eof": False, "reg": False}
    update(i)

def on_stdin():
    global inbuf
    try: d = stdin.read(1 << 20)
    except BlockingIOError: return
    if d is None: return
    if not d: sys.exit(0)
    inbuf += d
    while len(inbuf) >= 9:
        t, i, n = struct.unpack_from(">BII", inbuf)
        if len(inbuf) < 9 + n: break
        p = bytes(inbuf[9:9 + n]); del inbuf[:9 + n]
        if t == FRAME:
            s = nics.get(i)
            if s:
                try: s.send(p)
                except OSError: pass
        elif t == OPEN: open_conn(i, p)
        elif t == DATA:
            c = conns.get(i)
            if c and c.get("tls"):
                try: c["s"] and c["s"].sendall(p)
                except OSError: pass
            elif c: c["wq"] += p; update(i)
        elif t == SHUT:
            c = conns.get(i)
            if c and c.get("tls"): pass
            elif c:
                c["shut"] = True
                if not c["wq"] and c["open"]:
                    try: c["s"].shutdown(socket.SHUT_WR)
                    except OSError: pass
                finish(i)
        elif t == CLOSE: close_conn(i, False)

mode = sys.argv[1]
if mode == "pump":
    have = ifaces()
    for idx, mac in enumerate(sys.argv[2:]):
        name = have.get(mac.lower())
        if not name: log(f"no interface with MAC {mac}"); continue
        offloads_off(name)
        s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
        s.bind((name, 0))
        mreq = struct.pack("IHH8s", socket.if_nametoindex(name), 1, 0, b"")  # PACKET_MR_PROMISC
        s.setsockopt(263, 1, mreq)  # SOL_PACKET, PACKET_ADD_MEMBERSHIP
        s.setblocking(False)
        nics[idx] = s
        sel.register(s, selectors.EVENT_READ, ("nic", idx))
else:
    conf = json.loads(sys.argv[2] if len(sys.argv) > 2 else "{}")
    def ip(*args):
        r = subprocess.run(["ip", *args], capture_output=True, text=True)
        if r.returncode: log(f"ip {' '.join(args)}: {r.stderr.strip()}")
    # Interfaces named as the range numbers them (Docker orders a container's networks its own way).
    want = {mac.lower(): n for mac, n in conf.get("names", {}).items()}
    have = ifaces()
    moves = [(have[m], n) for m, n in want.items() if m in have and have[m] != n]
    for i, (cur, n) in enumerate(moves):
        ip("link", "set", "dev", cur, "down"); ip("link", "set", "dev", cur, "name", f"wrtmp{i}")
    for i, (cur, n) in enumerate(moves):
        ip("link", "set", "dev", f"wrtmp{i}", "name", n); ip("link", "set", "dev", n, "up")
    for name in ifaces().values(): offloads_off(name)
    # Renaming took the links down, and with them their subnet routes' state: make sure they are back.
    for cmd in conf.get("routes", []): ip(*cmd)
    # GUI apps: the box's wland relay dials this socket (in a volume both containers mount) when an app starts.
    gui = conf.get("gui")
    if gui:
        try:
            os.unlink(gui)
        except OSError: pass
        ls = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ls.bind(gui)
        os.chmod(gui, 0o666)  # the relay runs as the image's user
        ls.listen(8)
        ls.setblocking(False)
        sel.register(ls, selectors.EVENT_READ, ("gui", 0))
send(LOG, 0, b"ready")
sel.register(0, selectors.EVENT_READ, ("stdin", 0))
while True:
    for key, mask in sel.select():
        kind, i = key.data
        if kind == "stdin": on_stdin()
        elif kind == "nic": on_packet(i, key.fileobj)
        elif kind == "gui": on_gui(key.fileobj)
        else: on_conn(i, mask)
