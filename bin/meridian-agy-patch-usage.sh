#!/bin/bash
# Meridian reports agy's per-step cache_read as a sum. pi treats
# input+output+cacheRead as the current context, so a long tool turn looks
# like 800k tokens, pi shrinks max_tokens, and the tool continuation 409s.
# Keep the largest single step instead, and cap it so a 480k window never
# crosses pi's max_tokens clamp line (~410k).
set -euo pipefail
DIST="/opt/homebrew/lib/node_modules/@rynfar/meridian/dist"
OLD='usage.cache_read_input_tokens += event.cache;'
NEW='usage.cache_read_input_tokens = Math.min(180000, Math.max(usage.cache_read_input_tokens, event.cache));'
shopt -s nullglob
files=("$DIST"/cli-*.js)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "meridian usage patch: no dist chunks in $DIST" >&2
  exit 1
fi
found=0
for f in "${files[@]}"; do
  if grep -q "$NEW" "$f"; then
    found=1
    continue
  fi
  if grep -q "$OLD" "$f"; then
    python3 - "$f" "$OLD" "$NEW" << 'PY'
import pathlib, sys
path, old, new = sys.argv[1:]
file = pathlib.Path(path)
file.write_text(file.read_text().replace(old, new, 1))
print(f"patched {path}")
PY
    found=1
  fi
done
if [[ $found -eq 0 ]]; then
  echo "meridian usage patch: pattern not found; refusing to start an unpatched bridge" >&2
  exit 1
fi
