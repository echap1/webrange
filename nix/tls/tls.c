// TLS client sessions inside a box, for web browser windows (https: and
// wss:): the page hands the box plaintext and the box speaks TLS to the
// server, as a browser running in the box would. Built on mbedTLS (TLS 1.2
// and 1.3), statically, with zig cc, into tcpvsock (arm64) and tlsrelay
// (amd64, run by wragent).
#define _GNU_SOURCE
#include "tls.h"

#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include <mbedtls/ctr_drbg.h>
#include <mbedtls/entropy.h>
#include <mbedtls/error.h>
#include <mbedtls/net_sockets.h>
#include <mbedtls/ssl.h>
#include <mbedtls/x509_crt.h>
#include <psa/crypto.h>

#define CONNECT_MS 15000
#define HANDSHAKE_S 20

static int dial_one(const struct addrinfo *ai) {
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

int tls_dial(const char *host, const char *port, char *err, size_t errlen) {
	struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM }, *res;
	int g = getaddrinfo(host, port, &hints, &res);
	if (g) {
		snprintf(err, errlen, "%s", g == EAI_SYSTEM ? strerror(errno) : gai_strerror(g));
		return -1;
	}
	int t = -1, e = 0;
	for (struct addrinfo *ai = res; ai && t < 0; ai = ai->ai_next)
		if ((t = dial_one(ai)) < 0) e = errno;
	freeaddrinfo(res);
	if (t < 0) snprintf(err, errlen, "%s", strerror(e));
	return t;
}

static int net_send(void *ctx, const unsigned char *buf, size_t len) {
	int fd = *(int *)ctx;
	for (;;) {
		ssize_t w = send(fd, buf, len, MSG_NOSIGNAL);
		if (w >= 0) return (int)w;
		if (errno == EINTR) continue;
		if (errno == EAGAIN || errno == EWOULDBLOCK) return MBEDTLS_ERR_SSL_WANT_WRITE;
		return errno == EPIPE || errno == ECONNRESET ? MBEDTLS_ERR_NET_CONN_RESET : MBEDTLS_ERR_NET_SEND_FAILED;
	}
}

static int net_recv(void *ctx, unsigned char *buf, size_t len) {
	int fd = *(int *)ctx;
	for (;;) {
		ssize_t r = recv(fd, buf, len, 0);
		if (r >= 0) return (int)r;
		if (errno == EINTR) continue;
		if (errno == EAGAIN || errno == EWOULDBLOCK) return MBEDTLS_ERR_SSL_WANT_READ;
		return errno == ECONNRESET ? MBEDTLS_ERR_NET_CONN_RESET : MBEDTLS_ERR_NET_RECV_FAILED;
	}
}

