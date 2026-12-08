#!/usr/bin/env python3
"""Refresh android/runtime/termux-lock.json from Termux's current aarch64 Packages index."""
import gzip
import io
import json
from pathlib import Path
import urllib.request

ROOT = Path(__file__).resolve().parent
LOCK_PATH = ROOT / "runtime/termux-lock.json"
INDEX_URL = "https://packages.termux.dev/apt/termux-main/dists/stable/main/binary-aarch64/Packages.gz"


def main() -> None:
    wanted = list(json.loads(LOCK_PATH.read_text()).keys())
    with urllib.request.urlopen(INDEX_URL) as response:
        raw = response.read()
    text = gzip.GzipFile(fileobj=io.BytesIO(raw)).read().decode("utf-8")
    entries = {}
    for stanza in text.strip().split("\n\n"):
        fields = {}
        for line in stanza.splitlines():
            if ": " in line and not line.startswith(" "):
                key, value = line.split(": ", 1)
                fields[key] = value.strip()
        pkg = fields.get("Package")
        if pkg in wanted:
            entries[pkg] = {
                "Version": fields["Version"],
                "Filename": fields["Filename"],
                "SHA256": fields["SHA256"],
            }
    missing = [pkg for pkg in wanted if pkg not in entries]
    if missing:
        raise RuntimeError(f"Packages missing from Termux index: {', '.join(missing)}")
    ordered = {pkg: entries[pkg] for pkg in wanted}
    LOCK_PATH.write_text(json.dumps(ordered, indent=2) + "\n")
    for pkg, meta in ordered.items():
        print(f"{pkg}: {meta['Version']} ({meta['Filename']})")


if __name__ == "__main__":
    main()
