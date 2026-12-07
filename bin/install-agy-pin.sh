#!/bin/bash
# Install Google Antigravity CLI 1.5.13 (the version Meridian validates) and pin it.
# Homebrew's cask only carries the newest version, so we install the official
# tarball directly and disable agy's self-updater.
#
# Usage: install-agy-pin.sh [version]   (default: 1.5.13)
set -euo pipefail

VERSION="${1:-1.5.13}"
# Build-number map for official tarball URLs (from homebrew-cask history).
declare -A BUILD=( ["1.5.13"]="5999302598852608" )
SHA256_ARM="1c83e3e888b5410c44a6d8a5467f7eca0d75c4d5551c80076b7da8dc7738bd9c" # 1.5.13 arm64

BUILD_NUM="${BUILD[$VERSION]:-}"
if [[ -z "$BUILD_NUM" ]]; then
  echo "No known build number for $VERSION; add it to the BUILD map (see homebrew-cask git history for Casks/a/antigravity-cli.rb)." >&2
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then FILE_ARCH="arm64"; EXPECTED="$SHA256_ARM"; else FILE_ARCH="x64"; echo "intel sha not recorded; verify manually" >&2; EXPECTED=""; fi

TMP="$(mktemp -d)"
URL="https://storage.googleapis.com/antigravity-public/antigravity-cli/${VERSION}-${BUILD_NUM}/darwin-${ARCH}/cli_mac_${FILE_ARCH}.tar.gz"
curl -fsSL -o "$TMP/agy.tar.gz" "$URL"
if [[ -n "$EXPECTED" ]]; then echo "$EXPECTED  $TMP/agy.tar.gz" | shasum -a 256 -c -; fi

INSTALL_DIR="/opt/homebrew/lib/antigravity-cli/${VERSION}"
mkdir -p "$INSTALL_DIR"
tar -xzf "$TMP/agy.tar.gz" -C "$TMP"
install -m 755 "$TMP/antigravity" "$INSTALL_DIR/antigravity"

cat > /opt/homebrew/bin/agy <<EOF
#!/bin/bash
export AGY_CLI_DISABLE_AUTO_UPDATE=true
exec ${INSTALL_DIR}/antigravity "\$@"
EOF
chmod 755 /opt/homebrew/bin/agy

echo "Installed agy $VERSION at $INSTALL_DIR (wrapper /opt/homebrew/bin/agy, auto-update disabled)."
echo "NOTE: never 'brew install --cask antigravity-cli' — it would shadow this pin with the newest version."
"$INSTALL_DIR/antigravity" --version
