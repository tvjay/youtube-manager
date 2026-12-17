# YouTube control room

A web control room for a YouTube channel: live chat, stream health, music and browser-source overlays.

## Install

    packaging/build-deb.sh
    apt install ./dist/youtube-control-room_<version>_all.deb

Settings are in `/etc/overlay-relay.env`.

## TLS certificate

The certificate and key are in `/etc/youtube-control-room/tls/` (`fullchain.pem`, `privkey.pem`).
To update them, see [docs/TLS.md](docs/TLS.md).

## More

- [Rundown overlay and API](docs/RUNDOWN.md)
- [Chapters overlay and API](docs/CHAPTERS.md)
- [OGraf graphics: upload, play, API](docs/OGRAF.md)
- [Security settings and incident steps](docs/SECURITY.md)
- Tests: `node --test test/`

## License

GNU General Public License version 3. See [LICENSE](LICENSE).
