#!/bin/sh
# Creates a self-signed certificate and key for the control room, if there are none yet.
#   make-cert.sh [directory] [extra host name ...]     directory defaults to /etc/youtube-control-room/tls
# Existing files or links are never touched: to use your own certificate, replace fullchain.pem and
# privkey.pem (or link to yours), then run:  nginx -t && systemctl reload nginx
set -eu

DIR=${1:-/etc/youtube-control-room/tls}
[ $# -gt 0 ] && shift
# leave a note where someone looking for the certificate will find it
mkdir -p "$DIR"
cat > "$DIR/README" <<EOF
TLS certificate for the YouTube control room (used by nginx):
  $DIR/fullchain.pem   certificate and any intermediates
  $DIR/privkey.pem     private key
Replace these (files or links), then run:  nginx -t && systemctl reload nginx
Full instructions: /usr/share/doc/youtube-control-room/TLS.md
EOF
chmod 755 "$DIR"; chmod 644 "$DIR/README"

CERT=$DIR/fullchain.pem
KEY=$DIR/privkey.pem

if [ -e "$CERT" ] || [ -L "$CERT" ] || [ -e "$KEY" ] || [ -L "$KEY" ]; then
  if [ ! -e "$CERT" ] || [ ! -e "$KEY" ]; then
    echo "youtube-control-room: $DIR needs both fullchain.pem and privkey.pem; one is missing or a broken link." >&2
  fi
  exit 0
fi

# names and addresses the certificate is valid for
SAN="DNS:localhost,IP:127.0.0.1"
for n in "$(hostname)" "$(hostname -f 2>/dev/null || true)" "$@"; do
  n=$(printf '%s' "$n" | tr 'A-Z' 'a-z')
  case "$n" in ''|*[!a-z0-9.-]*) continue ;; esac
  case ",$SAN," in *",DNS:$n,"*) ;; *) SAN="$SAN,DNS:$n" ;; esac
done
for a in $(hostname -I 2>/dev/null || true); do
  case "$a" in fe80:*) ;; *) SAN="$SAN,IP:$a" ;; esac
done

( umask 077
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
    -subj "/CN=YouTube Control Room" -addext "subjectAltName=$SAN" \
    -addext "basicConstraints=critical,CA:FALSE" -addext "extendedKeyUsage=serverAuth" \
    -keyout "$KEY" -out "$CERT" 2>/dev/null )
chmod 644 "$CERT"
chmod 600 "$KEY"
echo "youtube-control-room: created a self-signed certificate in $DIR ($SAN)"
