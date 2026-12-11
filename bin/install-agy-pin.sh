#!/bin/bash
# Install Google Antigravity CLI 1.5.13 (the version Meridian validates) and pin it.
# Homebrew's cask only carries the newest version, so we install the official
# tarball directly and disable agy's self-updater.
#
# The pin guards the PATH, not the bytes: agy 1.5.20+ replaced the binary
# inside the versioned dir in place (2026-12-08, despite
# AGY_CLI_DISABLE_AUTO_UPDATE=true). We therefore set the user-immutable
# flag (uchg) on the binary after install; undo with
#   chflags nouchg /opt/homebrew/lib/antigravity-cli/<version>/antigravity
#
# Usage: install-agy-pin.sh [version]   (default: 1.5.13)
# Compatible with macOS bash 3.2: no associative arrays.
set -euo pipefail

VERSION="${1:-1.5.13}"

case "$VERSION" in
  1.5.13) BUILD_NUM="5999302598852608"; EXPECTED="1c83e3e888b5410c44a6d8a5467f7eca0d75c4d5551c80076b7da8dc7738bd9c" ;;
  *) echo "No known build number for $VERSION; add it to the case in this script (see homebrew-cask git history for Casks/a/antigravity-cli.rb)." >&2; exit 1 ;;
esac

ARCH="$(uname -m)"
# 2026-12-08: Google renamed the object dir darwin-arm64 -> darwin-arm (the old
# path 404s now; the homebrew cask uses darwin-arm too). The sha256 check is
# the identity proof, so a wrong path fails loudly, never silently.
if [[ "$ARCH" == "arm64" ]]; then GCS_ARCH="darwin-arm"; else GCS_ARCH="darwin-x64"; echo "intel sha not recorded; verify manually" >&2; EXPECTED=""; fi

TMP="$(mktemp -d)"
URL="https://storage.googleapis.com/antigravity-public/antigravity-cli/${VERSION}-${BUILD_NUM}/${GCS_ARCH}/cli_mac_arm64.tar.gz"
curl -fsSL -o "$TMP/agy.tar.gz" "$URL"
if [[ -n "$EXPECTED" ]]; then echo "$EXPECTED  $TMP/agy.tar.gz" | shasum -a 256 -c -; fi

INSTALL_DIR="/opt/homebrew/lib/antigravity-cli/${VERSION}"
mkdir -p "$INSTALL_DIR"
tar -xzf "$TMP/agy.tar.gz" -C "$TMP"
chflags nouchg "$INSTALL_DIR/antigravity" 2>/dev/null || true
install -m 755 "$TMP/antigravity" "$INSTALL_DIR/antigravity"

cat > /opt/homebrew/bin/agy <<EOF
#!/bin/bash
export AGY_CLI_DISABLE_AUTO_UPDATE=true
exec ${INSTALL_DIR}/antigravity "\$@"
EOF
chmod 755 /opt/homebrew/bin/agy
chflags uchg "$INSTALL_DIR/antigravity" /opt/homebrew/bin/agy

echo "Installed agy $VERSION at $INSTALL_DIR (wrapper /opt/homebrew/bin/agy, auto-update disabled, binary uchg-immutable)."
echo "NOTE: never 'brew install --cask antigravity-cli' — it would shadow this pin with the newest version."
echo "NOTE: to upgrade deliberately: chflags nouchg, install the new version, update this script's case, re-pin."
"$INSTALL_DIR/antigravity" --version
