// Control-room server for youtube.lan (sign-in callback on youtube.303north.com, the public name Google accepts)
//
//  /auth/*        Google sign-in (OAuth web-server flow). The server keeps the channel's
//                 refresh token, so the control room never has to re-sign-in mid-show.
//                 Anyone who signs in with a Google account that manages the connected
//                 channel gets a 30-day session cookie.
//  /api/yt/*      Proxy to the YouTube Data API v3, using the channel's token.
//  /api/yta/*     Proxy to the YouTube Analytics API v2.
//  /overlay/api/* Chat overlay relay (Server-Sent Events to OBS/vMix/keyer pages).
//  /overlay/api/music/*  Music library + shared player for the Now Playing overlay.
//
// No dependencies (Node 20+). Listens on 127.0.0.1 only; nginx terminates TLS.
//
// Env (/etc/overlay-relay.env):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   OAuth "Web application" client
//   PUBLIC_URL     the control room's address, default https://youtube.lan
//   CALLBACK_URL   public name Google sends sign-ins back to (redirect URI = CALLBACK_URL/auth/callback); default PUBLIC_URL
//   OVERLAY_KEY    view-only key for overlay pages (required)
//   CONTROL_KEY    optional: lets scripts change the overlay without signing in
//   PORT           default 3100

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');

const PORT = +process.env.PORT || 3100;
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://youtube.lan').replace(/\/$/, '');
// Google only accepts sign-in callbacks on a public domain, so the callback can live on a different
// name (CALLBACK_URL, e.g. https://youtube.303north.com) and hand the session over to PUBLIC_URL.
const CALLBACK_URL = (process.env.CALLBACK_URL || PUBLIC_URL).replace(/\/$/, '');
const REDIRECT_URI = CALLBACK_URL + '/auth/callback';
const OUR_ORIGINS = [...new Set([PUBLIC_URL, CALLBACK_URL])];
const hostOf = u => new URL(u).host;
const OVERLAY_KEY = process.env.OVERLAY_KEY || '';
const CONTROL_KEY = process.env.CONTROL_KEY || '';
const STATE_DIR = process.env.STATE_DIRECTORY || '/var/lib/overlay-relay';
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const SESSION_MS = 30 * 864e5;
const SCOPES = ['openid', 'email',
  'https://www.googleapis.com/auth/youtube.force-ssl',
  'https://www.googleapis.com/auth/yt-analytics.readonly'];

if (OVERLAY_KEY.length < 16) { console.error('OVERLAY_KEY must be set (16+ characters).'); process.exit(1); }
if (!CLIENT_ID || !CLIENT_SECRET) console.warn('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set — sign-in is disabled until they are.');

