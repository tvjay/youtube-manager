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
install -Dm644 "$REPO/overlay-relay/chat-stream.js"        "$PKG/usr/lib/youtube-control-room/chat-stream.js"
install -Dm644 "$REPO/overlay-relay/topic-list.js"         "$PKG/usr/lib/youtube-control-room/topic-list.js"
install -Dm644 "$REPO/overlay-relay/chapter-times.js"      "$PKG/usr/lib/youtube-control-room/chapter-times.js"
install -Dm644 "$REPO/overlay-relay/ograf.js"              "$PKG/usr/lib/youtube-control-room/ograf.js"
install -Dm644 "$REPO/overlay-relay/overlay-looks.js"      "$PKG/usr/lib/youtube-control-room/overlay-looks.js"
install -Dm644 "$REPO/overlay-relay/overlay-relay.service" "$PKG/lib/systemd/system/overlay-relay.service"
mkdir -p "$PKG/usr/share/youtube-control-room/www"
cp -r "$REPO/youtube-explorer/." "$PKG/usr/share/youtube-control-room/www/"
find "$PKG/usr/share/youtube-control-room/www" -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +

# nginx (conffiles: local edits survive upgrades)
install -Dm644 "$REPO/nginx/control-room.conf" "$PKG/etc/nginx/snippets/control-room.conf"
install -Dm644 "$REPO/nginx/control-room-proxy.conf" "$PKG/etc/nginx/snippets/control-room-proxy.conf"
install -Dm644 "$REPO/nginx/youtube.lan"       "$PKG/etc/nginx/sites-available/youtube.lan"

# creates the first (self-signed) certificate at install
install -Dm755 "$REPO/packaging/make-cert.sh" "$PKG/usr/lib/youtube-control-room/make-cert.sh"

# documentation
install -Dm644 "$REPO/docs/TLS.md"      "$PKG/usr/share/doc/youtube-control-room/TLS.md"
install -Dm644 "$REPO/docs/SECURITY.md" "$PKG/usr/share/doc/youtube-control-room/SECURITY.md"
install -Dm644 "$REPO/docs/RUNDOWN.md"  "$PKG/usr/share/doc/youtube-control-room/RUNDOWN.md"
install -Dm644 "$REPO/docs/CHAPTERS.md" "$PKG/usr/share/doc/youtube-control-room/CHAPTERS.md"
install -Dm644 "$REPO/docs/OGRAF.md"    "$PKG/usr/share/doc/youtube-control-room/OGRAF.md"

install -Dm644 "$REPO/packaging/debian/copyright" "$PKG/usr/share/doc/youtube-control-room/copyright"

# control files
mkdir -p "$PKG/DEBIAN"
sed "s/@VERSION@/$VERSION/" "$REPO/packaging/debian/control" > "$PKG/DEBIAN/control"
echo "Installed-Size: $(du -sk "$PKG" --exclude=DEBIAN | cut -f1)" >> "$PKG/DEBIAN/control"
cp "$REPO/packaging/debian/conffiles" "$PKG/DEBIAN/"
for s in postinst prerm postrm; do install -m755 "$REPO/packaging/debian/$s" "$PKG/DEBIAN/$s"; done

mkdir -p "$OUT"
dpkg-deb --root-owner-group -Zxz --build "$PKG" "$OUT/youtube-control-room_${VERSION}_all.deb"
