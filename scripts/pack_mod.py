#!/usr/bin/env python3
"""Pack the DOLI mod into `DOLI.mod.zip` without building ModLoader.

The upstream flow is `npm run pack` -> `submodules/ModLoader/dist-insertTools/
packModZip.js`, but that file only exists after the whole ModLoader toolchain
has been compiled (yarn 3 + tsc + webpack).  The tool itself is trivial: read
`boot.json`, copy every referenced file into a zip at the same relative path,
and store `boot.json` last.  This script reproduces that structure exactly so
the result can be side-loaded by ModLoader like any release build.

Usage: python scripts/pack_mod.py
"""
from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Keys whose entries are individual file paths, in the same order the upstream
# packer writes them (order is irrelevant to zip consumers, but keeping it
# makes byte-level diffs easier to reason about).
FILE_LIST_KEYS = [
    "imgFileList",
    "tweeFileList",
    "styleFileList",
    "scriptFileList",
    "additionFile",
    "additionBinaryFile",
    "replacePatchList",
    "scriptFileList_preload",
    "scriptFileList_earlyload",
    "scriptFileList_inject_early",
]

# Keys that carry a directory whose contents are added recursively.
DIR_LIST_KEYS = ["additionDir"]


def collect_files(boot: dict) -> list[str]:
    files: list[str] = []
    for key in FILE_LIST_KEYS:
        files.extend(boot.get(key) or [])
    for key in DIR_LIST_KEYS:
        for entry in boot.get(key) or []:
            base = ROOT / entry
            if not base.is_dir():
                continue
            for path in sorted(base.rglob("*")):
                if path.is_file():
                    files.append(path.relative_to(ROOT).as_posix())
    # De-duplicate while preserving order.
    return list(dict.fromkeys(files))


def main() -> int:
    boot_path = ROOT / "boot.json"
    if not boot_path.is_file():
        print(f"boot.json not found at {boot_path}", file=sys.stderr)
        return 1

    boot = json.loads(boot_path.read_text(encoding="utf-8"))

    for required in ("name", "version"):
        if not boot.get(required):
            print(f"boot.json is missing '{required}'", file=sys.stderr)
            return 1

    files = collect_files(boot)

    missing = [f for f in files if not (ROOT / f).is_file()]
    if missing:
        print("Missing files referenced by boot.json:", file=sys.stderr)
        for f in missing:
            print(f"  - {f}", file=sys.stderr)
        print('\nRun "npm run build" first.', file=sys.stderr)
        return 1

    out_path = ROOT / f"{boot['name']}.mod.zip"
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in files:
            zf.write(ROOT / rel, rel)
        # Upstream writes JSON.stringify(bootJson, undefined, ' ') — one space
        # of indentation — and does not escape non-ASCII.
        zf.writestr("boot.json", json.dumps(boot, indent=1, ensure_ascii=False))

    size_kb = out_path.stat().st_size / 1024
    print(f"Packed {len(files) + 1} entries -> {out_path.name} ({size_kb:.1f} KiB)")
    print(f"  {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
