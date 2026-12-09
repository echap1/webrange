// wragent: the guest half of an x86 (QEMU) box's control channel. It runs
// programs for the page on ptys (terminal windows) and as plain commands
// (exec), over a virtio-serial port whose other end is the page's worker
// (src/qemu-worker.js). It plays the part unkernel's own guest agent plays
// for arm64 boxes, so the page drives both kinds of box the same way.
//
//   wragent DEVICE            (DEVICE: the virtio port, e.g. /dev/vport0p1)
//
// Messages both ways: type (1 byte), id (u32 BE), length (u32 BE), payload.
//
//   page -> guest
//     'S' spawn on a pty  "cols\0rows\0user\0file\0arg\0arg\0..." (file empty: login shell)
//     'E' exec            "user\0file\0arg\0..."
//     'I' pty input       bytes
//     'R' pty resize      "cols\0rows\0"
//     'C' close pty       (hangs it up; a TCP connection: closes it)
//     'T' TCP connect     "host\0port\0": a connection from the box (the
//                         page's web browser windows); 'P' once connected,
//                         then 'I' sends, 'O' receives, 'W' half-closes
//                         (shutdown SHUT_WR), and 'X' when the peer ends it.
//                         "host\0port\0tls\0servername\0": TLS, done by
//                         /opt/webrange/tlsrelay (nix/tls) on a socketpair;
//                         'P' carries its "version|cipher|verified|subject"
//     'W' TCP half-close
//   guest -> page
//     'H' hello           "WRAGENT1" (once, at start; id 0)
//     'P' started         "pid"
//     'F' failed to start "message"
//     'O' pty output / exec stdout   bytes
//     'e' exec stderr     bytes
//     'X' exited          "code\0signal\0"
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <netdb.h>
#include <poll.h>
#include <pty.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define MAXJOBS 128
#define MAXMSG (1 << 20)

struct job {
	uint32_t id;
	pid_t pid;
	int out, err; /* pty master (out only), or exec's stdout/stderr pipes; -1 once closed */
	int pty;
	int sock, connecting; /* a TCP connection ('T'): pid is -1, out is the socket */
	int tlshand;          /* a TLS connection: pid is tlsrelay's, waiting for its status line */
	char line[600];
	size_t linelen;
	int exited, status;
};

static struct job jobs[MAXJOBS];
static int chan = -1;
static int debug;

static void die(const char *what) {
	fprintf(stderr, "wragent: %s: %s\n", what, strerror(errno));
	exit(1);
}

static void writeall(const void *buf, size_t n) {
	const char *p = buf;
	while (n) {
		ssize_t w = write(chan, p, n);
		if (w < 0) {
			if (errno == EINTR) continue;
			if (errno == EAGAIN) {
				struct pollfd pf = { chan, POLLOUT, 0 };
				poll(&pf, 1, 100);
				continue;
			}
			die("write");
		}
		p += w;
		n -= w;
	}
}

static void send_msg(char type, uint32_t id, const void *data, uint32_t len) {
	unsigned char h[9] = { type, id >> 24, id >> 16, id >> 8, id, len >> 24, len >> 16, len >> 8, len };
	writeall(h, 9);
	if (len) writeall(data, len);
}

static void send_str(char type, uint32_t id, const char *s) {
	send_msg(type, id, s, strlen(s));
}

static struct job *find(uint32_t id) {
	for (int i = 0; i < MAXJOBS; i++)
		if (jobs[i].pid && jobs[i].id == id) return &jobs[i];
	return NULL;
}

/* Split a payload of NUL-terminated fields; returns the count. */
static int fields(char *p, uint32_t len, char **out, int max) {
	int n = 0;
	char *end = p + len;
	while (p < end && n < max) {
		out[n++] = p;
		p += strnlen(p, end - p) + 1;
	}
	return n;
}

/* In the child: become `user` (empty: root) and set a login-ish environment. */
static void become(const char *user, int pty) {
	struct passwd *pw = getpwnam(user && *user ? user : "root");
	if (!pw) pw = getpwnam("root");
	clearenv();
	setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", 1);
	if (pw) {
		setenv("HOME", pw->pw_dir, 1);
		setenv("USER", pw->pw_name, 1);
		setenv("LOGNAME", pw->pw_name, 1);
		setenv("SHELL", pw->pw_shell && *pw->pw_shell ? pw->pw_shell : "/bin/sh", 1);
		if (pw->pw_uid) {
			initgroups(pw->pw_name, pw->pw_gid);
			if (setgid(pw->pw_gid) || setuid(pw->pw_uid)) _exit(126);
		}
		if (chdir(pw->pw_dir)) chdir("/");
	}
	if (pty) {
		setenv("TERM", "xterm-256color", 1);
		setenv("LANG", "C.UTF-8", 1);
	}
}

