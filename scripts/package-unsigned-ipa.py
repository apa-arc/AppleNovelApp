#!/usr/bin/env python3
"""Create and validate a SideStore-compatible unsigned iOS IPA."""

import posixpath
import plistlib
import stat
import subprocess
import sys
import zipfile
from pathlib import Path


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("usage: package-unsigned-ipa.py <directory-containing-Payload> <output.ipa>")

    root = Path(sys.argv[1]).resolve()
    payload = root / "Payload"
    output = Path(sys.argv[2]).resolve()
    apps = sorted(payload.glob("*.app")) if payload.is_dir() else []
    if len(apps) != 1 or not apps[0].is_dir():
        raise SystemExit("Payload must contain exactly one top-level iOS .app bundle")

    output.parent.mkdir(parents=True, exist_ok=True)
    output.unlink(missing_ok=True)

    # Use the mature Info-ZIP implementation shipped with macOS rather than
    # hand-writing ZIP local headers. -X strips macOS extra attributes and -y
    # preserves symlinks as Unix symlink entries. Run from root so the archive
    # has the required Payload/ root and no enclosing directory.
    subprocess.run(
        ["/usr/bin/zip", "-qry", "-X", "-y", str(output), "Payload"],
        cwd=root,
        check=True,
    )

    with zipfile.ZipFile(output, "r") as archive:
        entries = archive.infolist()
        names = {entry.filename.rstrip("/") for entry in entries}
        if not entries or "Payload" not in names or not any(name.startswith("Payload/") for name in names):
            raise SystemExit("IPA is missing the Payload/ root")
        if any(not (entry.filename == "Payload/" or entry.filename.startswith("Payload/")) for entry in entries):
            raise SystemExit("Unexpected files found outside the Payload/ root")
        bad = archive.testzip()
        if bad:
            raise SystemExit(f"IPA CRC validation failed at: {bad}")
        if any(entry.extra or entry.flag_bits & 0x08 for entry in entries):
            raise SystemExit("Non-standard ZIP extra fields/data descriptors detected")

        app_plists = [
            entry.filename for entry in entries
            if entry.filename.startswith("Payload/") and entry.filename.endswith(".app/Info.plist")
        ]
        if len(app_plists) != 1:
            raise SystemExit(f"Expected exactly one top-level app Info.plist, found: {app_plists}")
        app_plist_path = app_plists[0]
        app_root = app_plist_path.rsplit("/Info.plist", 1)[0]
        app_info = plistlib.loads(archive.read(app_plist_path))
        executable_name = app_info.get("CFBundleExecutable")
        if not executable_name:
            raise SystemExit("App Info.plist has no CFBundleExecutable")
        executable_path = f"{app_root}/{executable_name}"
        if executable_path not in names:
            raise SystemExit(f"App executable is missing from IPA: {executable_path}")
        executable_info = next(e for e in entries if e.filename.rstrip("/") == executable_path)
        executable_mode = (executable_info.external_attr >> 16) & 0xFFFF
        if not stat.S_ISREG(executable_mode) or not (executable_mode & 0o111):
            raise SystemExit(f"App executable lost executable permissions: {executable_path}")
        if not archive.read(executable_info):
            raise SystemExit("App executable is unexpectedly empty")

        symlinks = 0
        for entry in entries:
            mode = (entry.external_attr >> 16) & 0xFFFF
            if stat.S_ISLNK(mode):
                target = archive.read(entry).decode("utf-8", errors="strict")
                if not target:
                    raise SystemExit(f"Empty symlink target: {entry.filename}")
                resolved = posixpath.normpath(posixpath.join(posixpath.dirname(entry.filename), target))
                if resolved.startswith("../") or resolved == "..":
                    raise SystemExit(f"Symlink escapes Payload: {entry.filename} -> {target}")
                if resolved not in names and not any(n.startswith(resolved.rstrip("/") + "/") for n in names):
                    raise SystemExit(f"Broken symlink in IPA: {entry.filename} -> {target}")
                symlinks += 1

    # Independently extract the final archive and verify the app's key metadata
    # survives a complete ZIP round trip before CI can publish it.
    extract_root = output.parent / (output.stem + "-verify")
    if extract_root.exists():
        import shutil
        shutil.rmtree(extract_root)
    extract_root.mkdir(parents=True)
    with zipfile.ZipFile(output, "r") as archive:
        archive.extractall(extract_root)
    extracted_apps = list((extract_root / "Payload").glob("*.app"))
    if len(extracted_apps) != 1 or not (extracted_apps[0] / "Info.plist").is_file():
        raise SystemExit("IPA round-trip extraction failed")
    extracted_info = plistlib.loads((extracted_apps[0] / "Info.plist").read_bytes())
    if extracted_info.get("CFBundleExecutable") != executable_name:
        raise SystemExit("IPA round-trip changed CFBundleExecutable")

    print(f"Validated IPA: {output.stat().st_size} bytes")
    print(f"ZIP CRC: OK | entries: {len(entries)} | executable: {executable_path} | symlinks: {symlinks}")
    print("ZIP extra fields/data descriptors: none | extraction round-trip: OK")


if __name__ == "__main__":
    main()
