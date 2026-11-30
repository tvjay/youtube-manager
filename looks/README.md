# Overlay looks

Each overlay page has two looks built in. Pick one with the URL:

| Look | Chat overlay | Now Playing overlay |
|---|---|---|
| **Broadcast** (default) — red/white/blue lower third, Anton + Oswald (see `brand/STYLE.md`) | `/overlay/?key=…` | `/overlay/music/?key=…` |
| **Classic** — the original plain dark card (red edge for chat, purple for music) | `/overlay/?key=…&look=classic` | `/overlay/music/?key=…&look=classic` |

The styles live in the overlay pages themselves (`youtube-explorer/overlay/index.html` and
`youtube-explorer/overlay/music/index.html`); the classic look is the `html.classic` block at the end of each `<style>`.

`terminal-green/` holds the retired navy + neon-green "terminal" look (Nov 2026) for reference only; it is not deployed.
