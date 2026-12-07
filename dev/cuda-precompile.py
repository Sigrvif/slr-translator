#!/usr/bin/env python3
"""Give a CUDA backend compiled kernels for the cards it only holds PTX for.

    python3 dev/cuda-precompile.py <ggml-cuda.dll | libggml-cuda.so> \
        --ptxas <ptxas> --arch 61 --arch 50 --out <new file> [--cuobjdump <cuobjdump>]

Why this exists. A backend can ship a card's kernels in two forms: compiled (SASS, ready to
run), or as PTX, which the NVIDIA driver translates when the module loads. The second form
only works when the driver's translator is at least as new as the compiler that wrote the
PTX. Unsloth compiles kernels for the GTX 16xx / RTX 20xx generation and newer and ships
everything older as PTX, written by whatever CUDA compiler they build with. Their b12631
PTX says `.version 8.7` (CUDA 12.7); a driver of the CUDA 12.6 generation (560.94, measured)
answers "the provided PTX was compiled with an unsupported toolchain" and the model never
loads. ggml-org's older builds worked on such drivers because their PTX was written by
CUDA 12.4 (`.version 8.4`).

What it does. It takes the PTX out of the binary as it is, compiles it with NVIDIA's ptxas
for the same architecture, and puts the compiled cubins into the binary in the PTX's place.
The kernel code is the backend author's own - what a newer driver would have produced on
the card - and only the translation moves, from the user's driver to this run. Nothing of
the host code is touched and no CUDA toolkit beyond ptxas is needed.

What it changes in the file:
  - every kernel module that held PTX for a requested architecture gets compiled kernels
    for it instead (PTX for other architectures stays);
  - the new modules go into a new section (Windows) or a new read-only load segment (Linux),
    and each module's registration record is pointed at its new location;
  - a Windows file's Authenticode signature is removed rather than left broken: the file is
    no longer the one that was signed.

What it proves before it reports success: every PTX module compiled without an error; every
cubin is for the architecture it was asked for and holds as many kernels as its PTX
declared; the written file is read back like a stranger's and every module is registered
exactly once, holding compiled kernels for every requested architecture; with --cuobjdump,
NVIDIA's own reader finds them too. What it cannot prove: that a given driver loads them -
that needs a card.

Needs Python 3.14+ (its zstd module) or the `zstd` program, to unpack the PTX. --cache names a
folder for the compiled kernels; one is reused only for the same PTX and the same ptxas.
"""
import argparse
import collections
import hashlib
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

MAGIC = b"\x50\xED\x55\xBA"            # 0xBA55ED50: a kernel module starts with this
PTX, CUBIN = 1, 2                      # the two kinds of kernel image
RECORD_MAGIC = 0x466243B1              # what the runtime registers a kernel module with
RECORD_SIZE = 24                       # magic, version, address of the module, size (0)
COMPRESSED_NVIDIA = 0x2000             # entry flag: NVIDIA's own compression, not readable here
FORMER_SECTION = b".nv_fatx"            # what the section the kernels came out of is called afterwards
COMPRESSED_ZSTD = 0x8000               # entry flag: a zstd frame, its length in field `a`

LOAD, NOTE, GNU_PROPERTY = 1, 4, 0x6474E553
SHT_NOBITS, SHT_RELA = 8, 4
R_X86_64_RELATIVE = 8


class Failure(Exception):
    pass


def need(condition, message):
    if not condition:
        raise Failure(message)


def align(value, boundary):
    return (value + boundary - 1) // boundary * boundary


# ---------------------------------------------------------------- unpacking the PTX

try:
    from compression.zstd import decompress as _python_zstd     # Python 3.14+
except ImportError:
    try:
        from zstd import decompress as _python_zstd     # pip `zstd` package
    except ImportError:
        _python_zstd = None

_zstd_program = next((p for p in ("zstd", "/usr/bin/zstd", "/usr/local/bin/zstd")
                      if os.path.isfile(p) and os.access(p, os.X_OK)), None)


def zstd_unpack(frame):
    if _python_zstd is not None:
        return _python_zstd(frame)
    if _zstd_program is None:
        raise Failure("unpacking the PTX needs Python 3.14+ or the `zstd` program")
    done = subprocess.run([_zstd_program, "-d", "-c"], input=frame, capture_output=True)
    need(done.returncode == 0, "the `zstd` program could not unpack a kernel module")
    return done.stdout


