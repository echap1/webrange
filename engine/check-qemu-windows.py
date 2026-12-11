"""Check a Windows QEMU bundle runs on its own (CI, on a Windows runner).

  python engine/check-qemu-windows.py DIR

1. Every DLL that DIR's programs load (directly or through other DLLs,
   delay-loaded ones too) is in DIR or in System32. Needs `pip install pefile`.
2. qemu-img and qemu-system-x86_64 answer --version within a minute. Windows'
   "DLL not found" boxes are turned off first (children inherit the error
   mode), so a broken bundle fails with a status code instead of waiting on
   a box nobody can click.
"""
import ctypes, os, subprocess, sys

import pefile

d = os.path.abspath(sys.argv[1])
sys32 = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32")
here = {f.lower() for f in os.listdir(d)}
bad = 0


def imports(path):
    pe = pefile.PE(path, fast_load=True)
    pe.parse_data_directories(directories=[
        pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"],
        pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT"]])
    for attr in ("DIRECTORY_ENTRY_IMPORT", "DIRECTORY_ENTRY_DELAY_IMPORT"):
        for e in getattr(pe, attr, []):
            yield e.dll.decode().lower()


seen, todo = set(), ["qemu-system-x86_64.exe", "qemu-img.exe"]
while todo:
    name = todo.pop()
    if name in seen:
        continue
    seen.add(name)
    for dll in imports(os.path.join(d, name)):
        if dll in here:
            todo.append(dll)
        elif not (dll.startswith(("api-ms-", "ext-ms-")) or os.path.exists(os.path.join(sys32, dll))):
            print(f"MISSING {dll} (needed by {name})")
            bad = 1
print(f"{len(seen)} files checked for DLLs")
if bad:
    sys.exit(1)  # running it would only hang on the loader's error box

ctypes.windll.kernel32.SetErrorMode(0x8003)  # no GP fault / critical error / open-file boxes
for exe in ("qemu-img.exe", "qemu-system-x86_64.exe"):
    try:
        r = subprocess.run([os.path.join(d, exe), "--version"], stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=60)
        print(f"{exe}: exit {r.returncode & 0xffffffff:#x}\n{r.stdout}{r.stderr}")
        bad |= r.returncode != 0
    except subprocess.TimeoutExpired as e:
        print(f"{exe}: no answer in 60 s\n{e.stdout or ''}{e.stderr or ''}")
        subprocess.run(["taskkill", "/F", "/T", "/IM", exe])
        bad = 1
sys.exit(bad)