static struct job *slot(uint32_t id) {
	for (int i = 0; i < MAXJOBS; i++)
		if (!jobs[i].pid) {
			memset(&jobs[i], 0, sizeof jobs[i]);
			jobs[i].id = id;
			jobs[i].out = jobs[i].err = -1;
			return &jobs[i];
		}
	return NULL;
}

static void spawn_pty(uint32_t id, char *p, uint32_t len) {
	char *f[64];
	int n = fields(p, len, f, 63);
	struct job *j = slot(id);
	if (n < 4 || !j) return send_str('F', id, n < 4 ? "bad spawn request" : "too many processes");
	struct winsize ws = { .ws_col = atoi(f[0]), .ws_row = atoi(f[1]) };
	int master;
	pid_t pid = forkpty(&master, NULL, NULL, &ws);
	if (pid < 0) return send_str('F', id, strerror(errno));
	if (pid == 0) {
		const char *user = f[2];
		if (!*f[3]) {
			/* A login shell for the user, as the console would give. */
			struct passwd *pw = getpwnam(*user ? user : "root");
			const char *name = pw ? pw->pw_name : "root";
			if (access("/bin/login", X_OK) == 0) {
				clearenv();
				setenv("TERM", "xterm-256color", 1);
				setenv("LANG", "C.UTF-8", 1);
				execl("/bin/login", "login", "-f", name, (char *)NULL);
			}
			become(user, 1);
			execl("/bin/sh", "-sh", (char *)NULL);
			_exit(127);
		}
		become(user, 1);
		f[n] = NULL;
		execvp(f[3], &f[3]);
		fprintf(stderr, "%s: %s\r\n", f[3], strerror(errno));
		_exit(127);
	}
	fcntl(master, F_SETFL, O_NONBLOCK);
	fcntl(master, F_SETFD, FD_CLOEXEC);
	j->pid = pid;
	j->out = master;
	j->pty = 1;
	char buf[16];
	snprintf(buf, sizeof buf, "%d", pid);
	send_str('P', id, buf);
}

static void spawn_exec(uint32_t id, char *p, uint32_t len) {
	char *f[256];
	int n = fields(p, len, f, 255);
	struct job *j = slot(id);
	if (n < 2 || !j) return send_str('F', id, n < 2 ? "bad exec request" : "too many processes");
	int o[2], e[2];
	if (pipe2(o, O_CLOEXEC) || pipe2(e, O_CLOEXEC)) return send_str('F', id, strerror(errno));
	pid_t pid = fork();
	if (pid < 0) return send_str('F', id, strerror(errno));
	if (pid == 0) {
		setsid();
		int null = open("/dev/null", O_RDONLY);
		dup2(null, 0);
		dup2(o[1], 1);
		dup2(e[1], 2);
		become(f[0], 0);
		f[n] = NULL;
		execvp(f[1], &f[1]);
		fprintf(stderr, "%s: %s\n", f[1], strerror(errno));
		_exit(127);
	}
	close(o[1]);
	close(e[1]);
	fcntl(o[0], F_SETFL, O_NONBLOCK);
	fcntl(e[0], F_SETFL, O_NONBLOCK);
	j->pid = pid;
	j->out = o[0];
	j->err = e[0];
	char buf[16];
	snprintf(buf, sizeof buf, "%d", pid);
	send_str('P', id, buf);
}

