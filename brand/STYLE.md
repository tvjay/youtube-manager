# "Let's Talk About AI" broadcast look (TV Jay)

Reference: `G:\My Drive\AI Apps\YouTube Thumbnails\ai-livestream-broadcast.html` (+ `.png`), the livestream thumbnail.
On-air graphics match it. (The earlier green "terminal" look is kept for reference in `looks/terminal-green/`.)

- **Palette** (red / white / blue, matching the TV Jay logo):
  - Red `#e10600` — LIVE bug, lower-third tag, accent stripe
  - White `#ffffff` — lower-third text panel
  - Navy `#0b1a3a` — dark text on white; deepest background
  - Light blue `#4db8ff` — the "AI" in the title; right part of the bottom bar
  - Gold `#ffd34d` — kicker ("TONIGHT"); used for Super Chats on the overlays
  - Background: `linear-gradient(160deg, #0b1a3a, #071028, #03060f)` with a soft blue glow `rgba(0,110,255,.55)` and a faint red glow `rgba(220,30,50,.35)`
- **Fonts** (Google Fonts): **Anton** for big headlines; **Oswald** 500/700 for labels and body, uppercase with wide letter-spacing.
- **Style cues:** broadcast/news look. Lower third = red tag block + white text block with an angled right edge (`clip-path`), navy text on white.
  A thin bottom bar split red (left 40%) / light blue (right 60%). Drop shadows, not glows. No green, no grid, no monospace.

Used by: `youtube-explorer/overlay/` (chat) and `youtube-explorer/overlay/music/` (Now Playing). Both also have a classic look (`&look=classic`); see `looks/README.md`.
