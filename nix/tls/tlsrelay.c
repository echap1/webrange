// tlsrelay: one TLS client connection from an amd64 box, for wragent's
// TLS connect ('T' with a server name). It dials HOST PORT, does the TLS
// handshake (tls.c), writes "OK <info>\n" or "ERR <message>\n" to stdout,
// then relays plaintext between stdin/stdout and the server.
//
//   tlsrelay HOST PORT SERVERNAME     (SERVERNAME "-": no SNI, e.g. for an IP address)
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "tls.h"

static void ready(void *ctx, const char *info, const char *err) {
	(void)ctx;
	char line[700];
	int n = snprintf(line, sizeof line, info ? "OK %s\n" : "ERR %s\n", info ? info : err);
	if (write(1, line, (size_t)n) < 0) _exit(1);
}

int main(int argc, char **argv) {
	if (argc != 4) {
		fprintf(stderr, "usage: tlsrelay HOST PORT SERVERNAME\n");
		return 2;
	}
	signal(SIGPIPE, SIG_IGN);
	char err[256];
	int fd = tls_dial(argv[1], argv[2], err, sizeof err);
	if (fd < 0) {
		ready(NULL, NULL, err);
		return 1;
	}
	return tls_session(fd, 0, 1, strcmp(argv[3], "-") ? argv[3] : NULL, ready, NULL) ? 1 : 0;
}
