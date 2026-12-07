#!/usr/bin/env python3
"""Surgically remove embedded base64 images from a pi session file.

Pi embeds every `read` of an image file into session history as base64 and
resends the whole history each turn. With many page renders this overflows
transport limits (e.g. Meridian's 8 MiB request cap). This tool replaces each
stored image block with a short text stub naming the original file path (the
file itself stays on disk), preserving all reasoning text.

Usage:
  strip-session-images.py <session.jsonl> [--backup-suffix SUFFIX]

After stripping a session that pi-web may hold in memory, RESTART pi-web
before sending another turn:
  launchctl kickstart -k "gui/$(id -u)/com.agegr.pi-web"
"""
import json, os, shutil, sys

def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = os.path.realpath(sys.argv[1])
    suffix = "--backup-suffix"
    bak = src + ".bak-images"
    if suffix in sys.argv:
        bak = src + ".bak-images-" + sys.argv[sys.argv.index(suffix) + 1]
    shutil.copy2(src, bak)

    parsed = []
    for i, line in enumerate(open(src, encoding="utf-8"), 1):
        try:
            parsed.append(json.loads(line))
        except Exception as e:
            sys.exit(f"line {i} not valid JSON: {e}")

    # Map tool-call ids to the file paths the agent read.
    calls = {}
    for e in parsed:
        if e.get("type") != "message":
            continue
        m = e.get("message") or {}
        if m.get("role") != "assistant":
            continue
        for b in m.get("content") or []:
            if isinstance(b, dict) and b.get("type") == "toolCall":
                calls[b.get("id")] = (b.get("arguments") or {}).get("path")

    replaced = removed = nopath = 0

    def stub(path, nbytes):
        kb = max(1, round(nbytes / 1024))
        if path:
            return (f"[Image omitted from history to keep the request under transport limits. "
                    f"File still on disk: {path} ({kb} KB). Re-read only if this turn must visually check it.]")
        return f"[Image omitted from history; original inline image was {kb} KB, path not recorded.]"

    for e in parsed:
        if e.get("type") != "message":
            continue
        m = e.get("message") or {}
        c = m.get("content")
        if not isinstance(c, list):
            continue
        path = calls.get(m.get("toolCallId"))
        out = []
        for b in c:
            if isinstance(b, dict) and b.get("type") == "image" and "data" in b:
                raw = b.get("data") or ""
                removed += len(raw)
                nopath += not path
                out.append({"type": "text", "text": stub(path, len(raw) * 3 // 4)})
                replaced += 1
            else:
                out.append(b)
        m["content"] = out

    if replaced == 0:
        print("no embedded images found; file unchanged")
        return

    tmp = src + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        for e in parsed:
            fh.write(json.dumps(e, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, src)
    print(f"replaced {replaced} images ({removed/1e6:.2f} MB base64 removed), {nopath} without path")
    print(f"backup: {bak}")
    print(f"new size: {os.path.getsize(src)/1e6:.2f} MB")
    print("RESTART pi-web now if that session may be open: launchctl kickstart -k \"gui/$(id -u)/com.agegr.pi-web\"")

if __name__ == "__main__":
    main()
