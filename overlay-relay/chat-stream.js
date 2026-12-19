// Live chat over YouTube's liveChatMessages.streamList: ONE upstream stream per chat, shared by every
// control-room browser that is watching it.
//
// YouTube closes each connection after about 10 seconds (and charges about 5 quota units for it), so this
// reconnects from the last page token. Recent messages are kept, so a reload or a second operator costs nothing.
// The stream runs only while someone is watching.
'use strict';

const UNITS_PER_CONNECTION = 5, KEEP = 2000, MAX_CHATS = 4, MAX_FAILURES = 3;
const URL_BASE = 'https://www.googleapis.com/youtube/v3/liveChat/messages/stream';

// Pulls complete JSON objects out of text arriving in pieces (YouTube sends them inside a JSON array).
function objectReader(onObject) {
  let buf = '', depth = 0, inString = false, escaped = false, start = -1, i = 0;
  return text => {
    buf += text;
    for (; i < buf.length; i++) {
      const ch = buf[i];
      if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; continue; }
      if (ch === '"' && depth) inString = true;
      else if (ch === '{') { if (!depth++) start = i; }
      else if (ch === '}' && depth && !--depth) {
        const piece = buf.slice(start, i + 1);
        buf = buf.slice(i + 1); i = -1;
        onObject(JSON.parse(piece));
      }
    }
    if (!depth) { buf = ''; i = 0; }
  };
}

