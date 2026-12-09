// ovltar: an overlayfs upper directory as an OCI image layer (a tar), for
// Dockerfile builds (src/build/). A RUN step runs in an overlay over the
// layers so far; what it changed is the upper directory, which this turns
// into the layer the way Docker does: a deleted file (overlayfs keeps a
// 0/0 character device) becomes a `.wh.<name>` whiteout, and a directory
// that hides everything below it (trusted.overlay.opaque = "y") gets a
// `.wh..wh..opq` marker. Regular files (hard links once), directories and
// symbolic links keep their mode, owner and mtime; long names go in pax
// headers. Other device nodes, fifos and sockets are left out (a box's
// /dev is its own).
//
//   ovltar DIR > layer.tar
//
// Static (musl), like enter.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/xattr.h>
#include <unistd.h>

static void die(const char *what, const char *arg) {
	fprintf(stderr, "ovltar: %s %s: %s\n", what, arg, strerror(errno));
	exit(1);
}

static void out(const void *p, size_t n) {
	if (n && fwrite(p, 1, n, stdout) != n) die("write", "stdout");
}

static void pad(size_t n) {
	static const char zero[512];
	if (n % 512) out(zero, 512 - n % 512);
}

static void octal(char *f, size_t len, unsigned long long v) {
	char d[32];
	int n = snprintf(d, sizeof d, "%0*llo", (int)len - 1, v);
	memcpy(f, d + n - (len - 1), len - 1); // too big: the low digits (never for real sizes and ids)
}

static void header(char *h, const char *name, const char *link, int type, mode_t mode, uid_t uid, gid_t gid,
                   unsigned long long size, long long mtime) {
	memset(h, 0, 512);
	strncpy(h, name, 100);
	octal(h + 100, 8, mode & 07777);
	octal(h + 108, 8, uid);
	octal(h + 116, 8, gid);
	octal(h + 124, 12, size);
	octal(h + 136, 12, mtime < 0 ? 0 : (unsigned long long)mtime);
	h[156] = (char)type;
	if (link) strncpy(h + 157, link, 100);
	memcpy(h + 257, "ustar", 6);
	memcpy(h + 263, "00", 2);
	memset(h + 148, ' ', 8);
	unsigned sum = 0;
	for (int i = 0; i < 512; i++) sum += (unsigned char)h[i];
	snprintf(h + 148, 8, "%06o", sum);
}

/** A pax record "<len> key=value\n", whose length counts itself. */
static size_t record(char *buf, const char *key, const char *value) {
	size_t body = strlen(key) + strlen(value) + 3, len = body;
	for (;;) {
		char d[24];
		size_t n = (size_t)snprintf(d, sizeof d, "%zu", len) + body;
		if (n == len) break;
		len = n;
	}
	return (size_t)sprintf(buf, "%zu %s=%s\n", len, key, value);
}

static void entry(const char *name, const char *link, int type, const struct stat *st, unsigned long long size) {
	char h[512];
	if (strlen(name) > 100 || (link && strlen(link) > 100)) {
		size_t cap = strlen(name) + (link ? strlen(link) : 0) + 64;
		char *pax = malloc(cap), *p = pax;
		if (!pax) die("malloc", name);
		if (strlen(name) > 100) p += record(p, "path", name);
		if (link && strlen(link) > 100) p += record(p, "linkpath", link);
		size_t n = (size_t)(p - pax);
		header(h, "././@PaxHeader", NULL, 'x', 0644, 0, 0, n, 0);
		out(h, 512);
		out(pax, n);
		pad(n);
		free(pax);
	}
	header(h, name, link, type, st ? st->st_mode : 0644, st ? st->st_uid : 0, st ? st->st_gid : 0, size, st ? st->st_mtime : 0);
	out(h, 512);
}

struct seen { dev_t dev; ino_t ino; char *name; };
static struct seen *links;
static size_t nlinks, caplinks;

static const char *firstLink(const struct stat *st, const char *name) {
	for (size_t i = 0; i < nlinks; i++)
		if (links[i].dev == st->st_dev && links[i].ino == st->st_ino) return links[i].name;
	if (nlinks == caplinks) {
		caplinks = caplinks ? caplinks * 2 : 64;
		links = realloc(links, caplinks * sizeof *links);
		if (!links) die("realloc", name);
	}
	links[nlinks++] = (struct seen){ st->st_dev, st->st_ino, strdup(name) };
	return NULL;
}

static void copy(const char *path, unsigned long long size) {
	FILE *f = fopen(path, "rb");
	if (!f) die("open", path);
	char buf[65536];
	unsigned long long left = size;
	while (left) {
		size_t n = fread(buf, 1, left < sizeof buf ? left : sizeof buf, f);
		if (!n) die("read", path);
		out(buf, n);
		left -= n;
	}
	fclose(f);
	pad(size);
}

static void walk(const char *dir, const char *rel) {
	struct dirent **list;
	int n = scandir(dir, &list, NULL, alphasort);
	if (n < 0) die("scandir", dir);
	for (int i = 0; i < n; i++) {
		const char *base = list[i]->d_name;
		if (!strcmp(base, ".") || !strcmp(base, "..")) { free(list[i]); continue; }
		char *path, *name;
		if (asprintf(&path, "%s/%s", dir, base) < 0 || asprintf(&name, "%s%s", rel, base) < 0) die("asprintf", base);
		struct stat st;
		if (lstat(path, &st)) die("lstat", path);
		if (S_ISCHR(st.st_mode) && st.st_rdev == makedev(0, 0)) {
			char *wh;
			if (asprintf(&wh, "%s.wh.%s", rel, base) < 0) die("asprintf", base);
			entry(wh, NULL, '0', NULL, 0);
			free(wh);
		} else if (S_ISDIR(st.st_mode)) {
			char *d;
			if (asprintf(&d, "%s/", name) < 0) die("asprintf", name);
			entry(d, NULL, '5', &st, 0);
			char v[8];
			ssize_t len = lgetxattr(path, "trusted.overlay.opaque", v, sizeof v);
			if (len == 1 && v[0] == 'y') {
				char *opq;
				if (asprintf(&opq, "%s.wh..wh..opq", d) < 0) die("asprintf", d);
				entry(opq, NULL, '0', NULL, 0);
				free(opq);
			}
			walk(path, d);
			free(d);
		} else if (S_ISLNK(st.st_mode)) {
			char target[4096];
			ssize_t len = readlink(path, target, sizeof target - 1);
			if (len < 0) die("readlink", path);
			target[len] = 0;
			entry(name, target, '2', &st, 0);
		} else if (S_ISREG(st.st_mode)) {
			const char *first = st.st_nlink > 1 ? firstLink(&st, name) : NULL;
			if (first) entry(name, first, '1', &st, 0);
			else {
				entry(name, NULL, '0', &st, (unsigned long long)st.st_size);
				copy(path, (unsigned long long)st.st_size);
			}
		}
		free(path);
		free(name);
		free(list[i]);
	}
	free(list);
}

int main(int argc, char **argv) {
	if (argc != 2) {
		fprintf(stderr, "usage: ovltar DIR > layer.tar\n");
		return 2;
	}
	static char buf[1 << 20];
	setvbuf(stdout, buf, _IOFBF, sizeof buf);
	walk(argv[1], "");
	static const char end[1024];
	out(end, sizeof end);
	if (fflush(stdout)) die("write", "stdout");
	return 0;
}
