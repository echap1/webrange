// tapvsock: one extra network card for an unkernel box. It makes TAP device
// IFNAME, connects to the page over vsock (CID 2, PORT) and moves Ethernet
// frames both ways, each framed on the stream by a 4-byte big-endian
// length. The page joins the other end to that network's bridge, so the
// box gets eth1, eth2, ... on more subnets than its built-in eth0.
//
//   tapvsock IFNAME PORT        (runs until the page or the TAP goes away)
//
// Offloads, so the card behaves like kwnet's eth0 on the same bridge: the
// TAP takes and gives a virtio-net header, with checksum offload and TSO
// on. TSO frames out of the box (up to 64 KiB, partial checksum) go out as
// kwnet sends them; smaller frames get their checksum finished. Frames into
// the box: big TCP frames (another box's TSO) are handed in as GSO with a
// partial checksum; partial checksums on the rest, which kwnet senders
// leave, are finished here, since tun has no "checksum already checked".
#include <errno.h>
#include <fcntl.h>
#include <linux/if.h>
#include <linux/if_tun.h>
#include <linux/virtio_net.h>
#include <linux/vm_sockets.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAXFRAME 65550 /* 64 KiB IP packet + Ethernet header */
#define HDR ((int)sizeof(struct virtio_net_hdr))
#define WIRE_MTU 1500

/* Ones'-complement sum of n bytes, added to s (not folded). */
static uint32_t sum16(const uint8_t *p, size_t n, uint32_t s) {
	for (; n > 1; p += 2, n -= 2) s += (uint32_t)p[0] << 8 | p[1];
	if (n) s += (uint32_t)p[0] << 8;
	return s;
}

static uint16_t fold(uint32_t s) {
	while (s >> 16) s = (s & 0xffff) + (s >> 16);
	return (uint16_t)s;
}

/*
 * A TCP or UDP checksum left partial by the sender (Linux's checksum
 * offload: the field holds only the pseudo-header sum, the NIC is meant to
 * finish it) is finished here, so the box's stack sees a valid packet. tun
 * ignores VIRTIO_NET_HDR_F_DATA_VALID, so this is the only way in for
 * kwnet senders' small frames. Checksums that are neither valid nor partial
 * are left alone: a deliberately broken packet stays broken.
 */
static void finish_partial(uint8_t *f, size_t n, size_t l3, int v4) {
	size_t l4, l4len;
	unsigned proto;
	uint32_t ps = 0;
	if (v4) {
		size_t ihl = (size_t)(f[l3] & 15) * 4;
		size_t tot = (size_t)f[l3 + 2] << 8 | f[l3 + 3];
		if (ihl < 20 || tot < ihl || l3 + tot > n) return;
		if ((f[l3 + 6] & 0x3f) || f[l3 + 7]) return; /* a fragment */
		proto = f[l3 + 9];
		l4 = l3 + ihl;
		l4len = tot - ihl;
		ps = sum16(f + l3 + 12, 8, 0);
	} else {
		size_t plen = (size_t)f[l3 + 4] << 8 | f[l3 + 5];
		if (l3 + 40 + plen > n) return;
		proto = f[l3 + 6]; /* no extension headers handled */
		l4 = l3 + 40;
		l4len = plen;
		ps = sum16(f + l3 + 8, 32, 0);
	}
	size_t off;
	if (proto == 6 && l4len >= 20) off = 16;
	else if (proto == 17 && l4len >= 8) off = 6;
	else return;
	uint8_t *c = f + l4 + off;
	if (proto == 17 && !c[0] && !c[1]) return; /* UDP without a checksum */
	ps += proto + (uint32_t)(l4len >> 16) + (uint32_t)(l4len & 0xffff);
	if (fold(sum16(f + l4, l4len, ps)) == 0xffff) return; /* already valid */
	uint16_t field = (uint16_t)(c[0] << 8 | c[1]), partial = fold(ps);
	if (field != partial && !(field == 0 && partial == 0xffff) && !(field == 0xffff && partial == 0)) return;
	c[0] = c[1] = 0;
	uint16_t full = (uint16_t)~fold(sum16(f + l4, l4len, ps));
	if (proto == 17 && !full) full = 0xffff;
	c[0] = (uint8_t)(full >> 8);
	c[1] = (uint8_t)full;
}

/* The virtio-net header for a frame going into the box (see the top). */
static void inbound_header(uint8_t *f, size_t n, struct virtio_net_hdr *h) {
	memset(h, 0, sizeof *h);
	if (n < 14) return;
	unsigned type = (unsigned)f[12] << 8 | f[13];
	size_t l3 = 14, ihl, l4proto;
	unsigned gso;
	int v4;
	if (type == 0x0800 && n >= l3 + 20) {
		ihl = (size_t)(f[l3] & 15) * 4;
		l4proto = f[l3 + 9];
		gso = VIRTIO_NET_HDR_GSO_TCPV4;
		v4 = 1;
	} else if (type == 0x86dd && n >= l3 + 40) {
		ihl = 40;
		l4proto = f[l3 + 6];
		gso = VIRTIO_NET_HDR_GSO_TCPV6;
		v4 = 0;
	} else {
		return; /* ARP and the like: nothing to check */
	}
	size_t l4 = l3 + ihl;
	if (l4proto == 6 && n > 14 + WIRE_MTU && n >= l4 + 20) {
		/* Another box's TSO frame: the kernel segments it (or takes it whole) and finishes the checksum. */
		size_t thl = (size_t)(f[l4 + 12] >> 4) * 4;
		h->flags = VIRTIO_NET_HDR_F_NEEDS_CSUM;
		h->csum_start = (uint16_t)l4;
		h->csum_offset = 16;
		h->gso_type = (uint8_t)gso;
		h->hdr_len = (uint16_t)(l4 + thl);
		h->gso_size = (uint16_t)(WIRE_MTU - ihl - thl);
	} else {
		finish_partial(f, n, l3, v4);
	}
}

