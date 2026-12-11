// enter: run a program inside a container image box's root. The box boots
// Alpine as usual; its image is laid out at ROOT (an overlay over the
// image's layers, box.js), and every terminal, exec and the image's own
// command go through here: chroot to ROOT, become the image's user,
// change to its working directory and take its environment.
//
//   enter [-r ROOT] [-u USER[:GROUP]] [-w DIR] [-e KEY=VALUE]... [-l] [-n] [--] [PROGRAM [ARG]...]
//
// -n: a mount namespace of its own whose root is ROOT itself (ROOT moved
// onto /, as switch_root does), not a chroot into it. A chrooted process
// can't make user namespaces (the kernel refuses them with EPERM), so a
// sandbox like nsjail, which a CTF jail image runs, needs this. ROOT must be
// a mount point. It also gets a cgroup namespace of its own, rooted at the
// cgroup it is in.
//
// USER and GROUP are names (looked up in the image's /etc/passwd and
// /etc/group) or numbers, as in a Dockerfile's USER. Without a PROGRAM it
// runs the image's shell (bash, sh or busybox sh), a login shell with -l.
// The environment is the image's, with a default PATH, HOME from the
// user's entry, and TERM kept from the caller. Static (musl), so it needs
// nothing from the image.
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <sys/mount.h>
#include <grp.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void die(const char *what, const char *arg) {
	fprintf(stderr, "enter: %s%s%s: %s\n", what, arg ? " " : "", arg ? arg : "", strerror(errno));
	exit(127);
}

static int number(const char *s, unsigned *out) {
	char *end;
	if (!*s) return 0;
	unsigned long v = strtoul(s, &end, 10);
	if (*end) return 0;
	*out = (unsigned)v;
	return 1;
}

int main(int argc, char **argv) {
	const char *root = "/webrange/c", *user = NULL, *dir = NULL;
	const char *envs[256];
	int nenv = 0, login = 0, ns = 0, i = 1;
	for (; i < argc; i++) {
		const char *a = argv[i];
		if (!strcmp(a, "--")) { i++; break; }
		if (a[0] != '-') break;
		if (!strcmp(a, "-l")) { login = 1; continue; }
		if (!strcmp(a, "-n")) { ns = 1; continue; }
		if (i + 1 >= argc) { fprintf(stderr, "enter: %s needs a value\n", a); return 2; }
		if (!strcmp(a, "-r")) root = argv[++i];
		else if (!strcmp(a, "-u")) user = argv[++i];
		else if (!strcmp(a, "-w")) dir = argv[++i];
		else if (!strcmp(a, "-e")) { if (nenv < 256) envs[nenv++] = argv[++i]; else i++; }
		else { fprintf(stderr, "enter: unknown option %s\n", a); return 2; }
	}
	const char *term = getenv("TERM");
	char termbuf[64] = "";
	if (term) snprintf(termbuf, sizeof termbuf, "%s", term);

	if (ns) {
		// Our own copy of the mounts, none shared back, then ROOT (with its /proc, /dev...) moved onto /.
		// And a cgroup namespace rooted at our cgroup, as a container has: what the program makes
		// there (nsjail's cgroups) stays under it.
		if (unshare(CLONE_NEWNS | CLONE_NEWCGROUP)) die("unshare", "CLONE_NEWNS");
		if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL)) die("mount", "/ private");
		if (chdir(root)) die("chdir", root);
		if (mount(".", "/", NULL, MS_MOVE, NULL)) die("move", root);
		if (chroot(".")) die("chroot", root);
	} else if (chroot(root)) die("chroot", root);
	if (chdir("/")) die("chdir", "/");

	// Who to be: USER[:GROUP], names resolved in the image.
	uid_t uid = 0;
	gid_t gid = 0;
	const char *home = "/root";
	char ubuf[256] = "", *group = NULL;
	if (user && *user) {
		snprintf(ubuf, sizeof ubuf, "%s", user);
		group = strchr(ubuf, ':');
		if (group) *group++ = 0;
		struct passwd *pw = NULL;
		unsigned n;
		if (number(ubuf, &n)) {
			uid = n;
			pw = getpwuid(uid);
			gid = pw ? pw->pw_gid : uid;
		} else {
			pw = getpwnam(ubuf);
			if (!pw) { fprintf(stderr, "enter: no user %s in the image\n", ubuf); return 127; }
			uid = pw->pw_uid;
			gid = pw->pw_gid;
		}
		home = pw && pw->pw_dir && *pw->pw_dir ? pw->pw_dir : "/";
		if (group && *group) {
			if (number(group, &n)) gid = n;
			else {
				struct group *gr = getgrnam(group);
				if (!gr) { fprintf(stderr, "enter: no group %s in the image\n", group); return 127; }
				gid = gr->gr_gid;
			}
		}
		if (pw && !group) initgroups(pw->pw_name, gid);
		else if (setgroups(1, &gid)) die("setgroups", NULL);
		if (setgid(gid)) die("setgid", NULL);
		if (setuid(uid)) die("setuid", NULL);
	}

	clearenv();
	setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", 1);
	setenv("HOME", home, 1);
	char host[256];
	if (!gethostname(host, sizeof host)) setenv("HOSTNAME", host, 1);
	if (*termbuf) setenv("TERM", termbuf, 1);
	for (int k = 0; k < nenv; k++) putenv((char *)envs[k]);

	if (dir && *dir && chdir(dir) && chdir(home)) chdir("/");
	if (!dir || !*dir) if (chdir(login ? home : "/")) chdir("/");

	if (i < argc) {
		execvp(argv[i], argv + i);
		die("exec", argv[i]);
	}
	static const char *shells[] = { "/bin/bash", "/usr/bin/bash", "/bin/sh", "/busybox/sh", NULL };
	for (int k = 0; shells[k]; k++) {
		if (access(shells[k], X_OK)) continue;
		const char *base = strrchr(shells[k], '/') + 1;
		char a0[64];
		snprintf(a0, sizeof a0, "%s%s", login ? "-" : "", base);
		setenv("SHELL", shells[k], 1);
		execl(shells[k], a0, (char *)NULL);
	}
	fprintf(stderr, "enter: this image has no shell (bash, sh or busybox sh)\n");
	return 127;
}
