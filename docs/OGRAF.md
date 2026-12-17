# OGraf graphics

The control room can show graphics made in the [OGraf](https://ograf.ebu.io) format (for example from OGraf Studio), as the look of
its own overlays (chat, Now Playing, rundown, chapters). There is no separate OGraf overlay: each overlay uses its graphic itself.

1. Open **Graphics** in the control room and drop in a package (`.ograf.zip`, up to 50 MB). Uploading a package with the same id replaces it.
2. On the **Overlays** page press **Change look** under an overlay and choose the graphic (see below).

Each graphic runs in its own sandboxed frame (no origin, no cookies), so it cannot reach the control room. It can still load
things from the internet. Only upload graphics you trust.

## API

Same key rules as the other overlays (`X-Control-Key` header, or a signed-in browser).

| Call | What it does |
| --- | --- |
| `GET /overlay/api/ograf/library` | Graphics in the library (with their fields) |
| `POST /overlay/api/ograf/upload` (zip as body) | Add or replace a package |
| `DELETE /overlay/api/ograf/graphic/<id>` | Remove from the library (overlays using it go back to the classic card) |

Packages are kept in `/var/lib/overlay-relay/ograf/`.
Not supported yet: custom actions, non-realtime rendering, zip64 or encrypted packages, and several graphics in one package.

## Your own look for the built-in overlays

The chat, Now Playing, rundown and chapters overlays can each use an OGraf graphic instead of their classic card.
On the **Overlays** page press **Change look** under the overlay, choose a graphic from the library (or upload one there),
and link each of the graphic's fields to one of the overlay's values — or to text you type, where `{name}` puts a value in
(e.g. `Chapter {number} of {count}`). Fields you don't link keep the graphic's own value. The control room guesses the
links from the field names; check them before saving.

The overlay keeps its address, so the keyer needs no change. It brings the graphic on and takes it off exactly as it would
its card (a chat message clicked, a song playing, a chapter shown…). When what's on screen changes, the graphic either
changes in place (`update`) or goes off and comes on again (`replay`). URL options for position and size don't apply.

| Overlay | Values |
| --- | --- |
| `chat` | author, text, avatar (picture address), amount, tag, kind (chat / superchat / member), member, moderator |
| `music` | title, artist, album, art (picture address), duration, position, percent (the last two change every second) |
| `rundown` | title, currentText, nextText, current, count, finished, topics (list of text), items (list of { number, text, status }) |
| `chapters` | title, number, count, nextText, label (the `?label=` option) |

API: `GET /overlay/api/ograf/looks`, `PUT /overlay/api/ograf/looks/<overlay>` `{"graphic": "x", "fields": {"title": {"source": "author"}, "sub": {"text": "From {author}"}}, "change": "replay"}`,
`DELETE /overlay/api/ograf/looks/<overlay>` (back to the classic card). Uploading a new version of the graphic reloads it on
the overlays; deleting it puts them back to the classic card. Looks are kept in `/var/lib/overlay-relay/looks.json`.