static int writeall(int fd, const unsigned char *p, size_t n) {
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

static void errstr(int ret, char *buf, size_t n) {
	char e[160];
	mbedtls_strerror(ret, e, sizeof e);
	snprintf(buf, n, "TLS handshake failed: %s", e);
}

int tls_session(int net, int in, int out, const char *servername,
                void (*ready)(void *ctx, const char *info, const char *err), void *ctx) {
	mbedtls_ssl_context ssl;
	mbedtls_ssl_config conf;
	mbedtls_entropy_context entropy;
	mbedtls_ctr_drbg_context drbg;
	mbedtls_x509_crt cas;
	char err[256] = "";
	int rc = -1, ret;

	psa_crypto_init();
	mbedtls_ssl_init(&ssl);
	mbedtls_ssl_config_init(&conf);
	mbedtls_entropy_init(&entropy);
	mbedtls_ctr_drbg_init(&drbg);
	mbedtls_x509_crt_init(&cas);
	// The box's CA certificates (a range can add its own CA there): the padlock says whether the site verified.
	static const char *bundles[] = { "/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem", "/etc/pki/tls/certs/ca-bundle.crt", NULL };
	int have_cas = 0;
	for (const char **b = bundles; *b && !have_cas; b++)
		if (access(*b, R_OK) == 0 && mbedtls_x509_crt_parse_file(&cas, *b) >= 0 && cas.version) have_cas = 1;
	if ((ret = mbedtls_ctr_drbg_seed(&drbg, mbedtls_entropy_func, &entropy, (const unsigned char *)"webrange", 8)) ||
	    (ret = mbedtls_ssl_config_defaults(&conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT))) {
		errstr(ret, err, sizeof err);
		goto done;
	}
	// A range's servers have self-signed certificates: take any, and say whether it verified.
	mbedtls_ssl_conf_authmode(&conf, MBEDTLS_SSL_VERIFY_OPTIONAL);
	if (have_cas) mbedtls_ssl_conf_ca_chain(&conf, &cas, NULL);
	mbedtls_ssl_conf_rng(&conf, mbedtls_ctr_drbg_random, &drbg);
	static const char *alpn[] = { "http/1.1", NULL };
	mbedtls_ssl_conf_alpn_protocols(&conf, alpn);
	mbedtls_ssl_conf_min_tls_version(&conf, MBEDTLS_SSL_VERSION_TLS1_2);
	if ((ret = mbedtls_ssl_setup(&ssl, &conf))) { errstr(ret, err, sizeof err); goto done; }
	if (servername && *servername) mbedtls_ssl_set_hostname(&ssl, servername);
	else mbedtls_ssl_set_hostname(&ssl, NULL);
	mbedtls_ssl_set_bio(&ssl, &net, net_send, net_recv, NULL);
	// Non-blocking from here on: mbedtls_ssl_read() goes on reading after a
	// TLS 1.3 session ticket, and a blocking recv() there would stall the
	// relay with the page's request unsent (the server waits for it).
	fcntl(net, F_SETFL, fcntl(net, F_GETFL) | O_NONBLOCK);
	int waited = 0;
	while ((ret = mbedtls_ssl_handshake(&ssl)) != 0) {
		if (ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE) {
			struct pollfd pf = { net, ret == MBEDTLS_ERR_SSL_WANT_READ ? POLLIN : POLLOUT, 0 };
			int r = poll(&pf, 1, 1000);
			if (r < 0 && errno != EINTR) { snprintf(err, sizeof err, "TLS handshake failed: %s", strerror(errno)); goto done; }
			if (r == 0 && ++waited >= HANDSHAKE_S) { snprintf(err, sizeof err, "TLS handshake timed out (no answer from the server)"); goto done; }
			continue;
		}
		errstr(ret, err, sizeof err);
		goto done;
	}

	char info[512], subject[256] = "";
	const mbedtls_x509_crt *crt = mbedtls_ssl_get_peer_cert(&ssl);
	if (crt) mbedtls_x509_dn_gets(subject, sizeof subject, &crt->subject);
	uint32_t flags = mbedtls_ssl_get_verify_result(&ssl);
	snprintf(info, sizeof info, "%s|%s|%s|%s", mbedtls_ssl_get_version(&ssl), mbedtls_ssl_get_ciphersuite(&ssl),
	         flags ? "unverified" : "verified", subject);
	for (char *c = info; *c; c++) if (*c == '\n' || *c == '\r') *c = ' ';
	ready(ctx, info, NULL);
	rc = 0;

	// Relay: plaintext in -> TLS, TLS -> plaintext out.
	static unsigned char buf[16384];
	int open_in = 1, open_out = 1;
	while (open_out) {
		// Records already decrypted and waiting need no poll.
		if (!mbedtls_ssl_get_bytes_avail(&ssl)) {
			struct pollfd pf[2] = { { net, POLLIN, 0 }, { open_in ? in : -1, POLLIN, 0 } };
			if (poll(pf, 2, -1) < 0) {
				if (errno == EINTR) continue;
				break;
			}
			if (open_in && (pf[1].revents & (POLLIN | POLLHUP | POLLERR))) {
				ssize_t r = read(in, buf, sizeof buf);
				if (r < 0 && errno == EINTR) continue;
				if (r <= 0) {
					// The page is done sending: tell the server (close_notify), keep reading its answer.
					open_in = 0;
					mbedtls_ssl_close_notify(&ssl);
				} else {
					size_t off = 0;
					while (off < (size_t)r) {
						ret = mbedtls_ssl_write(&ssl, buf + off, (size_t)r - off);
						if (ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE) {
							struct pollfd wp = { net, ret == MBEDTLS_ERR_SSL_WANT_READ ? POLLIN : POLLOUT, 0 };
							poll(&wp, 1, 1000);
							continue;
						}
						if (ret < 0) { open_in = open_out = 0; break; }
						off += (size_t)ret;
					}
				}
			}
			if (!(pf[0].revents & (POLLIN | POLLHUP | POLLERR))) continue;
		}
		ret = mbedtls_ssl_read(&ssl, buf, sizeof buf);
		if (ret == MBEDTLS_ERR_SSL_WANT_READ || ret == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
#ifdef MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET
		if (ret == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) continue;
#endif
		if (ret > 0) {
			if (writeall(out, buf, (size_t)ret) < 0) break;
			continue;
		}
		// close_notify, EOF or an error: the server is done.
		open_out = 0;
	}
	shutdown(out, SHUT_WR);
	if (open_in) mbedtls_ssl_close_notify(&ssl);

done:
	if (rc) ready(ctx, NULL, err);
	mbedtls_ssl_free(&ssl);
	mbedtls_ssl_config_free(&conf);
	mbedtls_ctr_drbg_free(&drbg);
	mbedtls_entropy_free(&entropy);
	mbedtls_x509_crt_free(&cas);
	return rc;
}