// ---------------------------------------------------------------- state
// channel: { id, title, thumb, refreshToken, connectedBy, connectedAt, lastRefresh, broken }
// sessions: { [sid]: { email, channelId, expires } }
let state = { channel: null, sessions: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
function save() {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}
function pruneSessions() {
  const now = Date.now(); let changed = false;
  for (const [sid, s] of Object.entries(state.sessions)) if (s.expires < now) { delete state.sessions[sid]; changed = true; }
  if (changed) save();
}
pruneSessions(); setInterval(pruneSessions, 3600e3);

// ---------------------------------------------------------------- helpers
const rand = n => crypto.randomBytes(n).toString('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
const cookie = (name, value, opts) => `${name}=${encodeURIComponent(value)}; Path=${opts.path || '/'}; HttpOnly; Secure; SameSite=${opts.sameSite || 'Strict'}${opts.maxAge != null ? '; Max-Age=' + opts.maxAge : ''}`;
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
function page(res, code, title, html) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<body style="margin:0;background:#0d0f12;color:#e7e9ee;font:15px/1.5 system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center">
<div style="max-width:520px;padding:28px;background:#16191e;border:1px solid #262b33;border-radius:12px"><h2 style="margin-top:0">${esc(title)}</h2>${html}
<p><a style="color:#3b82f6" href="/">Back to the control room</a></p></div></body>`);
}
function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function postForm(url, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

// ---------------------------------------------------------------- channel token
let access = { token: null, exp: 0 };
async function channelToken(force) {
  if (!state.channel?.refreshToken) throw Object.assign(new Error('No YouTube channel is connected.'), { code: 'not_connected' });
  if (!force && access.token && access.exp > Date.now() + 60e3) return access.token;
  const r = await postForm('https://oauth2.googleapis.com/token', {
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: state.channel.refreshToken });
  if (r.status !== 200) {
    if (r.body.error === 'invalid_grant') { state.channel.broken = true; save(); }
    throw Object.assign(new Error('Google refused to refresh the channel token: ' + (r.body.error_description || r.body.error || r.status)), { code: 'refresh_failed' });
  }
  access = { token: r.body.access_token, exp: Date.now() + (r.body.expires_in || 3600) * 1000 };
  state.channel.lastRefresh = Date.now(); state.channel.broken = false; save();
  return access.token;
}

// ---------------------------------------------------------------- sessions
function sessionOf(req) {
  const sid = cookies(req).sid; if (!sid) return null;
  const s = state.sessions[sid];
  if (!s || s.expires < Date.now() || !state.channel || s.channelId !== state.channel.id) return null;
  return { sid, ...s };
}
// Cookie-authenticated writes must come from our own pages (CSRF guard on top of SameSite=Strict)
const fromOurSite = req => !req.headers.origin || OUR_ORIGINS.includes(req.headers.origin);
// Sign-ins in progress (state → where to go back to) and sessions waiting to be handed to the other name
const pending = new Map(), handoffs = new Map();
setInterval(() => { const now = Date.now(); for (const m of [pending, handoffs]) for (const [k, v] of m) if (v.expires < now) m.delete(k); }, 60e3);

// ---------------------------------------------------------------- overlay relay
let current = null, seq = 0;
const viewers = new Set();   // every live /events stream (overlay pages, plus the control room's own Music page)
const overlayCount = () => { let n = 0; for (const r of viewers) if (!r.isControl) n++; return n; };   // overlay pages only
const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);
function cleanMsg(m) {
  return { id: str(m.id, 200), author: str(m.author, 100),
    avatar: /^https:\/\/[^\s"'<>]+$/.test(m.avatar || '') ? str(m.avatar, 500) : '',
    text: str(m.text, 600), amount: str(m.amount, 60), tag: str(m.tag, 60),
    member: !!m.member, moderator: !!m.moderator };
}
function broadcastOverlay() {
  seq++;
  const data = `id: ${seq}\nevent: state\ndata: ${JSON.stringify({ seq, message: current })}\n\n`;
  for (const res of viewers) res.write(data);
}
setInterval(() => { for (const res of viewers) res.write(': ping\n\n'); }, 25000);

// ---------------------------------------------------------------- music player
// Songs live in STATE_DIR/music (<id>.audio + <id>.art) with library.json describing them.
// The player state is shared: the control room changes it, every Now Playing overlay page
// follows it (plays the audio and shows the graphic), and the server advances the playlist.
const MUSIC_DIR = path.join(STATE_DIR, 'music');
const LIB_FILE = path.join(MUSIC_DIR, 'library.json');
fs.mkdirSync(MUSIC_DIR, { recursive: true });
const AUDIO_TYPES = { 'audio/mpeg': 1, 'audio/mp3': 1, 'audio/mp4': 1, 'audio/x-m4a': 1, 'audio/aac': 1, 'audio/wav': 1, 'audio/x-wav': 1,
  'audio/wave': 1, 'audio/ogg': 1, 'audio/opus': 1, 'audio/flac': 1, 'audio/x-flac': 1, 'audio/webm': 1 };
const ART_TYPES = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'image/gif': 1 };
const MAX_SONG = 200 * 1024 * 1024, MAX_ART = 5 * 1024 * 1024;
let library = [];
try { library = JSON.parse(fs.readFileSync(LIB_FILE, 'utf8')); } catch {}
function saveLib() { const tmp = LIB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(library)); fs.renameSync(tmp, LIB_FILE); }
const trackById = id => library.find(t => t.id === id);
const audioPath = id => path.join(MUSIC_DIR, id + '.audio');
const artPath = id => path.join(MUSIC_DIR, id + '.art');
const publicTrack = t => t && { id: t.id, title: t.title, artist: t.artist, album: t.album, duration: t.duration, size: t.size,
  type: t.type, art: t.artType ? t.artVer || 1 : 0, addedAt: t.addedAt };

// mode: after a song ends — stop | next (stop at the end of the list) | loop (whole list) | repeat (same song)
// graphic: always (while playing) | intro (first `introSecs` of each song) | off
let player = { trackId: null, playing: false, position: 0, refAt: Date.now(), volume: 0.8, mode: 'next',
  graphic: 'always', introSecs: 10, playId: 0 };
try { player = { ...player, ...JSON.parse(fs.readFileSync(path.join(MUSIC_DIR, 'player.json'), 'utf8')), playing: false }; } catch {}
let endTimer = null;
const posNow = () => player.playing ? player.position + (Date.now() - player.refAt) / 1000 : player.position;

// Only ONE Now Playing page plays the sound, even if several are open (e.g. new + classic look on the
// keyer) — two copies of a song a few ms apart sound hollow/echoey. Pages that can play sound register
// when they connect; the server picks one (new look first, then the longest-open) and the rest stay silent.
// If the chosen page closes, the next one takes over.
const musicPages = new Map();   // pid -> { res, audio, look, since }
function soundPage() {
  let best = null;
  for (const [pid, p] of musicPages) {
    if (!p.audio) continue;
    if (!best || (p.look === 'new' && best.p.look !== 'new') || (p.look === best.p.look && p.since < best.p.since)) best = { pid, p };
  }
  return best?.pid || null;
}
const pagesInfo = () => ({ total: musicPages.size, sound: [...musicPages.values()].filter(p => p.audio).length });
function musicEvent() {
  return `event: music\ndata: ${JSON.stringify({ player, track: publicTrack(trackById(player.trackId)), serverNow: Date.now(),
    audioPage: soundPage(), pages: pagesInfo() })}\n\n`;
}
const sendMusicToAll = () => { const d = musicEvent(); for (const res of viewers) res.write(d); };
function musicChanged() {
  fs.writeFile(path.join(MUSIC_DIR, 'player.json'), JSON.stringify({ ...player, playing: false }), () => {});
  sendMusicToAll();
  // the server, not the overlay pages, decides when a song is over (works with 0 or 5 overlays open)
  clearTimeout(endTimer);
  const t = trackById(player.trackId);
  if (player.playing && t?.duration) endTimer = setTimeout(() => songEnded(player.playId), Math.max(0, (t.duration - posNow()) * 1000) + 400);
}
function songEnded(playId) {
  if (playId !== player.playId || !player.playing) return;   // stale (already moved on)
  const i = library.findIndex(t => t.id === player.trackId);
  if (player.mode === 'repeat') return play(player.trackId);
  if ((player.mode === 'next' || player.mode === 'loop') && library.length) {
    const n = i + 1 < library.length ? library[i + 1] : player.mode === 'loop' ? library[0] : null;
    if (n) return play(n.id);
  }
  Object.assign(player, { playing: false, position: 0, refAt: Date.now() }); player.playId++; musicChanged();
}
function play(id, position = 0) {
  Object.assign(player, { trackId: id, playing: true, position, refAt: Date.now() }); player.playId++; musicChanged();
}
// Streams a whole request body to a file, with a size cap. Resolves with the byte count.
function bodyToFile(req, file, limit) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file); let size = 0, failed = false;
    const fail = e => { if (failed) return; failed = true; out.destroy(); fs.rm(file, { force: true }, () => {}); reject(e); };
    req.on('data', c => { size += c.length; if (size > limit) { fail(Object.assign(new Error('File too large'), { status: 413 })); req.destroy(); } });
    req.on('error', fail); out.on('error', fail);
    req.pipe(out); out.on('finish', () => failed || resolve(size));
  });
}
// Sends a file with Range support (the audio element seeks and streams with Range requests).
function sendFile(req, res, file, type) {
  let st; try { st = fs.statSync(file); } catch { return json(res, 404, { error: 'not found' }); }
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (r && (r[1] || r[2])) {
    let start = r[1] ? +r[1] : Math.max(0, st.size - +r[2]), end = r[1] && r[2] ? Math.min(+r[2], st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    // pipeline (not .pipe) closes the file when the browser cancels mid-download — it does that on every seek/song change
    return pipeline(fs.createReadStream(file, { start, end }), res, () => {});
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  pipeline(fs.createReadStream(file), res, () => {});
}
const cleanMeta = (b, t = {}) => ({
  title: str(b.title ?? t.title, 200).trim() || 'Untitled', artist: str(b.artist ?? t.artist, 200).trim(), album: str(b.album ?? t.album, 200).trim(),
  duration: Number.isFinite(+b.duration) && +b.duration > 0 ? Math.min(+b.duration, 86400) : t.duration || 0 });

async function handleMusic(req, res, url, op, isControl, isViewer) {
  // ---- viewer (overlay key): the audio file and artwork
  let m = /^\/(audio|art)\/([\w-]+)$/.exec(op);
  if (m && ['GET', 'HEAD'].includes(req.method)) {
    if (!isViewer) return json(res, 403, { error: 'bad key' });
    const t = trackById(m[2]);
    if (!t || (m[1] === 'art' && !t.artType)) return json(res, 404, { error: 'not found' });
    return m[1] === 'audio' ? sendFile(req, res, audioPath(t.id), t.type) : sendFile(req, res, artPath(t.id), t.artType);
  }
  if (!isControl) return json(res, 403, { error: 'Sign in to the control room first.' });

  // ---- control (signed in)
  if (req.method === 'GET' && op === '/library')
    return json(res, 200, { tracks: library.map(publicTrack), player, pages: pagesInfo(), serverNow: Date.now() });

  if (req.method === 'POST' && op === '/upload') {
    const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!AUDIO_TYPES[type]) return json(res, 415, { error: 'That file type isn\'t supported. Use MP3, M4A/AAC, WAV, OGG, Opus or FLAC.' });
    const id = rand(9).replace(/[^\w-]/g, 'x');
    let size;
    try { size = await bodyToFile(req, audioPath(id), MAX_SONG); }
    catch (e) { return json(res, e.status || 400, { error: e.status === 413 ? 'Songs can be up to 200 MB.' : 'Upload failed: ' + e.message }); }
    const meta = Object.fromEntries(url.searchParams);
    const t = { id, ...cleanMeta(meta), type: type === 'audio/mp3' ? 'audio/mpeg' : type, size, artType: null, addedAt: Date.now() };
    library.push(t); saveLib();
    console.log(`music: added "${t.title}" (${(size / 1048576).toFixed(1)} MB)`);
    return json(res, 200, { ok: true, track: publicTrack(t) });
  }

  m = /^\/track\/([\w-]+)(\/art)?$/.exec(op);
  if (m) {
    const t = trackById(m[1]);
    if (!t) return json(res, 404, { error: 'That song is no longer in the library.' });
    if (m[2] && req.method === 'PUT') {
      const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!ART_TYPES[type]) return json(res, 415, { error: 'Artwork must be JPEG, PNG, WebP or GIF.' });
      try { await bodyToFile(req, artPath(t.id), MAX_ART); }
      catch (e) { return json(res, e.status || 400, { error: e.status === 413 ? 'Artwork can be up to 5 MB.' : 'Upload failed: ' + e.message }); }
      t.artType = type; t.artVer = (t.artVer || 0) + 1; saveLib();
      if (player.trackId === t.id) musicChanged();
      return json(res, 200, { ok: true, track: publicTrack(t) });
    }
    if (m[2] && req.method === 'DELETE') {
      fs.rm(artPath(t.id), { force: true }, () => {}); t.artType = null; t.artVer = (t.artVer || 0) + 1; saveLib();
      if (player.trackId === t.id) musicChanged();
      return json(res, 200, { ok: true, track: publicTrack(t) });
    }
    if (!m[2] && req.method === 'POST') {
      Object.assign(t, cleanMeta(JSON.parse((await readBody(req, 8192)).toString() || '{}'), t)); saveLib();
      if (player.trackId === t.id) musicChanged();
      return json(res, 200, { ok: true, track: publicTrack(t) });
    }
    if (!m[2] && req.method === 'DELETE') {
      library = library.filter(x => x.id !== t.id); saveLib();
      fs.rm(audioPath(t.id), { force: true }, () => {}); fs.rm(artPath(t.id), { force: true }, () => {});
      if (player.trackId === t.id) { Object.assign(player, { trackId: null, playing: false, position: 0, refAt: Date.now() }); player.playId++; musicChanged(); }
      console.log(`music: deleted "${t.title}"`);
      return json(res, 200, { ok: true });
    }
  }

  if (req.method === 'POST' && op === '/order') {
    const ids = JSON.parse((await readBody(req, 65536)).toString() || '[]');
    if (!Array.isArray(ids)) return json(res, 400, { error: 'bad order' });
    const rank = new Map(ids.map((id, i) => [id, i]));
    library.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9)); saveLib();
    return json(res, 200, { ok: true, tracks: library.map(publicTrack) });
  }

  if (req.method === 'POST' && op === '/control') {
    const b = JSON.parse((await readBody(req, 4096)).toString() || '{}');
    const cur = trackById(player.trackId), i = library.findIndex(t => t.id === player.trackId);
    switch (b.action) {
      case 'play': {
        const id = b.id || player.trackId || library[0]?.id;
        if (!trackById(id)) return json(res, 404, { error: 'Pick a song first.' });
        play(id, Math.max(0, +b.position || 0)); break;
      }
      case 'pause': if (player.playing) { Object.assign(player, { playing: false, position: posNow(), refAt: Date.now() }); musicChanged(); } break;
      case 'resume': if (!cur) return json(res, 400, { error: 'Pick a song first.' });
        if (!player.playing) { Object.assign(player, { playing: true, refAt: Date.now() }); player.playId++; musicChanged(); } break;
      case 'stop': Object.assign(player, { playing: false, position: 0, refAt: Date.now() }); player.playId++; musicChanged(); break;
      case 'next': case 'prev': {
        if (!library.length) return json(res, 400, { error: 'The library is empty.' });
        if (b.action === 'prev' && posNow() > 3 && cur) { play(cur.id); break; }   // like a CD player: back to the start first
        const j = b.action === 'next' ? (i + 1) % library.length : (i - 1 + library.length) % library.length;
        play(library[i < 0 ? 0 : j].id); break;
      }
      case 'seek': if (!cur) return json(res, 400, { error: 'Pick a song first.' });
        Object.assign(player, { position: Math.min(Math.max(0, +b.position || 0), cur.duration || 1e9), refAt: Date.now() }); player.playId++; musicChanged(); break;
      case 'settings':
        if (b.volume != null) player.volume = Math.min(1, Math.max(0, +b.volume || 0));
        if (['stop', 'next', 'loop', 'repeat'].includes(b.mode)) player.mode = b.mode;
        if (['always', 'intro', 'off'].includes(b.graphic)) player.graphic = b.graphic;
        if (b.introSecs != null) player.introSecs = Math.min(600, Math.max(3, Math.round(+b.introSecs) || 10));
        musicChanged(); break;
      default: return json(res, 400, { error: 'unknown action' });
    }
    return json(res, 200, { ok: true, player, pages: pagesInfo(), viewers: overlayCount(), serverNow: Date.now() });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- routes
async function handle(req, res) {
  const url = new URL(req.url, PUBLIC_URL);
  const p = url.pathname;

  // ---------- auth
  if (p === '/auth/login' && req.method === 'GET') {
    if (!CLIENT_ID || !CLIENT_SECRET) return page(res, 503, 'Sign-in isn\'t set up yet',
      '<p>The server needs <code>GOOGLE_CLIENT_SECRET</code> in <code>/etc/overlay-relay.env</code>. See the setup notes.</p>');
    const st = rand(24);
    let ret = url.searchParams.get('return') || '/';
    if (!ret.startsWith('/') || ret.startsWith('//')) ret = '/';
    const reconnect = url.searchParams.get('reconnect') === '1' || !state.channel || state.channel.broken;
    // remember which of our names the sign-in started on, so the session ends up there
    const home = OUR_ORIGINS.find(o => hostOf(o) === req.headers.host) || PUBLIC_URL;
    pending.set(st, { ret, reconnect, home, expires: Date.now() + 600e3 });
    const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code',
      scope: SCOPES.join(' '), access_type: 'offline', include_granted_scopes: 'true', state: st,
      prompt: reconnect ? 'consent select_account' : 'select_account' });
    res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q });
    return res.end();
  }

  // Second half of a sign-in that came back on the other name: turns the one-time code into the session cookie
  if (p === '/auth/finish' && req.method === 'GET') {
    const h = handoffs.get(url.searchParams.get('h') || '');
    if (h) handoffs.delete(url.searchParams.get('h'));
    if (!h || h.expires < Date.now()) return page(res, 400, 'Sign-in expired', '<p>Please start the sign-in again.</p>');
    res.writeHead(302, { Location: h.ret || '/', 'Set-Cookie': [cookie('sid', h.sid, { maxAge: SESSION_MS / 1000 })] });
    return res.end();
  }

  if (p === '/auth/callback' && req.method === 'GET') {
    const st = url.searchParams.get('state') || '', saved = pending.get(st) || {};
    pending.delete(st);
    const clear = cookie('oauth', '', { path: '/auth', sameSite: 'Lax', maxAge: 0 });   // clears the cookie older versions set
    if (url.searchParams.get('error')) return page(res, 400, 'Sign-in cancelled', `<p>Google said: ${esc(url.searchParams.get('error'))}</p>`);
    if (!saved.ret || saved.expires < Date.now()) return page(res, 400, 'Sign-in expired', '<p>Please start the sign-in again.</p>');
    const tok = await postForm('https://oauth2.googleapis.com/token', { code: url.searchParams.get('code') || '',
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' });
    if (tok.status !== 200) return page(res, 400, 'Sign-in failed', `<p>Google said: ${esc(tok.body.error_description || tok.body.error || tok.status)}</p>`);
    const t = tok.body, granted = (t.scope || '').split(' ');
    if (!SCOPES.slice(2).every(s => granted.includes(s)))
      return page(res, 400, 'More permission needed', '<p>Please sign in again and leave <b>all</b> the YouTube permission boxes ticked — the control room needs them to manage broadcasts and chat.</p><p><a style="color:#3b82f6" href="/auth/login?reconnect=1">Sign in again</a></p>');
    let email = '';
    try { email = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString()).email || ''; } catch {}  // came straight from Google over TLS
    const ch = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: 'Bearer ' + t.access_token } })
      .then(r => r.json()).catch(() => ({}));
    const c = ch.items?.[0];
    if (!c) return page(res, 403, 'No YouTube channel on that account', `<p>${esc(email)} doesn't have a YouTube channel. Sign in again and pick the account — or Brand Account — that owns your channel.</p><p><a style="color:#3b82f6" href="/auth/login">Sign in again</a></p>`);

    if (!state.channel || state.channel.broken || (saved.reconnect && state.channel.id === c.id)) {
      if (state.channel && !state.channel.broken && state.channel.id !== c.id)
        return page(res, 403, 'Different channel', `<p>This control room is connected to <b>${esc(state.channel.title)}</b>. You signed in as <b>${esc(c.snippet.title)}</b>.</p>`);
      const refreshToken = t.refresh_token || (state.channel?.id === c.id ? state.channel.refreshToken : null);
      if (!refreshToken) { res.writeHead(302, { Location: saved.home + '/auth/login?reconnect=1', 'Set-Cookie': [clear] }); return res.end(); }
      state.channel = { id: c.id, title: c.snippet.title, thumb: c.snippet.thumbnails?.default?.url || '', refreshToken,
        connectedBy: email, connectedAt: Date.now(), lastRefresh: Date.now(), broken: false };
      access = { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 };
    } else if (state.channel.id !== c.id) {
      return page(res, 403, 'Not allowed', `<p>This control room manages <b>${esc(state.channel.title)}</b>, and <b>${esc(email)}</b> signed in as <b>${esc(c.snippet.title)}</b>.</p><p>Sign in with an account that manages ${esc(state.channel.title)}.</p><p><a style="color:#3b82f6" href="/auth/login">Sign in again</a></p>`);
    }
    const sid = rand(32);
    state.sessions[sid] = { email, channelId: c.id, expires: Date.now() + SESSION_MS };
    save();
    console.log(`sign-in: ${email} (${c.snippet.title})`);
    if (hostOf(saved.home) !== req.headers.host) {
      // the sign-in started on the other name: hand the session over with a one-time code (good for 60 s)
      const h = rand(32); handoffs.set(h, { sid, ret: saved.ret, expires: Date.now() + 60e3 });
      res.writeHead(302, { Location: saved.home + '/auth/finish?h=' + h, 'Set-Cookie': [clear] });
      return res.end();
    }
    res.writeHead(302, { Location: saved.ret || '/', 'Set-Cookie': [clear, cookie('sid', sid, { maxAge: SESSION_MS / 1000 })] });
    return res.end();
  }

  if (p === '/auth/me' && req.method === 'GET') {
    const s = sessionOf(req);
    if (!s) return json(res, 401, { signedIn: false, channelConnected: !!state.channel, configured: !!(CLIENT_ID && CLIENT_SECRET) });
    const c = state.channel;
    return json(res, 200, { signedIn: true, email: s.email, expires: s.expires,
      channel: { id: c.id, title: c.title, thumb: c.thumb, connectedBy: c.connectedBy, connectedAt: c.connectedAt, lastRefresh: c.lastRefresh, broken: !!c.broken } });
  }

  if (p === '/auth/logout' && req.method === 'POST') {
    const s = sessionOf(req);
    if (s && fromOurSite(req)) { delete state.sessions[s.sid]; save(); }
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookie('sid', '', { maxAge: 0 }) });
  }

  if (p === '/auth/disconnect' && req.method === 'POST') {
    const s = sessionOf(req);
    if (!s || !fromOurSite(req)) return json(res, 401, { error: 'Sign in first.' });
    const rt = state.channel?.refreshToken;
    if (rt) await postForm('https://oauth2.googleapis.com/revoke', { token: rt }).catch(() => {});
    state.channel = null; state.sessions = {}; access = { token: null, exp: 0 }; save();
    console.log(`channel disconnected by ${s.email}`);
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookie('sid', '', { maxAge: 0 }) });
  }

  // ---------- YouTube API proxy
  //   /api/yt/*  → YouTube Data API     /api/yta/* → YouTube Analytics     /api/ytu/* → YouTube uploads (thumbnails)
  const m = /^\/api\/(yt|yta|ytu)\/([A-Za-z\/]+)$/.exec(p);
  if (m) {
    const s = sessionOf(req);
    if (!s) return json(res, 401, { error: { message: 'Sign in first.', errors: [{ reason: 'signedOut' }] } });
    if (req.method !== 'GET' && !fromOurSite(req)) return json(res, 403, { error: { message: 'Bad origin.' } });
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) return json(res, 405, { error: { message: 'Method not allowed.' } });
    const bases = { yt: 'https://www.googleapis.com/youtube/v3/', yta: 'https://youtubeanalytics.googleapis.com/v2/', ytu: 'https://www.googleapis.com/upload/youtube/v3/' };
    const target = bases[m[1]] + m[2] + url.search;
    const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req, m[1] === 'ytu' ? 2.5 * 1024 * 1024 : 65536) : undefined;
    const type = m[1] === 'ytu' ? (/^image\/(jpeg|png)$/.test(req.headers['content-type'] || '') ? req.headers['content-type'] : null) : 'application/json';
    if (body?.length && !type) return json(res, 415, { error: { message: 'Thumbnails must be JPEG or PNG.' } });
    const call = async force => fetch(target, { method: req.method, body: body?.length ? body : undefined,
      headers: { Authorization: 'Bearer ' + await channelToken(force), ...(body?.length ? { 'Content-Type': type } : {}) } });
    let up;
    try {
      up = await call(false);
      if (up.status === 401) up = await call(true);
    } catch (e) {
      return json(res, 502, { error: { message: e.message, errors: [{ reason: e.code || 'upstream' }] } });
    }
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' });
    return res.end(Buffer.from(await up.arrayBuffer()));
  }

  // ---------- overlay relay
  if (p.startsWith('/overlay/api/')) {
    const op = p.slice('/overlay/api'.length);
    const key = url.searchParams.get('key') || req.headers['x-control-key'] || '';
    const s = sessionOf(req);
    const isControl = (CONTROL_KEY.length >= 16 && same(key, CONTROL_KEY)) || (s && fromOurSite(req));
    const isViewer = isControl || same(key, OVERLAY_KEY);
    if (req.method === 'GET' && op === '/events') {
      if (!isViewer) return json(res, 403, { error: 'bad key' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 2000\nid: ${seq}\nevent: state\ndata: ${JSON.stringify({ seq, message: current })}\n\n`);
      if (url.searchParams.get('role') === 'control') res.isControl = true;   // the control room listening in — not an overlay
      viewers.add(res);
      // a Now Playing page says so (&role=music&pid=…&audio=1&look=new|classic)
      const pid = url.searchParams.get('role') === 'music' ? str(url.searchParams.get('pid'), 40).replace(/[^\w-]/g, '') : '';
      if (pid) {
        musicPages.set(pid, { res, audio: url.searchParams.get('audio') !== '0', look: url.searchParams.get('look') === 'classic' ? 'classic' : 'new',
          since: musicPages.get(pid)?.since || Date.now() });   // a reconnecting page keeps its place
        sendMusicToAll();          // everyone learns who plays the sound now
      } else res.write(musicEvent());
      req.on('close', () => {
        viewers.delete(res);
        if (pid && musicPages.get(pid)?.res === res) { musicPages.delete(pid); sendMusicToAll(); }   // hand the sound to the next page
      });
      return;
    }
    if (op === '/health') return json(res, 200, { ok: true });
    if (op.startsWith('/music/')) return handleMusic(req, res, url, op.slice('/music'.length), isControl, isViewer);
    if (!isControl) return json(res, 403, { error: 'Sign in to the control room first.' });
    if (req.method === 'GET' && op === '/info') return json(res, 200, { ok: true, viewers: overlayCount(), message: current, overlayKey: OVERLAY_KEY });
    if (req.method === 'POST' && op === '/show') {
      const b = await readBody(req, 16384);
      current = { ...cleanMsg(JSON.parse(b.toString() || '{}')), shownAt: Date.now() }; broadcastOverlay();
      return json(res, 200, { ok: true, viewers: overlayCount() });
    }
    if (req.method === 'POST' && op === '/clear') { current = null; broadcastOverlay(); return json(res, 200, { ok: true, viewers: overlayCount() }); }
    return json(res, 404, { error: 'not found' });
  }

  if (p === '/health') return json(res, 200, { ok: true });
  json(res, 404, { error: 'not found' });
}

http.createServer((req, res) => handle(req, res).catch(e => {
  console.error(e);
  if (!res.headersSent) json(res, 500, { error: { message: 'Server error: ' + e.message } }); else res.end();
})).listen(PORT, '127.0.0.1', () => console.log(`control-room server on 127.0.0.1:${PORT} (redirect URI ${REDIRECT_URI})`));