# ---------------------------------------------------------------- kernel modules

class Entry:
    """One kernel image of a module: the header fields, and its bytes as they sit in the file."""
    def __init__(self, data, start):
        self.start = start
        self.kind, self.version, header_and_flags = struct.unpack_from("<HHI", data, start)
        self.size, = struct.unpack_from("<Q", data, start + 8)
        self.frame, self.b, self.flags, self.arch = struct.unpack_from("<IIII", data, start + 16)
        self.header = header_and_flags & 0xFFFF
        self.header_flags = header_and_flags >> 16
        self.flags2, = struct.unpack_from("<I", data, start + 40)
        self.raw = bytes(data[start:start + self.header + self.size])

    def compression(self):
        return self.flags2 & (COMPRESSED_NVIDIA | COMPRESSED_ZSTD)


class Module:
    """The kernels of one translation unit, for one or more architectures."""
    def __init__(self, data, offset):
        self.offset = offset
        self.version, self.hsize = struct.unpack_from("<HH", data, offset + 4)
        payload, = struct.unpack_from("<Q", data, offset + 8)
        self.size = self.hsize + payload
        self.entries = []
        self.replacement = None

    def images(self, kind):
        return [e for e in self.entries if e.kind == kind]


def find_modules(data):
    """Every kernel module in the file. A candidate counts only if its entries walk exactly
    to its end, so the four magic bytes occurring by chance are passed over."""
    out = []
    pos = 0
    while True:
        pos = data.find(MAGIC, pos)
        if pos == -1:
            return out
        version, hsize = struct.unpack_from("<HH", data, pos + 4)
        payload, = struct.unpack_from("<Q", data, pos + 8)
        end = pos + hsize + payload
        module = Module(data, pos)
        cur = pos + hsize
        while version in (1, 2) and hsize >= 16 and payload > 0 and end <= len(data) and cur < end:
            if cur + 32 > end:
                module = None
                break
            entry = Entry(data, cur)
            if (entry.kind not in (PTX, CUBIN) or entry.header < 44 or entry.header % 4
                    or entry.header_flags or cur + entry.header + entry.size > end):
                module = None
                break
            module.entries.append(entry)
            cur += entry.header + entry.size
        if module is None or not module.entries or cur != end:
            pos += 4
        else:
            out.append(module)
            pos = end


def cubin_facts(blob):
    """(ELF ABI version, architecture, number of kernels) of a cubin, from its own headers.
    In a cubin every kernel has a section of its own, named .text.<kernel>."""
    need(len(blob) >= 64 and blob[:6] == b"\x7fELF\x02\x01", "not a 64-bit little-endian ELF file")
    machine, = struct.unpack_from("<H", blob, 18)
    need(machine == 190, "not a CUDA cubin (e_machine %d)" % machine)
    flags, = struct.unpack_from("<I", blob, 48)
    low = flags & 0xFF
    # Up to sm_95 the flags carry the architecture in their low byte; from Blackwell on they
    # keep 2 or 10 there and hold it in the next byte (as in dev/cuda-archs.py).
    arch = low if low >= 50 else (flags >> 8) & 0xFF
    shoff, = struct.unpack_from("<Q", blob, 40)
    shentsize, shnum, shstrndx = struct.unpack_from("<HHH", blob, 58)
    need(shoff and shnum and shstrndx < shnum, "the cubin has no section table")

    def section(i):
        at = shoff + i * shentsize
        need(at + 64 <= len(blob), "the cubin's section table runs past its end")
        name, _type, _flags, _addr, off, size = struct.unpack_from("<IIQQQQ", blob, at)
        return name, off, size

    names = section(shstrndx)[1]
    kernels = 0
    for i in range(shnum):
        name, _off, size = section(i)
        end = blob.index(b"\0", names + name)
        if size and blob[names + name:end].startswith(b".text."):
            kernels += 1
    return blob[7], arch, kernels