/*
 * A frame out of the box with a partial checksum and no segmentation is
 * finished here (as a NIC would), so captures and plain stacks see valid
 * packets. TSO frames keep theirs: kwnet receivers take them as they are.
 */
static void outbound_finish(uint8_t *f, size_t n, const struct virtio_net_hdr *h) {
	if (!(h->flags & VIRTIO_NET_HDR_F_NEEDS_CSUM) || h->gso_type != VIRTIO_NET_HDR_GSO_NONE) return;
	size_t start = h->csum_start, at = start + h->csum_offset;
	if (start >= n || at + 2 > n) return;
	uint16_t full = (uint16_t)~fold(sum16(f + start, n - start, 0));
	f[at] = (uint8_t)(full >> 8);
	f[at + 1] = (uint8_t)full;
}

static int writeall(int fd, const uint8_t *p, size_t n) {
	while (n) {
		ssize_t w = write(fd, p, n);
		if (w < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		p += w;
		n -= (size_t)w;
	}
	return 0;
}

static int readall(int fd, uint8_t *p, size_t n) {
	while (n) {
		ssize_t r = read(fd, p, n);
		if (r == 0) return -1;
		if (r < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		p += r;
		n -= (size_t)r;
	}
	return 0;
}

int main(int argc, char **argv) {
	if (argc != 3) {
		fprintf(stderr, "usage: tapvsock IFNAME PORT\n");
		return 2;
	}
	int tap = open("/dev/net/tun", O_RDWR | O_CLOEXEC);
	if (tap < 0) { perror("tapvsock: /dev/net/tun"); return 1; }
	struct ifreq ifr;
	memset(&ifr, 0, sizeof ifr);
	ifr.ifr_flags = IFF_TAP | IFF_NO_PI | IFF_VNET_HDR;
	strncpy(ifr.ifr_name, argv[1], IFNAMSIZ - 1);
	if (ioctl(tap, TUNSETIFF, &ifr) < 0) { perror("tapvsock: TUNSETIFF"); return 1; }
	if (ioctl(tap, TUNSETOFFLOAD, TUN_F_CSUM | TUN_F_TSO4 | TUN_F_TSO6 | TUN_F_TSO_ECN) < 0)
		perror("tapvsock: TUNSETOFFLOAD (continuing without offloads)");

	int s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0) { perror("tapvsock: socket"); return 1; }
	struct sockaddr_vm a;
	memset(&a, 0, sizeof a);
	a.svm_family = AF_VSOCK;
	a.svm_cid = VMADDR_CID_HOST;
	a.svm_port = (unsigned)atoi(argv[2]);
	if (connect(s, (struct sockaddr *)&a, sizeof a) < 0) { perror("tapvsock: connect"); return 1; }

	// Two processes, each blocking in one direction.
	pid_t child = fork();
	if (child < 0) { perror("tapvsock: fork"); return 1; }
	// Room for a length (4), a virtio-net header and a frame.
	static uint8_t buf[4 + 16 + MAXFRAME];
	if (child == 0) {
		// TAP -> page: [vnet header][frame] becomes [length][frame].
		uint8_t *rd = buf + 4 - HDR + 16;
		for (;;) {
			ssize_t n = read(tap, rd, HDR + MAXFRAME);
			if (n < 0) {
				if (errno == EINTR) continue;
				_exit(1);
			}
			if (n <= HDR) continue;
			size_t len = (size_t)n - HDR;
			outbound_finish(rd + HDR, len, (const struct virtio_net_hdr *)rd);
			uint8_t *out = rd + HDR - 4;
			out[0] = (uint8_t)(len >> 24);
			out[1] = (uint8_t)(len >> 16);
			out[2] = (uint8_t)(len >> 8);
			out[3] = (uint8_t)len;
			if (writeall(s, out, len + 4) < 0) _exit(0);
		}
	}
	// page -> TAP: [length][frame] becomes [vnet header][frame].
	int rc = 0;
	uint8_t *frame = buf + HDR;
	for (;;) {
		uint8_t h[4];
		if (readall(s, h, 4) < 0) break;
		size_t n = (size_t)h[0] << 24 | (size_t)h[1] << 16 | (size_t)h[2] << 8 | h[3];
		if (n > MAXFRAME) { fprintf(stderr, "tapvsock: frame of %zu bytes\n", n); rc = 1; break; }
		if (readall(s, frame, n) < 0) break;
		inbound_header(frame, n, (struct virtio_net_hdr *)buf);
		if (n && write(tap, buf, HDR + n) < 0 && errno != EINVAL) {
			if (errno == EIO || errno == EBADFD) { rc = 1; break; }
		}
	}
	kill(child, SIGTERM);
	waitpid(child, NULL, 0);
	return rc;
}
