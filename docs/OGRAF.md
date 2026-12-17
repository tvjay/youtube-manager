# OGraf graphics

The control room can show graphics made in the [OGraf](https://ograf.ebu.io) format (for example from OGraf Studio).

1. Open **Graphics** in the control room and drop in a package (`.ograf.zip`, up to 50 MB). Uploading a package with the same id replaces it.
2. Fill in the graphic's fields (they come from the manifest's `schema`) and press **Play**. **Update** changes the fields while it is on air,
   **Next step** moves a graphic with several steps on, **Stop** plays its out animation and takes it off.
3. Add `https://<server>/overlay/ograf/` to the keyer or OBS as a 1920 × 1080 browser source. Everything on air shows on that page, in layers
   (`v_layer` in the manifest). `?only=a,b` and `?skip=a,b` split graphics between several browser sources.

Each graphic runs in its own sandboxed frame (no origin, no cookies), so it cannot reach the control room. It can still load
things from the internet. Only upload graphics you trust.

## API

Same key rules as the other overlays (`X-Control-Key` header, or a signed-in browser). Calls answer with what is on air.

| Call | What it does |
| --- | --- |
| `GET /overlay/api/ograf/library` | Graphics in the library (with their fields) and the ones on air |
| `POST /overlay/api/ograf/play` `{"id": "x", "data": {...}}` | Put on air. Missing fields get the manifest defaults. Already on air: changes the fields. `"step": 2` starts at that step. `?data.title=Sam` works too |
| `POST /overlay/api/ograf/update` `{"id": "x", "data": {...}}` | Change fields of a graphic on air |
| `POST /overlay/api/ograf/next` / `step` `{"id": "x", "step": 1}` | Next step / go to step (1 is the first) |
| `POST /overlay/api/ograf/stop` `{"id": "x"}` | Take off air |
| `POST /overlay/api/ograf/clear` | Take everything off air |
| `POST /overlay/api/ograf/upload` (zip as body) | Add or replace a package |
| `DELETE /overlay/api/ograf/graphic/<id>` | Remove from the library |

Packages are kept in `/var/lib/overlay-relay/ograf/`. What is on air is not kept across a server restart.
Not supported yet: custom actions, non-realtime rendering, zip64 or encrypted packages, and several graphics in one package.