/* 'T': a non-blocking connect from the box; finished in main's loop (POLLOUT). */
static void tcp_connect(uint32_t id, char *p, uint32_t len) {
	char *f[4];
	struct job *j = slot(id);
	int nf = fields(p, len, f, 4);
	if (nf < 2 || !j) return send_str('F', id, j ? "bad connect request" : "too many processes");
	if (nf == 4 && !strcmp(f[2], "tls")) {
		/* TLS: tlsrelay connects and does the handshake; we carry plaintext over a socketpair. */
		int sp[2];
		if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sp) < 0) return send_str('F', id, strerror(errno));
		pid_t pid = fork();
		if (pid < 0) { close(sp[0]); close(sp[1]); return send_str('F', id, strerror(errno)); }
		if (pid == 0) {
			setsid();
			dup2(sp[1], 0);
			dup2(sp[1], 1);
			execl("/opt/webrange/tlsrelay", "tlsrelay", f[0], f[1], f[3], (char *)NULL);
			const char *m = "ERR no TLS helper (/opt/webrange/tlsrelay)\n";
			if (write(1, m, strlen(m))) {}
			_exit(127);
		}
		close(sp[1]);
		fcntl(sp[0], F_SETFL, O_NONBLOCK);
		j->pid = pid;
		j->sock = j->tlshand = 1;
		j->out = sp[0];
		return;
	}
	struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM }, *res;
	int g = getaddrinfo(f[0], f[1], &hints, &res);
	if (g) return send_str('F', id, g == EAI_SYSTEM ? strerror(errno) : gai_strerror(g));
	int fd = socket(res->ai_family, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
	if (fd < 0 || (connect(fd, res->ai_addr, res->ai_addrlen) < 0 && errno != EINPROGRESS)) {
		int e = errno;
		if (fd >= 0) close(fd);
		freeaddrinfo(res);
		return send_str('F', id, strerror(e));
	}
	freeaddrinfo(res);
	j->pid = -1;
	j->sock = j->connecting = 1;
	j->exited = 1; /* nothing to reap: finished once the socket is closed */
	j->out = fd;
}

/* Once a job has exited and its output is drained, report it and free the slot. */
static void maybe_finish(struct job *j) {
	if (!j->exited || j->out >= 0 || j->err >= 0) return;
	char buf[32];
	int code = WIFEXITED(j->status) ? WEXITSTATUS(j->status) : 128 + WTERMSIG(j->status);
	int sig = WIFSIGNALED(j->status) ? WTERMSIG(j->status) : 0;
	int len = snprintf(buf, sizeof buf, "%d%c%d", code, 0, sig) + 1;
	send_msg('X', j->id, buf, len);
	j->pid = 0;
}

static void drain(struct job *j, int *fd, char type) {
	static char buf[65536];
	for (;;) {
		ssize_t r = read(*fd, buf, sizeof buf);
		if (r > 0) {
			send_msg(type, j->id, buf, r);
			continue;
		}
		if (r < 0 && errno == EINTR) continue;
		if (r < 0 && errno == EAGAIN) return;
		/* EOF, or EIO from a pty whose last slave closed. */
		close(*fd);
		*fd = -1;
		return;
	}
}

static void reap(void) {
	int st;
	pid_t pid;
	while ((pid = waitpid(-1, &st, WNOHANG)) > 0) {
		for (int i = 0; i < MAXJOBS; i++)
			if (jobs[i].pid == pid && !jobs[i].exited) {
				jobs[i].exited = 1;
				jobs[i].status = st;
				/* A pty's master reads EIO once the slave is gone; read what is left first. */
				if (jobs[i].pty && jobs[i].out >= 0) drain(&jobs[i], &jobs[i].out, 'O');
				if (jobs[i].pty && jobs[i].out >= 0) { close(jobs[i].out); jobs[i].out = -1; }
				maybe_finish(&jobs[i]);
			}
	}
}

static void handle(char type, uint32_t id, char *p, uint32_t len) {
	struct job *j;
	switch (type) {
	case 'S': spawn_pty(id, p, len); break;
	case 'E': spawn_exec(id, p, len); break;
	case 'T': tcp_connect(id, p, len); break;
	case 'W':
		if ((j = find(id)) && j->sock && j->out >= 0) shutdown(j->out, SHUT_WR);
		break;
	case 'I':
		if ((j = find(id)) && (j->pty || (j->sock && !j->connecting)) && j->out >= 0) {
			while (len) {
				ssize_t w = write(j->out, p, len);
				if (w < 0 && errno == EAGAIN) { struct pollfd pf = { j->out, POLLOUT, 0 }; poll(&pf, 1, 50); continue; }
				if (w <= 0) break;
				p += w;
				len -= w;
			}
		}
		break;
	case 'R':
		if ((j = find(id)) && j->pty && j->out >= 0) {
			char *f[2];
			if (fields(p, len, f, 2) == 2) {
				struct winsize ws = { .ws_col = atoi(f[0]), .ws_row = atoi(f[1]) };
				ioctl(j->out, TIOCSWINSZ, &ws);
			}
		}
		break;
	case 'C':
		if ((j = find(id)) && j->sock) {
			if (j->out >= 0) close(j->out), j->out = -1;
			if (j->pid > 0 && !j->exited) kill(j->pid, SIGTERM);
			maybe_finish(j);
		} else if (j && !j->exited) kill(-j->pid, SIGHUP), kill(j->pid, SIGHUP);
		break;
	}
}

