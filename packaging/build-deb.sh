#!/bin/sh
# Builds youtube-control-room_<version>_all.deb from this repo. Run on Debian/Ubuntu (needs dpkg-deb).
#   packaging/build-deb.sh [version]     version defaults to the latest git tag (v0.1.0 -> 0.1.0)
# Install:  apt install ./youtube-control-room_<version>_all.deb
set -eu

REPO=$(cd "$(dirname "$0")/.." && pwd)
VERSION=${1:-$(git -C "$REPO" describe --tags --always 2>/dev/null | sed 's/^v//; s/-\([0-9]*\)-g/+\1.g/')}
[ -n "$VERSION" ] || { echo "no version: pass one or tag the repo" >&2; exit 1; }

OUT=${OUT:-$REPO/dist}
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
PKG=$STAGE/youtube-control-room

# app files
install -Dm644 "$REPO/overlay-relay/server.js"            "$PKG/usr/lib/youtube-control-room/server.js"
install -Dm644 "$REPO/overlay-relay/overlay-relay.service" "$PKG/lib/systemd/system/overlay-relay.service"
mkdir -p "$PKG/usr/share/youtube-control-room/www"
cp -r "$REPO/youtube-explorer/." "$PKG/usr/share/youtube-control-room/www/"
find "$PKG/usr/share/youtube-control-room/www" -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +

# nginx (conffiles: local edits survive upgrades)
install -Dm644 "$REPO/nginx/control-room.conf" "$PKG/etc/nginx/snippets/control-room.conf"
install -Dm644 "$REPO/nginx/youtube.lan"       "$PKG/etc/nginx/sites-available/youtube.lan"

# CA certificate keyers need to trust, for reference
install -Dm644 "$REPO/certs/303north-ca.crt" "$PKG/usr/share/youtube-control-room/303north-ca.crt"

# control files
mkdir -p "$PKG/DEBIAN"
sed "s/@VERSION@/$VERSION/" "$REPO/packaging/debian/control" > "$PKG/DEBIAN/control"
echo "Installed-Size: $(du -sk "$PKG" --exclude=DEBIAN | cut -f1)" >> "$PKG/DEBIAN/control"
cp "$REPO/packaging/debian/conffiles" "$PKG/DEBIAN/"
for s in postinst prerm postrm; do install -m755 "$REPO/packaging/debian/$s" "$PKG/DEBIAN/$s"; done

mkdir -p "$OUT"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT/youtube-control-room_${VERSION}_all.deb"
