#!/usr/bin/env python3
"""List what a CUDA backend binary holds for each GPU architecture: compiled kernels, PTX, or both.

    python3 dev/cuda-archs.py <ggml-cuda.dll | libggml-cuda.so> [...]

A GPU pack is only usable on a card the backend has code for, and an asset's name says
nothing reliable about that ("portable" turned out to mean sm 70 and newer, which left every
GTX 10xx card with "no kernel image is available for execution on the device"). This reads it
from the binary: CUDA keeps its kernels in "fatbin" containers, one per source file, and the
header of every entry names the architecture and the kind of image.

  compiled kernels (SASS)  ready-to-run code for the architecture named, and for the later ones
                           of the same generation (a cubin for sm_50 runs on a sm_52 card)
  PTX                      intermediate code that the NVIDIA DRIVER translates when the module
                           is first loaded. It works only where the driver's translator is at
                           least as new as the compiler that wrote it; "the provided PTX was
                           compiled with an unsupported toolchain" is that refusal. Measured:
                           Unsloth's b12631 PTX (`.version 8.7`) on a GTX 1080 with driver
                           560.94, where ggml-org's older PTX (`.version 8.4`) had worked.

So an architecture listed under PTX only is covered by the pack and still depends on the
user's driver version. The last lines say so, per architecture.

No CUDA toolkit is needed. Pure Python. Reading inside the entries (the PTX version, and
whether a compiled image really is for the architecture its header names) needs the zstd
module of Python 3.14+ and is skipped without it.
"""
import collections
import re
import struct
import sys

FATBIN_MAGIC = b"\x50\xED\x55\xBA"      # 0xBA55ED50, little endian
PTX, SASS = 1, 2
ZSTD = 0x8000                           # entry flag: the payload is a zstd frame

# The CUDA toolkit that first wrote each PTX version - so the generation a driver's
# translator must belong to, at least, to read it.
CUDA_OF_PTX = {0x0800: "12.0", 0x0801: "12.1", 0x0802: "12.2", 0x0803: "12.3", 0x0804: "12.4",
               0x0805: "12.5", 0x0806: "12.6", 0x0807: "12.7", 0x0808: "12.8", 0x0809: "12.9",
               0x0900: "13.0", 0x0901: "13.1", 0x0902: "13.2", 0x0903: "13.3"}


def entries(data):
    """(kind, arch, payload, frame length) for every entry of every fatbin container in the file."""
    pos = 0
    while True:
        pos = data.find(FATBIN_MAGIC, pos)
        if pos == -1:
            return
        version, hsize = struct.unpack_from("<HH", data, pos + 4)
        psize = struct.unpack_from("<Q", data, pos + 8)[0]
        start = pos
        pos += 4
        if version not in (1, 2) or hsize < 16 or psize == 0 or start + hsize + psize > len(data):
            continue                       # the magic bytes by chance, not a container
        cur = start + hsize
        while cur + 32 <= start + hsize + psize:
            kind, _version, hs = struct.unpack_from("<HHI", data, cur)
            size = struct.unpack_from("<Q", data, cur + 8)[0]
            frame, _b, _flags, arch = struct.unpack_from("<IIII", data, cur + 16)
            header = hs & 0xFFFF
            if kind not in (PTX, SASS) or header < 44 or cur + header + size > start + hsize + psize:
                break                      # not an entry: stop on this container
            flags2 = struct.unpack_from("<I", data, cur + 40)[0]
            yield kind, arch, data[cur + header:cur + header + size], frame, flags2
            cur += header + size


def unpack(payload, frame, flags2):
    """An entry's image. `payload` is padded up to a multiple of eight and, when compressed,
    `frame` is the zstd frame's own length inside it."""
    if 0 < frame <= len(payload):
        payload = payload[:frame]
    if flags2 & ZSTD:
        try:
            from compression.zstd import decompress
            return decompress(payload)
        except Exception:
            return None                   # no zstd module in this Python, or not a zstd frame
    return bytes(payload)


def content_arch(kind, blob):
    """The architecture read from an entry's unpacked CONTENT, or None."""
    if kind == SASS:
        if len(blob) < 52 or blob[:4] != b"\x7fELF" or blob[4] != 2 or struct.unpack_from("<H", blob, 18)[0] != 190:
            return None
        flags = struct.unpack_from("<I", blob, 48)[0]
        # The ELF's e_flags carries the sm in its low byte up to sm_95. From Blackwell on it
        # keeps 0x02 there and holds the sm in the next byte (measured: 0x06006402 for sm_100
        # and 0x06007802 for sm_120, whose entry headers say 100 and 120).
        low = flags & 0xFF
        return low if low >= 50 else (flags >> 8) & 0xFF
    match = re.search(rb"\.target (?:sm|compute)_(\d+)", blob[:4096])
    return int(match.group(1)) if match else None


def content_ptx_version(blob):
    """The PTX ISA version a PTX entry's content declares, as 0xMMNN."""
    match = re.search(rb"\.version (\d+)\.(\d+)", blob[:4096])
    return (int(match.group(1)) << 8) | int(match.group(2)) if match else None


def scan(path):
    data = open(path, "rb").read()
    found = collections.defaultdict(collections.Counter)
    checked = collections.Counter()
    ptx_version = {}
    unreadable = 0
    for kind, arch, payload, frame, flags2 in entries(data):
        found[kind][arch] += 1
        blob = unpack(payload, frame, flags2)
        if blob is None:
            unreadable += 1                 # a compression this does not read: content not checked
            continue
        seen = content_arch(kind, blob)
        if seen is None:
            continue                     # stored with a compression this does not read
        checked["ok" if seen == arch else "MISMATCH"] += 1
        if kind == PTX and content_ptx_version(blob) is not None:
            ptx_version[arch] = content_ptx_version(blob)
    return found, checked, ptx_version, unreadable


def describe(path):
    found, checked, ptx_version, unreadable = scan(path)
    sass, ptx = sorted(found[SASS]), sorted(found[PTX])
    print(path)
    print("   compiled kernels (SASS): " + (", ".join("sm_%d" % a for a in sass) or "(none)"))
    if ptx:
        print("   PTX                     : " + ", ".join(
            "sm_%d (written by CUDA %s)" % (a, CUDA_OF_PTX.get(ptx_version[a], "?")) if a in ptx_version else "sm_%d" % a
            for a in ptx))
    else:
        print("   PTX                     : (none)")
    if checked:
        note = "agrees with the content of %d unpacked entries" % checked["ok"]
        if checked["MISMATCH"]:
            note += ", DISAGREES with %d" % checked["MISMATCH"]
        print("   header fields           : " + note)
    if unreadable:
        print("   not checked             : %d entries are stored with a compression this tool does not unpack" % unreadable)
    for a in ptx:
        if a in sass or a not in ptx_version:
            continue
        print("   NOTE sm_%d comes as PTX only: the driver must translate it at load, and only one of" % a)
        print("        the CUDA %s generation or newer can. On an older driver the model does not load" % CUDA_OF_PTX.get(ptx_version[a], "?"))
        print("        (\"the provided PTX was compiled with an unsupported toolchain\").")
        print("        dev/cuda-precompile.py compiles such kernels ahead of time.")
    return sass, ptx


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    for path in sys.argv[1:]:
        describe(path)


if __name__ == "__main__":
    main()
