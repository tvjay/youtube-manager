# Chapters overlay

A lower third, in the style of Now Playing, that shows the title of the current chapter. It stays on screen
until it is hidden. A Stream Deck, switcher or script shows, hides and changes chapters with web requests.

- **Write the chapters:** control room, **Chapters** page.
- **On screen:** `https://YOUR-SERVER/overlay/chapters/` (1920×1080, transparent).
- **Options:** `?pos=bottom-left|bottom-center|bottom-right|top-left|top-center|top-right`, `?scale=1.25`,
  `?label=Chapter` (a small label above the title; none by default).

The chapters are a separate list from the [rundown](RUNDOWN.md). They work the same way, with these differences:

- The lower third starts hidden and stays hidden until you show it.
- Showing, hiding and choosing are separate. `next`, `prev` and `goto` **choose** a chapter. If the lower third
  is already up, its title changes; if not, nothing appears. Add `show` to bring it up in the same call.
- The list has no "finished" state: `next` stops at the last chapter, and `prev` before the first one chooses nothing.

## API

Send the control key in a header (`CONTROL_KEY` in `/etc/overlay-relay.env` on the server). Signed-in
control-room browsers need no key.

    KEY=...   # your control key
    API=https://YOUR-SERVER/overlay/api/chapters

| Request | What it does |
|---|---|
| `GET $API` | `title`, `visible` (is the lower third up), `current` (1-based, 0 = none chosen) and `topics` with `number`, `id`, `text` |
| `PUT $API` | Replace the list and/or settings: `{"topics": ["Intro", "Weather"], "current": 1, "visible": true}` |
| `POST $API/show` | Put the lower third on screen. `{"topic": 3}` chooses chapter 3 first; with no topic it shows the chosen chapter, or the first if none is chosen |
| `POST $API/hide` | Take it off screen |
| `POST $API/next`, `/prev` | Choose the next or previous chapter. `?show=true` also brings it up |
| `POST $API/goto` | `{"topic": 3}` chooses chapter 3; `{"topic": 3, "show": true}` also shows it. `{"topic": 0}` chooses nothing. `{"id": "abc12"}` also works |
| `POST $API/move` | `{"topic": 4, "to": 2}`. The chosen chapter stays chosen |
| `POST $API/add` | `{"text": "Weather", "at": 2}`; leave out `at` to add at the end |
| `POST $API/remove` | `{"topic": 2}` |
| `POST $API/clear` | Remove every chapter |

Examples:

    curl -sk -X POST -H "X-Control-Key: $KEY" -d '{"topic": 3}' $API/show
    curl -sk -X POST -H "X-Control-Key: $KEY" "$API/next?show=true"
    curl -sk -X POST -H "X-Control-Key: $KEY" $API/hide

The details can be JSON or `?name=value` on the address, for tools that cannot send a body. Limits, answers and
errors are as for the rundown: up to 30 chapters of 120 characters, answers are the new state, and errors are
`{"error": "..."}` with status 400, 403 or 404. The list is saved on the server and survives restarts.

The key must go in a header, not on the address, because addresses end up in logs.

## Stream times for the YouTube description

The first time a chapter goes on screen, the control room notes how far into the stream it was (not the time
of day). When the stream is over, copy the list into the video description. YouTube turns lines such as
`2:15 Weather` into chapters.

- **What counts:** a chapter is timed when it is first **on screen**: shown with `show`, or chosen with `next`,
  `prev` or `goto` while the lower third is up. Choosing a chapter while the lower third is hidden does not time
  it. Later call-ups of the same chapter change nothing; use `forget` to time it again.
- **Where the stream's start comes from:** YouTube. The server asks for the live broadcast's start time the
  first time a chapter is called up (1 quota unit, at most once every 20 seconds). If no broadcast is live, no
  time is noted and the Chapters page says so. For a stream YouTube doesn't know about, start the clock by hand.
- **A new stream starts a new list:** when a different broadcast is live, the old times are dropped.
- **Description text:** the page shows ready-to-copy lines in time order. YouTube needs a first line at `0:00`,
  so one is added with the text from **First line** (`Intro` by default). It also warns when there are fewer than
  3 chapters or two are under 10 seconds apart.
- **Lining up with viewers:** **Adjust new times by** adds seconds to each new time (negative = earlier), for the
  delay between what you put on screen and what viewers see. **Move all times by** does the same to times
  already noted.

API, under `$API/times` (where `API` ends in `/overlay/api/chapters`):

| Request | What it does |
|---|---|
| `GET $API/times` | `show` (the stream and where its start came from), `marks` (chapters with `time`, `seconds`), `waiting` (not on screen yet), `text` (the description lines), `warnings`, `note` |
| `POST $API/times/set` | `{"topic": 3, "time": "12:34"}` sets a time by hand (also `"seconds": 754` or a `"1:02:03"` form) |
| `POST $API/times/forget` | `{"topic": 3}`: forget its time; it is noted again next time it goes on screen |
| `POST $API/times/shift` | `{"seconds": -5}` moves every time earlier (negative) or later |
| `POST $API/times/clear` | Forget every time |
| `POST $API/times/clock` | Start the clock by hand: `{}` means the stream starts now; `{"now": "12:30"}` means it is at 12:30 right now |
| `POST $API/times/auto` | Go back to using YouTube's start time |
| `POST $API/times` | Settings: `{"intro": "Welcome", "adjust": -5}` |

Times are kept on the server, so they survive restarts.
