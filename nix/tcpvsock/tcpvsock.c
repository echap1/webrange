// tcpvsock: TCP connections out of an unkernel box, for the page. It
// listens on vsock PORT; the page (box-worker.js) connects there and sends
// one line, "HOST PORT\n". tcpvsock resolves HOST the way the box's own
// programs do (/etc/hosts, then /etc/resolv.conf), connects from the box's
// network stack (its addresses, routes and firewall), answers "OK\n" or
// "ERR message\n", and then relays bytes both ways until both sides are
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

/* A non-blocking connect with a timeout; returns the socket or -1 with errno set. */
static int dial(const struct addrinfo *ai) {
	int fd = socket(ai->ai_family, ai->ai_socktype | SOCK_CLOEXEC | SOCK_NONBLOCK, ai->ai_protocol);
	if (fd < 0) return -1;
	if (connect(fd, ai->ai_addr, ai->ai_addrlen) < 0 && errno != EINPROGRESS) goto fail;
	struct pollfd pf = { fd, POLLOUT, 0 };
	int r = poll(&pf, 1, CONNECT_MS);
	if (r == 0) { errno = ETIMEDOUT; goto fail; }
	if (r < 0) goto fail;
	int err = 0;
	socklen_t len = sizeof err;
	getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len);
	if (err) { errno = err; goto fail; }
	fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK);
	return fd;
fail:;
	int e = errno;
	close(fd);
	errno = e;
	return -1;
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
	char *sp = strrchr(line, ' ');
	if (!sp || sp == line) return reply(s, "ERR", "expected HOST PORT");
	*sp = 0;
	const char *host = line, *port = sp + 1;
	/* [v6 address] as in a URL */
	if (host[0] == '[' && sp[-1] == ']') host++, sp[-1] = 0;

	struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM }, *res;
	int g = getaddrinfo(host, port, &hints, &res);
	if (g) return reply(s, "ERR", g == EAI_SYSTEM ? strerror(errno) : gai_strerror(g));
	int t = -1, err = 0;
	for (struct addrinfo *ai = res; ai && t < 0; ai = ai->ai_next)
		if ((t = dial(ai)) < 0) err = errno;
	freeaddrinfo(res);
	if (t < 0) return reply(s, "ERR", strerror(err));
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
