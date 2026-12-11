"""Streams the VM's root as one tar: an image's filesystem (`docker export`,
on stdin) minus some paths, plus our files. Nothing is unpacked, so file
owners and absolute symlinks stay as they are and no root is needed.

  docker export ID | python3 -I rootfs-tar.py [--rm PATH]... [--add SRC:DEST:MODE]... > root.tar
"""
import io, os, sys, tarfile, time

rm, add = set(), []
args = sys.argv[1:]
while args:
    a = args.pop(0)
    if a == "--rm": rm.add(args.pop(0).strip("/"))
    elif a == "--add":
        src, dest, mode = args.pop(0).rsplit(":", 2)
        add.append((src, dest.strip("/"), int(mode, 8)))
    else: sys.exit(f"unknown argument {a}")

replaced = {d for _, d, _ in add}
src = tarfile.open(fileobj=sys.stdin.buffer, mode="r|")
out = tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT)
dirs = set()
for m in src:
    name = m.name.strip("/").removeprefix("./")
    if name in rm or name in replaced or any(name.startswith(r + "/") for r in rm):
        continue
    if m.isdir(): dirs.add(name)
    out.addfile(m, src.extractfile(m) if m.isfile() else None)
now = int(time.time())
for s, d, mode in add:
    parts = d.split("/")
    for i in range(1, len(parts)):
        p = "/".join(parts[:i])
        if p not in dirs:
            ti = tarfile.TarInfo(p); ti.type = tarfile.DIRTYPE; ti.mode = 0o755; ti.mtime = now
            out.addfile(ti); dirs.add(p)
    data = open(s, "rb").read()
    ti = tarfile.TarInfo(d); ti.size = len(data); ti.mode = mode; ti.mtime = now
    out.addfile(ti, io.BytesIO(data))
out.close()