module.exports = function chatStreams({ token, env = process.env }) {
  const enabled = env.CHAT_STREAM !== 'off';
  // never reconnect faster than this, whatever YouTube does
  const MIN_GAP = +(env.CHAT_STREAM_MIN_GAP_MS || 5000);
  // optional rest between connections: saves quota, delivers messages later
  const PAUSE = (+env.CHAT_STREAM_PAUSE_SECONDS || 0) * 1000;
  // how long a stream keeps running after the last viewer leaves (covers a page reload)
  const IDLE = +(env.CHAT_STREAM_IDLE_MS || 20000);
  const FORGET = 6 * 3600e3;
  const chats = new Map();   // liveChatId -> chat

  const event = (name, data, id) => `${id == null ? '' : 'id: ' + id + '\n'}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const status = c => ({ state: c.state, ready: c.ready, units: c.units, error: c.error });
  function send(c, text) {
    for (const v of c.viewers) {
      if (v.res.writableLength > 4e6) v.res.destroy();   // stuck reader: drop it, the page reconnects
      else v.res.write(text);
    }
  }
  function setState(c, state, error = '') {
    c.state = state; c.error = error; send(c, event('status', status(c)));
    if (state !== 'streaming') console.log(`chat stream ${state}${error ? ': ' + error : ''} (${c.units} units)`);
  }

  function take(c, o) {
    if (o.error) throw Object.assign(new Error(o.error.message || 'stream error'), { status: o.error.code, reason: o.error.errors?.[0]?.reason });
    if (o.nextPageToken) c.pageToken = o.nextPageToken;
    const fresh = (o.items || []).filter(m => m.id && !c.ids.has(m.id));
    for (const m of fresh) { c.ids.add(m.id); c.messages.push(m); }
    c.total += fresh.length;   // numbers the messages; sent as the event id so a reconnect can ask for only what it missed
    if (c.messages.length > KEEP) for (const m of c.messages.splice(0, c.messages.length - KEEP)) c.ids.delete(m.id);
    if (fresh.length) send(c, event('messages', { items: fresh }, c.total));
    if (!c.ready) { c.ready = true; send(c, event('status', status(c))); }
    if (o.offlineAt || fresh.some(m => m.snippet?.type === 'chatEndedEvent')) c.over = true;
  }

  async function connection(c, signal) {
    const q = new URLSearchParams({ liveChatId: c.id, part: 'snippet,authorDetails' });
    if (c.pageToken) q.set('pageToken', c.pageToken);
    const open = async force => fetch(`${URL_BASE}?${q}`, { headers: { Authorization: 'Bearer ' + await token(force) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) });
    c.units += UNITS_PER_CONNECTION;
    let r = await open(false);
    if (r.status === 401) { r.body?.cancel().catch(() => {}); r = await open(true); }
    if (!r.ok) {
      const body = await r.json().catch(() => ({})), e = (Array.isArray(body) ? body[0] : body).error || {};
      throw Object.assign(new Error(e.message || 'HTTP ' + r.status), { status: r.status, reason: e.errors?.[0]?.reason });
    }
    send(c, event('status', status(c)));   // keeps each viewer's quota count current
    const read = objectReader(o => take(c, o)), decoder = new TextDecoder();
    for await (const chunk of r.body) read(decoder.decode(chunk, { stream: true }));
  }

  const sleep = (ms, signal) => new Promise(resolve => {
    const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms); signal.addEventListener('abort', done);
  });

  async function run(c) {
    const stop = c.running = new AbortController(), { signal } = stop;
    let failures = 0;
    c.over = false; setState(c, 'streaming');
    while (!signal.aborted) {
      const started = Date.now();
      try {
        await connection(c, signal);
        failures = 0;
        if (c.over) { setState(c, 'ended'); break; }
      } catch (e) {
        if (signal.aborted) break;
        const why = e.reason || '';
        if (/liveChatEnded|liveChatNotFound|liveChatDisabled/.test(why) || e.status === 404) { setState(c, 'ended'); break; }
        if (/quotaExceeded|dailyLimitExceeded/.test(why)) { setState(c, 'quota', e.message); break; }
        if (/pageToken/i.test(why) && c.pageToken) c.pageToken = null;     // stale token: start from recent history
        if (++failures >= MAX_FAILURES) { setState(c, 'failed', e.message); break; }
        console.warn(`chat stream retry ${failures}: ${why || e.message}`);
      }
      await sleep(Math.max(MIN_GAP - (Date.now() - started), PAUSE, failures * MIN_GAP), signal);
    }
    if (c.running === stop) c.running = null;
  }

  function halt(c) { c.running?.abort(); c.running = null; }
  function drop(c) { halt(c); clearTimeout(c.timer); for (const v of c.viewers) v.res.end(); c.viewers.clear(); chats.delete(c.id); }

  // Adds a browser to a chat. `alive()` says whether its sign-in still stands.
  function watch(res, id, alive) {
    let c = chats.get(id);
    if (!c) {
      // make room by forgetting a chat nobody is watching
      if (chats.size >= MAX_CHATS) { const spare = [...chats.values()].find(x => !x.viewers.size); if (!spare) return false; drop(spare); }
      c = { id, viewers: new Set(), messages: [], total: 0, ids: new Set(), pageToken: null, units: 0, state: 'idle', error: '', ready: false, running: null, timer: null };
      chats.set(id, c);
    }
    clearTimeout(c.timer);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n' + event('hello', { units: c.units }));
    // a reconnecting browser says how far it got (Last-Event-ID); it gets only the newer messages
    const lastId = Number.parseInt(res.req?.headers['last-event-id'], 10), missed = c.total - lastId;
    const replay = lastId >= 0 && missed >= 0 && missed <= c.messages.length ? c.messages.slice(c.messages.length - missed) : c.messages;
    if (replay.length) res.write(event('messages', { items: replay }, c.total));
    const viewer = { res, alive };
    c.viewers.add(viewer);
    res.on('close', () => {
      c.viewers.delete(viewer);
      if (c.viewers.size || chats.get(id) !== c) return;
      clearTimeout(c.timer);
      c.timer = setTimeout(() => {           // nobody watching: stop using quota, keep the messages a while
        halt(c); if (c.state === 'streaming') c.state = 'idle';   // an ended chat stays ended
        c.timer = setTimeout(() => drop(c), FORGET); c.timer.unref();
      }, IDLE);
    });
    // an ended chat stays ended; anything else that isn't running starts (again)
    if (!c.running && c.state !== 'ended') run(c);
    else res.write(event('status', status(c)));
    return true;
  }

  setInterval(() => {
    for (const c of chats.values()) for (const v of c.viewers) { if (v.alive()) v.res.write(': ping\n\n'); else v.res.end(); }
  }, +(env.CHAT_STREAM_PING_MS || 25000)).unref();

  return { enabled, watch, stopAll: () => { for (const c of [...chats.values()]) drop(c); } };
};