def cubin_entry(blob, arch):
    """A module entry holding a compiled kernel image, in the form every driver has read for
    years: uncompressed, 72-byte header (the layout ggml-org's CUDA 12.4 builds ship)."""
    abi, arch_in_file, _kernels = cubin_facts(blob)
    need(arch_in_file == arch, "the cubin is for sm_%d, not sm_%d" % (arch_in_file, arch))
    header = struct.pack("<HHI", CUBIN, 0x0101, 72)       # a compiled image, header of 72 bytes
    header += struct.pack("<Q", len(blob))                # size of the image
    header += struct.pack("<II", 0, 0)                    # not compressed: no frame, no offset
    header += struct.pack("<I", 0x10000 | abi)            # a cubin of this ELF ABI version
    header += struct.pack("<I", arch)
    header += struct.pack("<II", 0, 0)                    # no link to a next entry, unused
    header += struct.pack("<I", 0x41)                     # 64-bit, as ggml-org's builds carry
    header += bytes(28)
    return header + blob


def kernel_count(ptx):
    return len(re.findall(rb"(?m)^\s*(?:\.visible\s+)?\.entry\s", ptx))


# ---------------------------------------------------------------- the two file formats

class PE:
    """A Windows DLL: sections in a table, each module registered by a record of absolute address."""
    name = "PE32+"

    def __init__(self, data):
        need(len(data) >= 0x40, "neither a PE nor an ELF file")
        header, = struct.unpack_from("<I", data, 0x3C)
        need(len(data) > header + 24 and data[header:header + 4] == b"PE\0\0", "neither a PE nor an ELF file")
        self.header = header
        self.nsections, = struct.unpack_from("<H", data, header + 6)
        self.opt = header + 24
        need(struct.unpack_from("<H", data, self.opt)[0] == 0x20B, "only PE32+ (64-bit) files are handled")
        self.initialized, = struct.unpack_from("<I", data, self.opt + 8)
        self.imagebase, self.secalign, self.filealign = struct.unpack_from("<QII", data, self.opt + 24)
        self.size_of_headers, = struct.unpack_from("<I", data, self.opt + 60)
        self.checksum, = struct.unpack_from("<I", data, self.opt + 64)
        need(struct.unpack_from("<I", data, self.opt + 108)[0] > 4, "the file has no security directory")
        self.certificate = struct.unpack_from("<II", data, self.opt + 112 + 4 * 8)
        self.sections = []
        table = self.opt + struct.unpack_from("<H", data, header + 20)[0]
        for i in range(self.nsections):
            at = table + 40 * i
            vsize, va, rsize, raw = struct.unpack_from("<IIII", data, at + 8)
            self.sections.append(dict(name=data[at:at + 8].rstrip(b"\0").decode("latin-1"), at=at, va=va, vsize=vsize,
                                      raw=raw, rsize=rsize, characteristics=struct.unpack_from("<I", data, at + 36)[0]))
        self.table_end = table + 40 * self.nsections

    def address(self, offset):
        for s in self.sections:
            if s["raw"] <= offset < s["raw"] + s["rsize"]:
                return self.imagebase + s["va"] + offset - s["raw"]

    def records(self, data, modules):
        """The section of registration records, and for each module where its record keeps the address."""
        addresses = {self.address(m.offset) for m in modules}
        need(None not in addresses, "a kernel module lies outside every section")
        for s in self.sections:
            if s["vsize"] == RECORD_SIZE * len(modules) and s["vsize"] <= s["rsize"]:
                rows = [struct.unpack_from("<IIQQ", data, s["raw"] + i * RECORD_SIZE) for i in range(len(modules))]
                if all(r[0] == RECORD_MAGIC and r[1] == 1 and r[3] == 0 for r in rows):
                    return [(rows[i][2], s["raw"] + i * RECORD_SIZE + 8, ()) for i in range(len(rows))]
        raise Failure("found no section holding one registration record per kernel module")

    def embed(self, image, blob, first_module):
        """Append `blob` as a new read-only section at the end of the image; its virtual address."""
        need(self.table_end + 40 <= min(self.size_of_headers, self.sections[0]["raw"]),
             "no room for another section header")
        old = next(s for s in self.sections if s["raw"] <= first_module < s["raw"] + s["rsize"])
        va = align(max(s["va"] + s["vsize"] for s in self.sections), self.secalign)
        raw = align(len(image), self.filealign)
        rsize = align(len(blob), self.filealign)
        image.extend(bytes(raw - len(image)))
        image.extend(blob)
        image.extend(bytes(rsize - len(blob)))
        # The new section gets the standard name, the one the kernels came out of the other.
        struct.pack_into("<8s", image, old["at"], FORMER_SECTION)
        struct.pack_into("<8sIIIIIIHHI", image, self.table_end, b".nv_fatb", len(blob), va, rsize, raw,
                         0, 0, 0, 0, old["characteristics"])
        struct.pack_into("<H", image, self.header + 6, self.nsections + 1)
        struct.pack_into("<I", image, self.opt + 8, self.initialized + rsize)               # SizeOfInitializedData
        struct.pack_into("<I", image, self.opt + 56, va + align(len(blob), self.secalign))  # SizeOfImage
        struct.pack_into("<II", image, self.opt + 112 + 4 * 8, 0, 0)                         # no signature any more
        return self.imagebase + va

    def finish(self, image):
        """Last step, once everything else is written: the checksum covers the whole file."""
        struct.pack_into("<I", image, self.opt + 64, 0)
        struct.pack_into("<I", image, self.opt + 64, pe_checksum(image, self.opt + 64))

    def is_loaded(self, offset):
        return any(s["raw"] <= offset < s["raw"] + s["rsize"] for s in self.sections)

    def headers(self):
        return 0, self.size_of_headers

    def drop_signature(self, data):
        off, size = self.certificate
        return data[:off] if off and size else data

    def signature_note(self, data):
        return "Authenticode signature removed (the file is no longer the one that was signed)" \
            if self.certificate[0] else None


