// tcpvsock: TCP connections out of an unkernel box, for the page. It
// listens on vsock PORT; the page (box-worker.js) connects there and sends
// one line, "HOST PORT\n" (or "HOST PORT tls SERVERNAME\n" for TLS, done
// here in the box: nix/tls/tls.c). tcpvsock resolves HOST the way the box's own
// programs do (/etc/hosts, then /etc/resolv.conf), connects from the box's
// network stack (its addresses, routes and firewall), answers "OK\n" or
// "ERR message\n" (for TLS, "OK version|cipher|verified|subject\n" after the
// handshake), and then relays bytes both ways until both sides are
// done. A half-close on either side is passed on (shutdown SHUT_WR), so a
// request/response protocol sees the end of the request.
//
// This is what the page's web browser windows (src/browse/) send their
// HTTP requests through, so a page loads as if a browser ran in the box.
//
//   tcpvsock PORT        (runs until killed; one child process per connection)

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#include "tls.h" /* nix/tls */

#define CONNECT_MS 15000

static int writeall(int fd, const char *p, size_t n) {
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

static void reply(int s, const char *status, const char *msg) {
	char line[512];
	int n = snprintf(line, sizeof line, "%s%s%s\n", status, msg ? " " : "", msg ? msg : "");
	writeall(s, line, (size_t)n);
}

static void tls_ready(void *ctx, const char *info, const char *err) {
	reply(*(int *)ctx, info ? "OK" : "ERR", info ? info : err);
}

/* One page connection: the request line, the TCP connection, then relay. */
static void serve(int s) {
	char line[300];
	size_t n = 0;
	for (;;) {
		if (n == sizeof line - 1) return reply(s, "ERR", "request line too long");
		ssize_t r = read(s, line + n, 1);
		if (r < 0 && errno == EINTR) continue;
		if (r <= 0) return;
		if (line[n] == '\n') break;
		n++;
	}
	line[n] = 0;
	char *f[4] = { 0 };
	int nf = 0;
	for (char *tok = strtok(line, " "); tok && nf < 4; tok = strtok(NULL, " ")) f[nf++] = tok;
	if (nf != 2 && !(nf == 4 && !strcmp(f[2], "tls"))) return reply(s, "ERR", "expected HOST PORT [tls SERVERNAME]");
	char *host = f[0];
	/* [v6 address] as in a URL */
	size_t hl = strlen(host);
	if (host[0] == '[' && host[hl - 1] == ']') host[hl - 1] = 0, host++;

	char err[256];
	int t = tls_dial(host, f[1], err, sizeof err);
	if (t < 0) return reply(s, "ERR", err);
	if (nf == 4) {
		tls_session(t, s, s, strcmp(f[3], "-") ? f[3] : NULL, tls_ready, &s);
		close(t);
		return;
	}
	reply(s, "OK", NULL);

	/* Relay until both directions have ended. */
	static char buf[65536];
	int open_in = 1, open_out = 1; /* page -> target, target -> page */
	while (open_in || open_out) {
		struct pollfd pf[2] = { { open_in ? s : -1, POLLIN, 0 }, { open_out ? t : -1, POLLIN, 0 } };
		if (poll(pf, 2, -1) < 0) {
			if (errno == EINTR) continue;
			break;
		}
		for (int k = 0; k < 2; k++) {
			if (!(pf[k].revents & (POLLIN | POLLHUP | POLLERR))) continue;
			int from = k ? t : s, to = k ? s : t;
			ssize_t r = read(from, buf, sizeof buf);
			if (r < 0 && errno == EINTR) continue;
			if (r > 0 && writeall(to, buf, (size_t)r) == 0) continue;
			/* EOF (or an error): pass the end on and stop reading this side. */
			shutdown(to, SHUT_WR);
			if (k) open_out = 0;
			else open_in = 0;
			/* A reset target, or a page that went away entirely: stop. */
			if (r < 0) open_in = open_out = 0;
		}
	}
	close(t);
}

int main(int argc, char **argv) {
	if (argc != 2) {
		fprintf(stderr, "usage: tcpvsock PORT\n");
		return 2;
	}
	signal(SIGPIPE, SIG_IGN);
	signal(SIGCHLD, SIG_IGN); /* children are reaped by the kernel */
	int l = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (l < 0) { perror("tcpvsock: socket"); return 1; }
	struct sockaddr_vm a;
	memset(&a, 0, sizeof a);
	a.svm_family = AF_VSOCK;
	a.svm_cid = VMADDR_CID_ANY;
	a.svm_port = (unsigned)atoi(argv[1]);
	if (bind(l, (struct sockaddr *)&a, sizeof a) < 0) { perror("tcpvsock: bind"); return 1; }
	if (listen(l, 64) < 0) { perror("tcpvsock: listen"); return 1; }
	for (;;) {
		int s = accept4(l, NULL, NULL, SOCK_CLOEXEC);
		if (s < 0) {
			if (errno == EINTR || errno == ECONNABORTED) continue;
			perror("tcpvsock: accept");
			return 1;
		}
		pid_t pid = fork();
		if (pid == 0) {
			close(l);
			serve(s);
			_exit(0);
		}
		close(s);
	}
}
