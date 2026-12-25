#!/usr/bin/env python3
"""Check that every ARM program and library in a folder can load on a Mac.

Linux on Apple Silicon uses 16 KB memory pages. A file laid out only for 4 KB
pages is refused there with "ELF load command alignment not page-aligned",
even though it runs on every other ARM computer.

    python3 scripts/check-page-size.py <folder>
"""
import os
import struct
import sys

PAGE = 16384
AARCH64 = 183
PT_LOAD = 1


def problem(path):
    """Return (is_elf, what is wrong or None) for one file."""
    with open(path, "rb") as f:
        head = f.read(64)
        if head[:4] != b"\x7fELF":
            return False, None
        if head[4] != 2 or head[5] != 1:
            return True, "not a 64-bit little-endian file"
        machine = struct.unpack_from("<H", head, 18)[0]
        if machine != AARCH64:
            return True, f"built for another processor (machine {machine})"
        kind = struct.unpack_from("<H", head, 16)[0]
        if kind not in (2, 3):  # a program or a shared library; .o files never load
            return True, None
        table = struct.unpack_from("<Q", head, 32)[0]
        size, count = struct.unpack_from("<HH", head, 54)
        for i in range(count):
            f.seek(table + i * size)
            ptype, _, offset, vaddr, _, _, _, align = struct.unpack("<IIQQQQQQ", f.read(56))
            if ptype == PT_LOAD and (align % PAGE or (vaddr - offset) % PAGE):
                return True, "laid out for memory pages smaller than 16 KB"
    return True, None


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    checked, bad = 0, []
    for folder, _, names in os.walk(sys.argv[1]):
        for name in names:
            path = os.path.join(folder, name)
            if os.path.islink(path) or not os.path.isfile(path):
                continue
            is_elf, wrong = problem(path)
            checked += is_elf
            if wrong:
                bad.append(f"{os.path.relpath(path, sys.argv[1])}: {wrong}")
    print(f"{checked} programs and libraries checked, {len(bad)} with a problem")
    print("\n".join(sorted(bad)))
    if bad or not checked:
        sys.exit(1)


if __name__ == "__main__":
    main()