def pe_checksum(image, field):
    """The PE checksum: the 16-bit words of the file with the checksum field left out, carries
    folded back in, plus the file length."""
    words = len(image) // 2
    total = 0
    for i, word in enumerate(struct.unpack_from("<%dH" % words, image)):
        if field <= 2 * i < field + 4:
            continue
        total += word
        total = (total & 0xFFFF) + (total >> 16)
    if len(image) % 2:
        total += image[-1]
        total = (total & 0xFFFF) + (total >> 16)
    total = (total & 0xFFFF) + (total >> 16)
    return total + len(image)


class ELF:
    """A Linux shared object: records hold addresses too, each one written by a relocation."""
    name = "ELF64"

    def __init__(self, data):
        need(data[:6] == b"\x7fELF\x02\x01", "neither a PE nor an ELF file")
        self.phoff, = struct.unpack_from("<Q", data, 0x20)
        self.shoff, = struct.unpack_from("<Q", data, 0x28)
        self.phentsize, self.phnum, self.shentsize, self.shnum, self.shstrndx = struct.unpack_from("<HHHHH", data, 0x36)
        self.phdrs = [list(struct.unpack_from("<IIQQQQQQ", data, self.phoff + i * self.phentsize)) for i in range(self.phnum)]
        self.sections = []
        for i in range(self.shnum):
            at = self.shoff + i * self.shentsize
            name, typ, flags, addr, off, size = struct.unpack_from("<IIQQQQ", data, at)
            self.sections.append(dict(index=i, at=at, name=name, type=typ, flags=flags, addr=addr, off=off, size=size,
                                      raw=bytes(data[at:at + 64])))
        names = self.sections[self.shstrndx]
        self.section_names = data[names["off"]:names["off"] + names["size"]]

    def address(self, offset):
        for p in self.phdrs:
            if p[0] == LOAD and p[2] <= offset < p[2] + p[5]:
                return p[3] + offset - p[2]

    def records(self, data, modules):
        addresses = {self.address(m.offset) for m in modules}
        need(None not in addresses, "a kernel module lies outside every load segment")
        section = next((s for s in self.sections if s["flags"] & 2 and s["type"] != SHT_NOBITS
                        and s["size"] == RECORD_SIZE * len(modules)), None)
        need(section is not None, "found no allocated section holding one registration record per kernel module")
        rows = [struct.unpack_from("<IIQQ", data, section["off"] + i * RECORD_SIZE) for i in range(len(modules))]
        need(all(r[0] == RECORD_MAGIC and r[1] == 1 and r[3] == 0 and r[2] in addresses for r in rows),
             "the registration records do not point at the kernel modules")
        # Where the relocations write those addresses: the addend is the address itself.
        fields = {section["addr"] + i * RECORD_SIZE + 8: [] for i in range(len(rows))}
        for s in self.sections:
            if s["type"] == SHT_RELA:
                for i in range(s["size"] // 24):
                    target, info, _addend = struct.unpack_from("<QQq", data, s["off"] + i * 24)
                    if target in fields:
                        need(info & 0xFFFFFFFF == R_X86_64_RELATIVE,
                             "a module address is relocated in a way this tool does not handle")
                        fields[target].append(s["off"] + i * 24 + 16)
        return [(rows[i][2], section["off"] + i * RECORD_SIZE + 8, tuple(fields[section["addr"] + i * RECORD_SIZE + 8]))
                for i in range(len(rows))]

    def embed(self, image, blob, first_module):
        """Append `blob` as a new read-only load segment at the end of the file; its virtual address."""
        loads = [p for p in self.phdrs if p[0] == LOAD]
        page = max(p[7] for p in loads)

        # A program header table cannot grow where it is unless what follows it moves. What
        # follows it here are notes (one of them listed twice); they go to the end of the first
        # load segment, which is made long enough to hold them.
        table_end = self.phoff + self.phnum * self.phentsize
        behind = sorted({(p[2], p[5]) for p in self.phdrs if p[0] in (NOTE, GNU_PROPERTY) and p[2] >= table_end})
        need(behind and behind[0][0] == table_end, "nothing follows the program header table that could be moved aside")
        at = table_end
        for off, size in behind:
            need(off == at, "what follows the program header table is not only notes")
            at = off + size
        need(at - table_end >= self.phentsize, "the notes behind the program header table leave no room for another one")
        first = loads[0]
        need(at <= first[2] + first[5], "the notes behind the program header table are not in the first load segment")
        target = first[2] + first[5]
        moved = {}
        for off, size in behind:
            image[target:target + size] = image[off:off + size]
            moved[(off, size)] = target
            target = align(target + size, 8)
        image[table_end:at] = bytes(at - table_end)             # the notes' old place is free now
        need(align(target, page) <= min(p[2] for p in loads[1:]), "the first load segment has no room left behind its data")
        first[5] = first[6] = target
        for p in self.phdrs:
            if (p[2], p[5]) in moved:
                p[2] = p[3] = p[4] = moved[(p[2], p[5])]
        for section in self.sections:
            place = moved.get((section["off"], section["size"])) if section["type"] else None
            if place is not None:
                section["addr"] += place - section["off"]
                section["off"] = place

        # The new segment lands after every other one, in the file as in memory, on a fresh page.
        va = align(max(p[3] + p[6] for p in loads), page)
        former = next(s for s in self.sections if s["type"] and s["off"] <= first_module < s["off"] + s["size"])
        kernels_name = former["name"]
        names = self.sections[self.shstrndx]
        for section in self.sections:
            need(section["type"] in (0, SHT_NOBITS) or not section["size"]
                 or section["off"] + section["size"] <= self.shoff, "something follows the section header table")
        need(names["off"] + names["size"] <= self.shoff, "the section name table does not end at the section header table")

        # A tool looks for kernels by the name of their section. So the new section gets the
        # standard name and the one the kernels came out of is renamed and emptied. The new name
        # goes into the name table, the last thing before the section header table; both are
        # written again, the table a little further on.
        former_name = names["size"]
        names_size = align(names["size"] + len(FORMER_SECTION) + 1, 8)
        table_at = names["off"] + names_size
        raw = align(table_at + (self.shnum + 1) * self.shentsize, page)
        strings = bytes(image[names["off"]:names["off"] + names["size"]])
        del image[names["off"]:]
        image += strings + FORMER_SECTION.ljust(names_size - len(strings), b"\0")
        for section in self.sections:
            entry = bytearray(section["raw"])
            struct.pack_into("<I", entry, 0, section["name"])
            struct.pack_into("<QQQ", entry, 16, section["addr"], section["off"], section["size"])
            if section is names:
                struct.pack_into("<Q", entry, 32, names_size)              # sh_size
            if section is former:
                struct.pack_into("<I", entry, 0, former_name)              # renamed ...
                struct.pack_into("<Q", entry, 32, 0)                       # ... and emptied
            image += entry
        image += struct.pack("<IIQQQQIIQQ", kernels_name, 1, former["flags"] & 2, va, raw, len(blob), 0, 0, 8, 0)
        image += bytes(raw - len(image))
        struct.pack_into("<Q", image, 0x28, table_at)                      # e_shoff
        struct.pack_into("<H", image, 0x3C, self.shnum + 1)                # e_shnum
        self.phdrs.append([LOAD, 4, raw, va, va, len(blob), len(blob), page])
        for i, p in enumerate(self.phdrs):
            struct.pack_into("<IIQQQQQQ", image, self.phoff + i * self.phentsize, *p)
        struct.pack_into("<H", image, 0x38, self.phnum + 1)                # e_phnum
        image += blob
        return va

    def is_loaded(self, offset):
        return any(p[0] == LOAD and p[2] <= offset < p[2] + p[5] for p in self.phdrs)

    def headers(self):
        return self.phoff, self.phoff + self.phnum * self.phentsize

    def drop_signature(self, data):
        return data

    def finish(self, image):
        pass

    def signature_note(self, data):
        return None


def open_format(data):
    return ELF(data) if data[:4] == b"\x7fELF" else PE(data)


# ---------------------------------------------------------------- the work

def compile_one(ptxas, workdir, index, arch, ptx, cache, compiler):
    """One cubin, compiled from its PTX, checked against that PTX."""
    cubin = os.path.join(workdir, "%04d-sm%d.cubin" % (index, arch))
    # A cached kernel counts only for the same PTX and the same compiler.
    keep = os.path.join(cache, "%s-sm%d-%s.cubin" % (hashlib.sha256(ptx).hexdigest()[:32], arch, compiler)) if cache else None
    if keep and os.path.isfile(keep):
        shutil.copyfile(keep, cubin)
        said = ""
    else:
        source = os.path.join(workdir, "%04d-sm%d.ptx" % (index, arch))
        with open(source, "wb") as f:
            f.write(ptx)
        done = subprocess.run([ptxas, "-arch=sm_%d" % arch, "-o", cubin, source], capture_output=True, text=True)
        need(done.returncode == 0, "ptxas could not compile module %d for sm_%d:\n%s" % (
            index, arch, done.stderr.strip()[-800:]))
        if keep:
            os.makedirs(cache, exist_ok=True)
            shutil.copyfile(cubin, keep + ".tmp")
            os.replace(keep + ".tmp", keep)
        said = done.stderr.strip()
    with open(cubin, "rb") as f:
        blob = f.read()
    _abi, arch_in_file, kernels = cubin_facts(blob)
    need(arch_in_file == arch, "module %d: ptxas wrote a cubin for sm_%d where sm_%d was asked for" % (index, arch_in_file, arch))
    need(kernels == kernel_count(ptx), "module %d: the cubin for sm_%d holds %d kernels, its PTX declares %d" % (
        index, arch, kernels, kernel_count(ptx)))
    return blob, said


def registered(data):
    """(modules, records) of a file as it is: each module exactly once, and by nothing else referred to."""
    fmt = open_format(data)
    modules = find_modules(data)
    need(modules, "the file holds no kernel modules")
    records = fmt.records(data, modules)
    address_of = {fmt.address(m.offset): m for m in modules}
    need(len(address_of) == len(modules), "two kernel modules share an address")
    need(len(records) == len(modules) and {r[0] for r in records} == set(address_of),
         "the kernel modules and their registration records do not match one to one")
    allowed = {where for r in records for where in (r[1],) + r[2]}
    headers = range(*fmt.headers())             # a header may describe where a module lies

    def in_a_module(pos):                       # kernel code cannot hold a host address, but
        return any(m.offset <= pos < m.offset + m.size for m in modules)   # its bytes can look like one
    for va in address_of:
        needle = struct.pack("<Q", va)
        pos = data.find(needle)
        while pos != -1:
            # A symbol table may name the old modules too; it is not loaded, so only what the
            # loader maps counts - and the headers, which say where things lie.
            need(pos in allowed or pos in headers or in_a_module(pos) or not fmt.is_loaded(pos),
                 "the file refers to a kernel module at file offset %#x, outside its registration record - "
                 "a layout this tool does not handle" % pos)
            pos = data.find(needle, pos + 1)
    return fmt, modules, records


def precompile(data, archs, ptxas, jobs, cuobjdump, source_name="?", cache=None):
    fmt, modules, records = registered(data)
    record_of = {r[0]: r for r in records}
    written = collections.Counter()
    tasks = []
    for index, m in enumerate(modules):
        compiled = {e.arch for e in m.images(CUBIN)}
        seen = set()
        for e in m.images(PTX):
            need(e.compression() != COMPRESSED_NVIDIA, "module %d: its PTX uses a compression this tool cannot unpack" % index)
            if e.arch in archs and e.arch not in compiled:
                need(e.arch not in seen, "module %d holds the PTX for sm_%d twice" % (index, e.arch))
                seen.add(e.arch)
                start = e.start + e.header
                frame = data[start:start + (e.frame if e.compression() == COMPRESSED_ZSTD and 0 < e.frame <= e.size else e.size)]
                ptx = zstd_unpack(frame)
                target = re.search(rb"(?m)^\s*\.target\s+sm_(\d+)", ptx[:4096])
                need(target is not None and int(target.group(1)) == e.arch,
                     "module %d: an entry that claims sm_%d holds PTX for another target" % (index, e.arch))
                written[e.arch] += 1
                tasks.append((index, e.arch, ptx))
    need(tasks, "nothing to do: the file holds no PTX for %s that is not already compiled" % ", ".join("sm_%d" % a for a in sorted(archs)))
    ptx_before = collections.Counter(e.arch for m in modules for e in m.images(PTX) if e.arch in archs)
    compiler = subprocess.run([ptxas, "--version"], capture_output=True, text=True)
    release = next((line.strip() for line in compiler.stdout.splitlines() if "release" in line), "")
    need(compiler.returncode == 0 and release, "ptxas does not answer --version")
    cubins = collections.defaultdict(dict)
    notes = collections.Counter()
    with tempfile.TemporaryDirectory(prefix="cuda-precompile-") as workdir:
        with ThreadPoolExecutor(max_workers=jobs) as pool:
            for (index, arch, _ptx), (blob, note) in zip(
                    tasks, pool.map(lambda t: compile_one(ptxas, workdir, t[0], t[1], t[2], cache, hashlib.sha256(release.encode()).hexdigest()[:8]),
                                    tasks)):
                cubins[index][arch] = blob
                for line in note.splitlines():
                    if line.strip():
                        notes[line.strip()[:160]] += 1
        # New modules: compiled kernels first, then whatever images stay.
        fresh = bytearray()
        placed = {}
        for index, m in enumerate(modules):
            if index not in cubins:
                continue
            kept = [e.raw for e in m.entries if not (e.kind == PTX and e.arch in cubins[index])]
            body = b"".join(cubin_entry(cubins[index][a], a) for a in sorted(cubins[index])) + b"".join(kept)
            header = bytearray(data[m.offset:m.offset + m.hsize])
            struct.pack_into("<Q", header, 8, len(body))
            placed[index] = len(fresh)
            fresh += header + body
            m.replacement = bytes(header + body)

        image = bytearray(fmt.drop_signature(data))
        for index in placed:
            image[modules[index].offset:modules[index].offset + modules[index].size] = bytes(modules[index].size)
        base = fmt.embed(image, bytes(fresh), modules[0].offset)
        for index, offset in placed.items():
            va = base + offset
            where = record_of[fmt.address(modules[index].offset)]
            struct.pack_into("<Q", image, where[1], va)
            for addend in where[2]:
                struct.pack_into("<q", image, addend, va)
        fmt.finish(image)
        result = bytes(image)

        # Read the result back as if it were a stranger's file.
        out_fmt, out_modules, out_records = registered(result)
        got = collections.Counter()
        left = collections.Counter()
        for m in out_modules:
            images = {e.arch: e for e in m.images(CUBIN)}
            need(len(images) == len(m.images(CUBIN)), "a module holds the compiled kernels of one architecture twice")
            for arch, e in images.items():
                start = e.start + e.header
                need(e.compression() == 0 and cubin_facts(result[start:start + e.size])[1] == arch,
                     "the result holds a compiled image that is not what it claims to be")
                got[arch] += 1
            left.update(e.arch for e in m.images(PTX) if e.arch in archs)
        for arch in written:
            need(got[arch] == written[arch], "the result holds compiled kernels for sm_%d in %d modules, expected %d" % (
                arch, got[arch], written[arch]))
        for arch in written:
            need(left[arch] == ptx_before[arch] - written[arch], "the result keeps PTX for sm_%d in %d modules, expected %d" % (
                arch, left[arch], ptx_before[arch] - written[arch]))
        need(len(out_modules) == len(modules) and len(out_records) == len(modules), "the result registers another number of modules")
        read_by_nvidia = 0
        if cuobjdump:
            with ThreadPoolExecutor(max_workers=jobs) as pool:
                found = list(pool.map(lambda i: nvidia_reads(cuobjdump, workdir, i, modules[i].replacement), sorted(placed)))
            read_by_nvidia = sum(found)
            need(read_by_nvidia == sum(len(cubins[i]) for i in placed),
                 "NVIDIA's cuobjdump finds %d of the %d compiled kernel images" % (
                     read_by_nvidia, sum(len(cubins[i]) for i in placed)))

    info = dict(format=fmt.name, modules=len(modules), compiled=sum(len(c) for c in cubins.values()),
                per_arch=dict(written), size_in=len(data), size_out=len(result),
                signature=fmt.signature_note(data), notes=notes, read_by_nvidia=read_by_nvidia, source=source_name,
                compiler=release)
    return result, info


def nvidia_reads(cuobjdump, workdir, index, module):
    """How many compiled kernel images NVIDIA's own reader lists in one new module."""
    path = os.path.join(workdir, "module-%04d.fatbin" % index)
    with open(path, "wb") as f:
        f.write(module)
    done = subprocess.run([cuobjdump, "--list-elf", path], capture_output=True, text=True)
    return len([line for line in done.stdout.splitlines() if ".sm" in line])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("backend", help="ggml-cuda.dll or libggml-cuda.so: the backend to give compiled kernels")
    parser.add_argument("--ptxas", required=True, help="NVIDIA's ptxas, from a CUDA 12.x toolkit that still knows the architecture")
    parser.add_argument("--arch", type=int, action="append", required=True, help="architecture to compile for, e.g. 61; repeatable")
    parser.add_argument("--out", required=True, help="where to write the result (not over the input)")
    parser.add_argument("--cuobjdump", help="NVIDIA's cuobjdump: when given, the result is also read with it")
    parser.add_argument("--cache", help="folder to keep compiled kernels in, so that a later run skips the compiling")
    parser.add_argument("--jobs", type=int, default=min(10, os.cpu_count() or 1), help="modules compiled at once (default: %(default)s)")
    args = parser.parse_args(argv)
    try:
        result, info = run(args)
    except Failure as e:
        print("FAILED: %s" % e, file=sys.stderr)
        return 1
    with open(os.path.abspath(args.out), "wb") as f:
        f.write(result)
    report(info, os.path.abspath(args.out))
    return 0


def run(args):
    for tool in ("ptxas", "cuobjdump"):
        if getattr(args, tool):
            need(os.path.isfile(getattr(args, tool)) and os.access(getattr(args, tool), os.X_OK),
                 "%s is not an executable: %s" % (tool, getattr(args, tool)))
    source = os.path.abspath(args.backend)
    need(os.path.isfile(source), "no such file: %s" % source)
    need(os.path.abspath(args.out) != source, "--out must not be the input file")
    with open(source, "rb") as f:
        data = f.read()
    return precompile(data, sorted(set(args.arch)), os.path.abspath(args.ptxas), max(1, args.jobs),
                      os.path.abspath(args.cuobjdump) if args.cuobjdump else None, source,
                      os.path.abspath(args.cache) if args.cache else None)


def report(info, target):
    print("%s: %s" % (os.path.basename(info["source"]), info["format"]))
    print("   kernel modules            : %d" % info["modules"])
    print("   compiled with ptxas       : %d images - %s" % (
        info["compiled"], ", ".join("sm_%d in %d modules" % (a, n) for a, n in sorted(info["per_arch"].items()))))
    print("   ptxas                     : %s" % info["compiler"])
    if info["notes"]:
        print("   ptxas said                :")
        for line, count in info["notes"].most_common(8):
            print("      %5d x %s" % (count, line))
    print("   size                      : %s -> %s bytes" % (grouped(info["size_in"]), grouped(info["size_out"])))
    if info["signature"]:
        print("   %s" % info["signature"])
    print("   checked                   : read back; every module registered once, compiled kernels where the PTX was")
    if info["read_by_nvidia"]:
        print("   checked                   : NVIDIA cuobjdump lists all %d compiled images" % info["read_by_nvidia"])
    print("   not provable here         : that a driver loads them - that needs a card")
    print("wrote %s" % target)


def grouped(n):
    return "{:,}".format(n)


if __name__ == "__main__":
    sys.exit(main())