int main(int argc, char **argv) {
	if (argc < 2) {
		fprintf(stderr, "usage: wragent DEVICE\n");
		return 2;
	}
	debug = getenv("WRAGENT_DEBUG") != NULL;
	signal(SIGPIPE, SIG_IGN);
	signal(SIGCHLD, SIG_DFL);
	chan = open(argv[1], O_RDWR | O_NOCTTY | O_CLOEXEC);
	if (chan < 0) die(argv[1]);
	fcntl(chan, F_SETFL, O_NONBLOCK);
	/* The page skips whatever QEMU printed on the same stream until this. */
	send_msg('H', 0, "WRAGENT1", 8);

	static unsigned char in[MAXMSG + 9];
	size_t have = 0;
	for (;;) {
		struct pollfd pf[1 + 2 * MAXJOBS];
		struct { struct job *j; int err; } who[1 + 2 * MAXJOBS];
		int n = 0;
		pf[n++] = (struct pollfd){ chan, POLLIN, 0 };
		for (int i = 0; i < MAXJOBS; i++) {
			if (!jobs[i].pid) continue;
			if (jobs[i].out >= 0) who[n] = (typeof(who[0])){ &jobs[i], 0 }, pf[n++] = (struct pollfd){ jobs[i].out, jobs[i].connecting ? POLLOUT : POLLIN, 0 };
			if (jobs[i].err >= 0) who[n] = (typeof(who[0])){ &jobs[i], 1 }, pf[n++] = (struct pollfd){ jobs[i].err, POLLIN, 0 };
		}
		/* Short timeout: SIGCHLD is not wired to poll, so exits are noticed here. */
		int r = poll(pf, n, 50);
		if (debug && r) fprintf(stderr, "wragent: poll %d revents0 %x\n", r, pf[0].revents);
		if (r < 0 && errno != EINTR) die("poll");
		if (r > 0 && (pf[0].revents & POLLIN)) {
			for (;;) {
				ssize_t got = read(chan, in + have, sizeof in - have);
				if (debug) fprintf(stderr, "wragent: read %zd\n", got);
				if (got <= 0) break;
				have += got;
			}
			size_t off = 0;
			while (have - off >= 9) {
				unsigned char *h = in + off;
				uint32_t id = (uint32_t)h[1] << 24 | h[2] << 16 | h[3] << 8 | h[4];
				uint32_t len = (uint32_t)h[5] << 24 | h[6] << 16 | h[7] << 8 | h[8];
				if (len > MAXMSG) { fprintf(stderr, "wragent: oversized message\n"); off = have; break; }
				if (have - off - 9 < len) break;
				char type = h[0];
				/* Fields are NUL-terminated in place: copy so the last one is too. */
				char *p = malloc(len + 1);
				memcpy(p, h + 9, len);
				p[len] = 0;
				handle(type, id, p, len);
				free(p);
				off += 9 + len;
			}
			memmove(in, in + off, have - off);
			have -= off;
		}
		for (int k = 1; k < n; k++) {
			struct job *j = who[k].j;
			if (j->connecting && j->out >= 0) {
				if (!(pf[k].revents & (POLLOUT | POLLHUP | POLLERR))) continue;
				int err = 0;
				socklen_t elen = sizeof err;
				getsockopt(j->out, SOL_SOCKET, SO_ERROR, &err, &elen);
				if (err) {
					close(j->out);
					send_str('F', j->id, strerror(err));
					j->pid = 0;
				} else {
					j->connecting = 0;
					send_str('P', j->id, "0");
				}
				continue;
			}
			if (!(pf[k].revents & (POLLIN | POLLHUP | POLLERR))) continue;
			if (j->tlshand && j->out >= 0) {
				/* tlsrelay's status line, a byte at a time (what follows is the connection's). */
				char c;
				ssize_t r;
				while ((r = read(j->out, &c, 1)) == 1 && c != '\n')
					if (j->linelen < sizeof j->line - 1) j->line[j->linelen++] = c;
				if (r == 1 || r == 0) {
					j->line[j->linelen] = 0;
					j->tlshand = 0;
					if (r == 1 && !strncmp(j->line, "OK ", 3)) send_str('P', j->id, j->line + 3);
					else {
						send_str('F', j->id, !strncmp(j->line, "ERR ", 4) ? j->line + 4 : "the TLS helper failed");
						close(j->out);
						j->out = -1;
						kill(j->pid, SIGTERM);
						j->id = 0; /* nothing more to report for it once reaped */
					}
				}
				continue;
			}
			if (who[k].err) { if (j->err >= 0) drain(j, &j->err, 'e'); }
			else if (j->out >= 0) drain(j, &j->out, 'O');
			if (!j->pty) maybe_finish(j);
		}
		reap();
	}
}
