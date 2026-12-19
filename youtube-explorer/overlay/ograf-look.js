// Runs OGraf graphics (https://ograf.ebu.io) on an overlay page. Used by the built-in overlays
// (chat, Now Playing, rundown, chapters) when the control room gives them an OGraf graphic as their look.
//
//   new OgrafFrame({ url, layer, id })   one graphic in its own sandboxed frame (no origin, no cookies: it can't reach the
//       .load(data) .play(params) .update(data) .stop() .remove()      control room). Calls run one at a time, in order;
//                                                                       each resolves with an error text or undefined.
//   makeLook(label)   for a built-in overlay:  .set(look) from the server's `look` event (true when a graphic is the look),
//       .active  .show(values)  .hide()   values are the overlay's own values, linked to the graphic's fields as set
//       in the control room
'use strict';

// What runs inside each sandboxed frame: loads the graphic's module and does what the page asks.
const OGRAF_FRAME = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}</style>
<script type="module">
let el = null;
const done = (ref, error) => parent.postMessage({ og: 1, ref, error }, '*');
addEventListener('message', async e => {
  if (e.source !== parent || !e.data) return;
  const { cmd, ref, url, data, params } = e.data;
  try {
    if (cmd === 'load') {
      const Graphic = (await import(url)).default;
      const tag = 'og-' + Math.random().toString(36).slice(2);
      customElements.define(tag, Graphic);
      el = document.createElement(tag);
      document.body.append(el);
      await el.load({ data, renderType: 'realtime', renderCharacteristics: { resolution: { width: 1920, height: 1080 }, frameRate: 25, accessToPublicInternet: true } });
    } else if (!el) throw new Error('the graphic did not load');
    else if (cmd === 'play') await el.playAction(params);
    else if (cmd === 'update') await el.updateAction(params);
    else if (cmd === 'stop') await el.stopAction(params);
    else if (cmd === 'dispose') { await el.dispose?.(); el.remove(); }
    done(ref);
  } catch (err) { done(ref, String(err && err.message || err)); }
});
parent.postMessage({ og: 1, ready: true }, '*');
<\/script>`;

const ografFrames = new Set();
const ografWaiting = new Map();   // ref -> resolve
let ografRef = 1;
addEventListener('message', e => {
  const d = e.data;
  if (!d || d.og !== 1) return;
  if (d.ready) { for (const f of ografFrames) if (f.frame.contentWindow === e.source) f._ready(); return; }
  const w = ografWaiting.get(d.ref); if (w) { ografWaiting.delete(d.ref); w(d.error); }
});

class OgrafFrame {
  constructor({ url, layer = 0, id = '' }) {
    this.url = new URL(url, location.href).href;
    this.frame = document.createElement('iframe');
    this.frame.setAttribute('sandbox', 'allow-scripts');
    this.frame.srcdoc = OGRAF_FRAME;
    this.frame.style.cssText = 'position:absolute;left:0;top:0;width:1920px;height:1080px;border:0;background:transparent;color-scheme:normal;pointer-events:none';
    this.frame.style.zIndex = String(10 + (layer || 0));
    this.frame.style.transformOrigin = '0 0';
    this.fit();
    addEventListener('resize', this._fit = () => this.fit());
    this.label = id;
    this.started = this.loaded = false;
    // calls wait for the frame to start, but not for ever: a frame that never does must not hold up the overlay
    this.chain = new Promise(r => { const t = setTimeout(r, 15000); this._ready = () => { this.started = true; clearTimeout(t); r(); }; });
    ografFrames.add(this);
    document.body.append(this.frame);
  }
  // the graphic is always 1920 × 1080; in a smaller window (a browser tab, not a keyer) it is scaled down to fit
  fit() {
    const k = Math.min(innerWidth / 1920, innerHeight / 1080);
    this.frame.style.transform = k > 0 && Math.abs(k - 1) > 0.001 ? `scale(${k})` : '';
  }
  _ask(cmd, extra, ms) {
    const run = () => new Promise(resolve => {
      if (!this.started) return resolve('the frame did not start');
      if (!this.frame.contentWindow) return resolve('the frame is gone');
      const ref = ografRef++;
      const t = setTimeout(() => { if (ografWaiting.delete(ref)) resolve('timed out'); }, ms);
      ografWaiting.set(ref, err => { clearTimeout(t); resolve(err); });
      this.frame.contentWindow.postMessage({ cmd, ref, ...extra }, '*');
    }).then(err => { if (err) console.error(`OGraf "${this.label}" ${cmd}:`, err); return err; });
    return (this.chain = this.chain.then(run, run));
  }
  load(data) { return this._ask('load', { url: this.url, data }, 15000).then(err => { this.loaded = !err; return err; }); }
  play(params = { delta: 1 }) { return this._ask('play', { params }, 60000); }
  update(data) { return this._ask('update', { params: { data } }, 15000); }
  stop() { return this._ask('stop', { params: {} }, 30000); }
  // after whatever is queued: let the graphic clean up after itself, then take the frame away
  remove() {
    if (this.loaded) this._ask('dispose', {}, 2000);
    const go = () => { ografFrames.delete(this); removeEventListener('resize', this._fit); this.frame.remove(); };
    return (this.chain = this.chain.then(go, go));
  }
}

// ---- a built-in overlay that uses a graphic as its look

// One field's value from the overlay's values: a value by name, or text with {name} in it. The result is made the
// type the graphic's field asks for. undefined = leave the graphic's default.
function ografFieldValue(link, type, values) {
  let v;
  if (link.source) v = values[link.source];
  else if (typeof link.text === 'string') v = link.text.replace(/\{(\w+)\}/g, (_, k) => values[k] == null ? '' : typeof values[k] === 'object' ? JSON.stringify(values[k]) : String(values[k]));
  else return undefined;
  switch (type) {
    case 'number': case 'integer': { if (v === '' || v == null) return undefined; const n = +v; return Number.isFinite(n) ? (type === 'integer' ? Math.round(n) : n) : undefined; }
    case 'boolean': return v === 'false' || v === '0' ? false : !!v;
    case 'array': return Array.isArray(v) ? v : v == null || v === '' ? [] : [v];
    case 'object': return v && typeof v === 'object' ? v : undefined;
    default: return v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
}
// the fields that only follow values which change all the time (e.g. time played): they never make a graphic replay
function ografStableData(look, values, ticking) {
  const t = new Set(ticking || []), out = {};
  for (const [k, link] of Object.entries(look.fields || {})) {
    const uses = link.source ? [link.source] : typeof link.text === 'string' ? [...link.text.matchAll(/\{(\w+)\}/g)].map(m => m[1]) : [];
    if (uses.some(u => t.has(u))) continue;
    const v = ografFieldValue(link, look.types?.[k] || 'string', values);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
function ografData(look, values) {
  const out = {};
  for (const [k, link] of Object.entries(look.fields || {})) {
    const v = ografFieldValue(link, look.types?.[k] || 'string', values);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function makeLook(label) {
  let look = null, frame = null, shownKey = null, stableKey = null, order = Promise.resolve();
  const later = fn => (order = order.then(fn, fn));   // shows, changes and hides happen in the order they were asked for
  const api = {
    get active() { return !!look; },
    // true when the look changed (the page then draws again, as the classic card or the graphic)
    set(v) {
      const next = v && v.look || null;
      if ((next && next.rev) === (look && look.rev)) return false;
      api.hide();
      look = next;
      return true;
    },
    // ticking: names of values that change all the time; they update the graphic in place and never make it replay
    show(values, ticking) {
      if (!look) return;
      const data = ografData(look, values), key = JSON.stringify(data), l = look;
      if (frame && key === shownKey) return;
      const stable = JSON.stringify(ografStableData(l, values, ticking));
      const same = stable === stableKey;
      shownKey = key; stableKey = stable;
      if (frame && (l.change !== 'replay' || same)) {
        // one update waits at a time and sends the newest data, so a slow graphic skips values instead of falling behind
        const f = frame; f.next = data;
        if (!f.queued) { f.queued = true; later(() => { f.queued = false; return f.update(f.next); }); }
        return;
      }
      const old = frame;
      const f = frame = new OgrafFrame({ url: l.url, layer: l.layer, id: label + ' · ' + l.id });
      later(async () => {
        if (old) { if (old.loaded) await old.stop(); old.remove(); }
        if (frame !== f) return;   // replaced or hidden while it waited its turn; whoever did that removes it
        if (!await f.load(data)) await f.play();
      });
    },
    hide() {
      shownKey = null; stableKey = null;
      if (!frame) return;
      const f = frame; frame = null;
      later(async () => { if (f.loaded) await f.stop(); f.remove(); });
    },
  };
  return api;
}
