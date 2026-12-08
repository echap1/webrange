# WebRange

A serverless cyber range that runs entirely in the browser. Every box is a
real Linux kernel ([unkernel](https://github.com/pithings/unkernel), Linux
compiled to WebAssembly) booted in the page, and the boxes are joined by a
virtual Ethernet switch written in JavaScript. There is no backend: the
page is static files, and the range itself is encoded in the URL fragment.

Milestone 1 (this commit): two Alpine boxes, `attacker` (10.10.0.10) and
`target` (10.10.0.20), each with its own colour-labelled terminal window,
on one switched LAN. They ping each other, resolve each other by name, and
`target` serves a toy HTTP page on port 80.

## Run it

```sh
npm install
npm run vendor   # copies unkernel, xterm.js and the Alpine image into vendor/
npm run serve    # http://localhost:8080/
```

Any static host works (it must answer HTTP range requests, which every
common one does). Needs a browser with JSPI: Chrome/Edge 137+, Firefox
153+ or Safari 27+.

`npm test` runs a headless smoke test (needs `npm run serve` and a local
Chrome; set `CHROME=` to its path): boots the range, pings both ways,
fetches the web page, and types into the terminal windows.

## How it fits together

```
 index.html ── src/main.js ── Box ── createKernel({ distro, net: port })  (unkernel, inline)
                   │                         │ kwnet frames
                   │                 SwitchPort ◄──► VirtualSwitch  (src/switch.js)
                   │                                  ├─ MAC learning, flood/forward
                   │                                  ├─ DHCP: fixed lease per box MAC
                   │                                  └─ tap(fn): every frame (pcap later)
                   └── TermWindow ── vm.spawn() pty ◄──► xterm.js   (window framed in the box's colour)
```

- **Networking.** unkernel's guest NIC (kwnet) hands raw Ethernet frames
  to a host `NetDevice`. Instead of unkernel's NAT stack, each box gets a
  port on a JS learning switch, so guests talk to each other with their own
  Linux TCP/IP stacks (ARP, ICMP, TCP, UDP, anything). The switch answers
  DHCP so the guests' normal boot path configures `eth0`.
- **Range spec** (`src/range.js`): networks, boxes, IPs, colours and an
  init script per box. Stored in the fragment as
  `#r=base64url(deflate-raw(JSON))`; "Copy range link" shares it.
- **Windows.** Each terminal is a login shell on its own pty (`vm.spawn()`),
  in a window whose frame and title bar carry the box's colour and name,
  Qubes-style. `+` opens another terminal on the same box.
- **`window.webrange`** exposes the live switches and boxes for debugging.

## Known limits / next steps

- kwnet uses checksum offload and TSO, so frames on the switch carry
  partial checksums and up to 64 KiB TCP segments. Guests accept them; a
  packet capture will need the tap to segment and fix checksums.
- Kernels run inline on the page's main thread and take turns. Worker mode
  would run them in parallel but only accepts network *specs*, so the
  switch would need a frame relay over MessagePorts.
- One NIC per box (kwnet is a single `eth0`); multi-homed routers need
  VLANs or a second device.
- Not yet: Nix packages (Trynix-style), GUI windows (Wayland via unkernel's
  display), Wireshark.

## Licences

WebRange's own code is MIT. unkernel's SDK is MIT and its kernel
GPL-2.0; xterm.js is MIT. `vendor/` is not committed.
