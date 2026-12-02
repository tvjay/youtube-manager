# Rundown overlay

A numbered list of the show's topics with one of them marked as live. It appears on screen as a browser
source, and a Stream Deck, switcher or script moves through it with web requests.

- **Write the list:** control room, **Rundown** page.
- **On screen:** `https://YOUR-SERVER/overlay/rundown/` (1920×1080, transparent).
- **Options:** `?pos=top-left|top-center|top-right|bottom-left|bottom-center|bottom-right`, `?scale=1.25`, `?max=8`
  (most topics shown at once; a longer list scrolls to keep the live topic in view).

## States

Each topic is `done`, `current` (live) or `upcoming`. Before the show starts nothing is live. After the last
topic, `next` marks everything done and `finished` becomes `true`.

## API

Send the control key in a header. It is `CONTROL_KEY` in `/etc/overlay-relay.env` on the server. Signed-in
control-room browsers need no key.

    KEY=...   # your control key
    API=https://YOUR-SERVER/overlay/api/rundown

| Request | What it does |
|---|---|
| `GET $API` | The rundown: `title`, `visible`, `current` (1-based, 0 = not started), `finished`, and `topics` with `number`, `id`, `text`, `status` |
| `PUT $API` | Replace the list and/or settings: `{"title": "Tonight", "topics": ["Top story", "Weather"], "current": 1, "visible": true}` |
| `POST $API/next` | Next topic (after the last: finished) |
| `POST $API/prev` | Back one topic |
| `POST $API/goto` | `{"topic": 3}` makes topic 3 live; `{"topic": 0}` goes back to the start. `{"id": "abc12"}` also works |
| `POST $API/move` | `{"topic": 4, "to": 2}` moves topic 4 to place 2. The live topic stays live |
| `POST $API/add` | `{"text": "Weather", "at": 2}`; leave out `at` to add at the end |
| `POST $API/remove` | `{"topic": 2}`. Removing the live topic makes the next one live |
| `POST $API/show`, `/hide` | Put the rundown on screen, or take it off |
| `POST $API/reset`, `/clear` | Nothing live yet; or remove every topic |

Examples:

    curl -sk -X POST -H "X-Control-Key: $KEY" $API/next
    curl -sk -X POST -H "X-Control-Key: $KEY" -d '{"topic": 3}' $API/goto
    curl -sk -X PUT  -H "X-Control-Key: $KEY" -d '{"topics": ["Top story", "Weather", "Sports"]}' $API

The details can also go on the address, for tools that cannot send a body: `POST $API/goto?topic=3`.

A topic can be a plain string or an object with `text` (and optionally an `id` to keep when replacing the
list). Up to 30 topics, 120 characters each; titles up to 60. Answers are the new rundown, or
`{"error": "..."}` with status 400 (bad input), 403 (no key), 404 (no such topic or action).

## Notes

- The key must go in a header, not on the address: addresses end up in logs. A tool that can't set headers
  can call a small script that can.
- The overlay page needs no key. Anyone who can reach the server can watch it.
- The list is saved on the server and survives restarts.
