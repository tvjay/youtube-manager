// Control-room server for youtube.lan (sign-in callback on youtube.303north.com, the public name Google accepts)
//
//  /auth/*        Google sign-in (OAuth web-server flow). The server keeps the channel's
//                 refresh token, so the control room never has to re-sign-in mid-show.
//                 Anyone who signs in with a Google account that manages the connected
//                 channel gets a session cookie (SESSION_DAYS; SESSION_DAYS_OTHERS for anyone but the owner).
//  /api/yt/*      Proxy to the YouTube Data API v3, using the channel's token.
//  /overlay/api/* Chat overlay relay (Server-Sent Events to OBS/vMix/keyer pages).
//  /overlay/api/music/*  Music library + shared player for the Now Playing overlay.
//  /overlay/api/ograf/*  OGraf graphics: upload packages (.ograf.zip) and keep the library.
//                        /ograf/looks/<overlay>: give the chat, Now Playing, rundown or chapters overlay an OGraf graphic as its look.
//
// No dependencies (Node 20+). Listens on 127.0.0.1 only; nginx terminates TLS.
//
// Env (/etc/overlay-relay.env):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   OAuth "Web application" client
//   PUBLIC_URL     the control room's address, default https://youtube.lan
//   CALLBACK_URL   public name Google sends sign-ins back to (redirect URI = CALLBACK_URL/auth/callback); default PUBLIC_URL
//   (Watching the overlays needs no key; changing them needs a sign-in or CONTROL_KEY.)
//   CONTROL_KEY    optional: lets scripts change the overlay without signing in (X-Control-Key header only)
//   ALLOWED_CHANNEL_ID  the one YouTube channel that may connect. Needed for the very first sign-in;
//                  afterwards the connected channel is remembered. Set it to switch channels.
//   MAX_LIBRARY_MB size limit for the music library, default 4096
//   ADMIN_EMAILS   comma-separated accounts that may delete and disconnect; default: whoever first connected the channel
//   SESSION_DAYS   longest a sign-in lasts, default 7
//   SESSION_DAYS_OTHERS  the same for anyone who isn't the owner, default 7 and never more than SESSION_DAYS
//   SESSION_IDLE_HOURS  a sign-in unused this long ends, default 72
//   CHAT_STREAM    "off" makes the control room poll chat instead of streaming it
//   CHAT_STREAM_PAUSE_SECONDS  rest between chat stream connections: less quota, later messages; default 0
// The YouTube refresh token is encrypted with the "token-key" systemd credential (/etc/overlay-relay.key).
//   PORT           default 3100

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const chatStreams = require('./chat-stream');
const makeList = require('./topic-list');
const makeChapterTimes = require('./chapter-times');
const makeOgraf = require('./ograf');
const BOOT = String(Date.now());
const makeLooks = require('./overlay-looks');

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
const CONTROL_KEY = process.env.CONTROL_KEY || '';
const STATE_DIR = process.env.STATE_DIRECTORY || '/var/lib/overlay-relay';
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const SESSION_MS = (+process.env.SESSION_DAYS || 7) * 864e5;
const OTHERS_MS = Math.min(SESSION_MS, (+process.env.SESSION_DAYS_OTHERS || 7) * 864e5);   // a manager removed from the channel keeps a session until it ends
const IDLE_MS = (+process.env.SESSION_IDLE_HOURS || 72) * 3600e3;
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
// Everything the control room's pages call; anything else is refused
const PROXY_ALLOW = {
  yt: {
    GET: ['channels', 'commentThreads', 'liveBroadcasts', 'liveChat/messages', 'liveStreams', 'playlistItems', 'videos'],
    POST: ['liveBroadcasts', 'liveBroadcasts/bind', 'liveBroadcasts/transition', 'liveStreams'],
    DELETE: ['liveBroadcasts', 'liveStreams'],
  },
  ytu: { POST: ['thumbnails/set'] },
};
const ALLOWED_CHANNEL_ID = (process.env.ALLOWED_CHANNEL_ID || '').trim();
const MAX_LIBRARY = (+process.env.MAX_LIBRARY_MB || 4096) * 1024 * 1024;
const MAX_PENDING = 500, MAX_VIEWERS = 100;
const SCOPES = ['openid', 'email',
  'https://www.googleapis.com/auth/youtube.force-ssl'];

if (!CLIENT_ID || !CLIENT_SECRET) console.warn('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set — sign-in is disabled until they are.');

// ---------------------------------------------------------------- state
// ownerId: the channel that may connect; kept after a disconnect or a broken token
// channel: { id, title, thumb, refreshToken, connectedBy, connectedAt, lastRefresh, broken }
// sessions: { [sha256(sid)]: { email, channelId, created, expires, seen, ip } }  — the cookie value itself is never stored
// adminEmail: who may delete and disconnect when ADMIN_EMAILS isn't set
let state = { channel: null, sessions: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
if (!state.ownerId && state.channel) state.ownerId = state.channel.id;
// The only channel that may connect or be signed in to ('' = none approved yet)
const allowedChannel = () => ALLOWED_CHANNEL_ID || state.ownerId || '';
// write to a temporary name first, so a crash never leaves half a file
function writeAtomic(file, data) { const tmp = file + '.tmp'; fs.writeFileSync(tmp, data, { mode: 0o600 }); fs.renameSync(tmp, file); }
const save = () => writeAtomic(STATE_FILE, JSON.stringify(state));
const ended = (s, now = Date.now()) => s.expires < now || (s.seen || 0) + IDLE_MS < now;
function pruneSessions() {
  const now = Date.now(); let changed = false;
  for (const [sid, s] of Object.entries(state.sessions)) if (ended(s, now)) { delete state.sessions[sid]; changed = true; }
  if (changed) save();
}
// ---------------------------------------------------------------- token encryption
let tokenKey = null;
if (process.env.CREDENTIALS_DIRECTORY) {
  try { tokenKey = crypto.createHash('sha256').update(fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY, 'token-key'))).digest(); } catch {}
}
if (!tokenKey) console.warn('No token-key credential: the YouTube refresh token is stored unencrypted.');
function setToken(channel, token) {
  delete channel.refreshToken; delete channel.sealed;
  if (!tokenKey) { channel.refreshToken = token; return; }
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', tokenKey, iv);
  const data = Buffer.concat([c.update(token, 'utf8'), c.final()]);
  channel.sealed = [iv, c.getAuthTag(), data].map(b => b.toString('base64url')).join('.');
}
function getToken(channel) {
  if (!channel?.sealed) return channel?.refreshToken || null;
  if (!tokenKey) return null;
  try {
    const [iv, tag, data] = channel.sealed.split('.').map(x => Buffer.from(x, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', tokenKey, iv, { authTagLength: 16 }); d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return null; }
}

// ---------------------------------------------------------------- upgrade older state files
const hashSid = sid => crypto.createHash('sha256').update(String(sid)).digest('base64url');
if (state.v !== 2) {
  state.sessions = Object.fromEntries(Object.entries(state.sessions).map(([sid, s]) =>
    [hashSid(sid), { ...s, expires: Math.min(s.expires, Date.now() + SESSION_MS), seen: Date.now() }]));
  state.adminEmail = state.adminEmail || state.channel?.connectedBy || '';
  state.v = 2;
}
if (tokenKey && state.channel?.refreshToken) setToken(state.channel, state.channel.refreshToken);
if (state.channel?.sealed && !getToken(state.channel)) { console.error('The stored YouTube token cannot be decrypted; reconnect the channel.'); state.channel.broken = true; }
save();
const isAdmin = email => ADMIN_EMAILS.length ? ADMIN_EMAILS.includes(String(email).toLowerCase()) : !!email && email === state.adminEmail;

pruneSessions(); setInterval(pruneSessions, 600e3);

// ---------------------------------------------------------------- helpers
const rand = n => crypto.randomBytes(n).toString('base64url');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// Names and titles come from people: one log line each, so nobody can write a line of their own into the log
const oneLine = s => String(s).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ');
const info = s => console.log(oneLine(s)), warn = s => console.warn(oneLine(s));
// the visitor's address, as nginx saw it (the server itself only listens on 127.0.0.1)
const ipOf = req => String(req.headers['x-real-ip'] || req.socket.remoteAddress || '').slice(0, 45);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} } }   // skip malformed values
  return out;
}
const cookie = (name, value, opts) => `${name}=${encodeURIComponent(value)}; Path=${opts.path || '/'}; HttpOnly; Secure; SameSite=${opts.sameSite || 'Strict'}${opts.maxAge != null ? '; Max-Age=' + opts.maxAge : ''}`;
// A path on this site, or '/'. Parsed the way a browser does, so "/\\other.site" or "/<tab>/other.site" can't lead away.
function ourPath(v) {
  let u; try { u = new URL(v || '/', PUBLIC_URL); } catch { return '/'; }
  return u.origin === new URL(PUBLIC_URL).origin && !u.pathname.startsWith('//') ? u.pathname + u.search + u.hash : '/';
}
const signedOut = () => ({ 'Set-Cookie': cookie('sid', '', { maxAge: 0 }) });
const againLink = (query = '') => `<p><a style="color:#3b82f6" href="/auth/login${query}">Sign in again</a></p>`;
function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
function page(res, code, title, html) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<body style="margin:0;background:#0d0f12;color:#e7e9ee;font:15px/1.5 system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center">
<div style="max-width:520px;padding:28px;background:#16191e;border:1px solid #262b33;border-radius:12px"><h2 style="margin-top:0">${esc(title)}</h2>${html}
<p><a style="color:#3b82f6" href="${PUBLIC_URL}/">Back to the control room</a></p></div></body>`);
}
// Too much is refused but still read (and thrown away), so the answer saying so reaches the sender.
function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { chunks.length = 0; reject(Object.assign(new Error('Request too large'), { status: 413 })); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// A JSON object or list from the request; anything else is answered with 400
async function jsonBody(req, limit) {
  const raw = (await readBody(req, limit)).toString(); let v;
  try { v = JSON.parse(raw.trim() || '{}'); } catch {}
  if (!v || typeof v !== 'object') throw Object.assign(new Error('The body must be JSON.'), { status: 400 });
  return v;
}
// every call to Google gives up after a while instead of hanging
const timed = (url, opts = {}, ms = 20000) => fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
async function postForm(url, params) {
  const r = await timed(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

// ---------------------------------------------------------------- channel token
let access = { token: null, exp: 0 };
let refreshing = null;
async function channelToken(force) {
  if (!force && state.channel && access.token && access.exp > Date.now() + 60e3) return access.token;
  return refreshing ||= refreshToken().finally(() => { refreshing = null; });
}
async function refreshToken() {
  const channel = state.channel, stored = getToken(channel);
  const gone = () => Object.assign(new Error('No YouTube channel is connected.'), { code: 'not_connected' });
  if (!stored) throw gone();
  const r = await postForm('https://oauth2.googleapis.com/token', {
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: stored });
  if (state.channel !== channel) throw gone();   // disconnected or reconnected while we waited
  if (r.status !== 200) {
    if (r.body.error === 'invalid_grant' || r.body.error === 'unauthorized_client') { channel.broken = true; save(); }
    throw Object.assign(new Error('Google refused to refresh the channel token: ' + (r.body.error_description || r.body.error || r.status)), { code: 'refresh_failed' });
  }
  access = { token: r.body.access_token, exp: Date.now() + (r.body.expires_in || 3600) * 1000 };
  channel.lastRefresh = Date.now(); channel.broken = false; save();
  return access.token;
}

const chat = chatStreams({ token: force => channelToken(force) });

// ---------------------------------------------------------------- sessions
function sessionOf(req) {
  const raw = cookies(req).sid; if (!raw) return null;
  const sid = hashSid(raw), s = state.sessions[sid];
  if (!s || ended(s) || !state.channel || s.channelId !== state.channel.id || s.channelId !== allowedChannel()) return null;
  if (Date.now() - s.seen > 600e3) { s.seen = Date.now(); save(); }
  return { sid, ...s };
}
// name of the short-lived cookie that ties one sign-in to the browser that started it
const bindName = nonce => 'oauth_' + String(nonce).slice(0, 8);
// Cookie-authenticated writes must come from our own pages (CSRF guard on top of SameSite=Strict)
const fromOurSite = req => !req.headers.origin || OUR_ORIGINS.includes(req.headers.origin);
// Sign-ins in progress (state → where to go back to) and sessions waiting to be handed to the other name
const pending = new Map(), handoffs = new Map();
setInterval(() => { const now = Date.now(); for (const m of [pending, handoffs]) for (const [k, v] of m) if (v.expires < now) m.delete(k); }, 60e3);

// ---------------------------------------------------------------- overlay relay
let current = null, seq = 0;
const viewers = new Set();   // every live /events stream; res.role is chat, music (overlay pages) or control (the Music page)
function push(res, data) {
  if (res.writableLength > 1e6) res.destroy();   // stuck reader: drop it, the page reconnects
  else res.write(data);
}
function send(data, ...roles) { for (const res of viewers) if (!roles.length || roles.includes(res.role)) push(res, data); }
// When every place is taken, the address holding the most gives one up to an address with clearly fewer,
// so nobody can lock the keyer out by opening pages.
function makeRoom(ip) {
  if (viewers.size < MAX_VIEWERS) return true;
  const held = new Map(); for (const v of viewers) held.set(v.ip, (held.get(v.ip) || 0) + 1);
  const [most, n] = [...held].reduce((a, b) => b[1] > a[1] ? b : a);
  if (n <= (held.get(ip) || 0) + 1) return false;
  const newest = [...viewers].filter(v => v.ip === most).pop();
  viewers.delete(newest); newest.destroy();
  return true;
}
let wrongKeyAt = 0;
const overlayCount = () => { let n = 0; for (const r of viewers) if (r.role !== 'control') n++; return n; };   // overlay pages only
const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);
function cleanMsg(m) {
  return { id: str(m.id, 200), author: str(m.author, 100),
    avatar: /^https:\/\/[^\s"'<>]+$/.test(m.avatar || '') ? str(m.avatar, 500) : '',
    text: str(m.text, 600), amount: str(m.amount, 60), tag: str(m.tag, 60),
    member: !!m.member, moderator: !!m.moderator };
}
// two lists with the same behaviour: the rundown (on screen as a list) and the chapters (a lower third)
const listEvent = (name, v) => `event: ${name}
data: ${JSON.stringify(v)}

`;
const rundown = makeList({ file: path.join(STATE_DIR, 'rundown.json'), write: writeAtomic, id: () => rand(5), title: 'Rundown',
  onChange: v => send(listEvent('rundown', v), 'rundown', 'control') });
let chapterTimes;   // noted when a chapter first goes on screen (below)
const chapters = makeList({ file: path.join(STATE_DIR, 'chapters.json'), write: writeAtomic, id: () => rand(5), title: 'Chapters', finish: false, lowerThird: true,
  onChange: v => send(listEvent('chapters', v), 'chapters', 'control'), onAir: t => chapterTimes.called(t).catch(e => console.error('chapter time:', e.message)) });
// when the live broadcast started, from YouTube (1 quota unit)
async function liveBroadcastStart() {
  const q = new URLSearchParams({ part: 'snippet,status', broadcastStatus: 'active', broadcastType: 'all', maxResults: '10' });
  const r = await timed('https://www.googleapis.com/youtube/v3/liveBroadcasts?' + q, { headers: { Authorization: 'Bearer ' + await channelToken(false) } });
  const b = await r.json();
  if (!r.ok) throw new Error(b.error?.message || 'HTTP ' + r.status);
  const live = (b.items || []).find(x => x.status?.lifeCycleStatus === 'live' && x.snippet?.actualStartTime);
  return live ? { broadcastId: live.id, title: live.snippet.title, startedAt: Date.parse(live.snippet.actualStartTime) } : null;
}
chapterTimes = makeChapterTimes({ file: path.join(STATE_DIR, 'chapter-times.json'), write: writeAtomic, topics: () => chapters.view().topics,
  lookup: liveBroadcastStart, cacheMs: process.env.CHAPTER_START_CACHE_MS ? +process.env.CHAPTER_START_CACHE_MS : 20e3, onChange: v => send(listEvent('chapterTimes', v), 'control') });
const LISTS = { '/rundown': rundown, '/chapters': chapters };
// OGraf graphics: a library of uploaded packages
const ograf = makeOgraf({ dir: path.join(STATE_DIR, 'ograf'), write: writeAtomic });
// each overlay's look: its classic card, or an OGraf graphic fed with the overlay's data (sent to that overlay's pages as `look`)
const looks = makeLooks({ file: path.join(STATE_DIR, 'looks.json'), write: writeAtomic, graphic: id => ograf.get(id), onChange: o => send(lookEvent(o), o) });
const lookEvent = o => listEvent('look', looks.view(o));
const stateEvent = () => `id: ${seq}\nevent: state\ndata: ${JSON.stringify({ seq, message: current })}\n\n`;
function broadcastOverlay() { seq++; send(stateEvent(), 'chat'); }
setInterval(() => send(': ping\n\n'), 25000);

// ---------------------------------------------------------------- OGraf graphics
const MAX_OGRAF = 50 * 1048576;
async function handleOgraf(req, res, op, isControl, isOwner) {
  // ---- open to overlay pages: a package's files. Each is sandboxed in case someone opens it directly, and may be read by the
  // overlay page's sandboxed frame (which has no origin of its own).
  let m = /^\/files\/([\w.-]+)\/(.+)$/.exec(op);
  if (m && ['GET', 'HEAD'].includes(req.method)) {
    let rel; try { rel = decodeURIComponent(m[2]); } catch { return json(res, 400, { error: 'bad address' }); }
    const f = ograf.file(m[1], rel);
    if (!f) return json(res, 404, { error: 'not found' });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts');
    return sendFile(req, res, f.path, f.type);
  }
  if (!isControl) return json(res, 403, { error: 'Sign in to the control room first.' });
  const fixed = e => { if (!e.status) throw e; return json(res, e.status, { error: e.message }); };
  if (req.method === 'GET' && op === '/library') return json(res, 200, { graphics: ograf.list() });
  if (req.method === 'POST' && op === '/upload') {
    let body;
    try { body = await readBody(req, MAX_OGRAF); } catch { return json(res, 413, { error: 'Packages can be up to 50 MB.' }); }
    try { const g = await ograf.add(body); info(`ograf: added "${g.name}" (${g.id})`); looks.libraryChanged(g.id); return json(res, 200, { ok: true, graphic: g }); }
    catch (e) { return fixed(e); }
  }
  m = /^\/graphic\/([\w.-]+)$/.exec(op);
  if (m && req.method === 'DELETE') {
    if (!isOwner) return json(res, 403, { error: 'Only the control room owner can delete graphics.', reason: 'ownerOnly' });
    try { ograf.remove(m[1]); info(`ograf: deleted ${m[1]}`); looks.libraryChanged(m[1]); return json(res, 200, { ok: true }); } catch (e) { return fixed(e); }
  }
  // overlay looks: GET /looks (every overlay), PUT /looks/<overlay> { graphic, fields, change }, DELETE /looks/<overlay> (back to the classic card)
  if (req.method === 'GET' && op === '/looks') return json(res, 200, { overlays: looks.all(), graphics: ograf.list() });
  m = /^\/looks\/(\w+)$/.exec(op);
  if (m && (req.method === 'PUT' || req.method === 'POST' || req.method === 'DELETE')) {
    try {
      if (req.method === 'DELETE') return json(res, 200, { ok: true, overlay: looks.clear(m[1]) });
      const input = await jsonBody(req, 100000);
      const o = looks.set(m[1], input); info(`look: ${m[1]} uses ${o.graphic}`); return json(res, 200, { ok: true, overlay: o });
    } catch (e) { return fixed(e); }
  }
  return json(res, 404, { error: 'not found' });
}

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
const saveLib = () => writeAtomic(LIB_FILE, JSON.stringify(library));
// uploads cut short by a crash or restart leave temporary files behind
for (const f of fs.readdirSync(MUSIC_DIR)) if (f.endsWith('.tmp')) fs.rmSync(path.join(MUSIC_DIR, f), { force: true });
const trackById = id => library.find(t => t.id === id);
const audioPath = id => path.join(MUSIC_DIR, id + '.audio');
const artPath = id => path.join(MUSIC_DIR, id + '.art');
const publicTrack = t => t && { id: t.id, title: t.title, artist: t.artist, album: t.album, duration: t.duration, size: t.size,
  type: t.type, art: t.artType ? t.artVer || 1 : 0, addedAt: t.addedAt };

// mode: after a song ends — stop | next (stop at the end of the list) | loop (whole list) | repeat (same song)
// graphic: always (while playing) | intro (first `introSecs` of each song) | off
let player = { trackId: null, playing: false, position: 0, refAt: Date.now(), volume: 0.8, mode: 'next',
  graphic: 'always', introSecs: 10, playId: 0, soundFrom: '' };
try { player = { ...player, ...JSON.parse(fs.readFileSync(path.join(MUSIC_DIR, 'player.json'), 'utf8')), playing: false }; } catch {}
let endTimer = null;
const posNow = () => player.playing ? player.position + (Date.now() - player.refAt) / 1000 : player.position;

// Only ONE Now Playing page plays the sound, even if several are open (e.g. on the keyer and a preview
// browser) — two copies of a song a few ms apart sound hollow/echoey. Pages that can play sound register
// when they connect; the server picks the longest-open one and the rest stay silent.
// If the chosen page closes, the next one takes over.
// The control room can tie the sound to one address (player.soundFrom, e.g. the keyer's): while a page from there is
// open, no other page gets the sound. A page's id is its own secret: it is only ever sent back to that page.
const musicPages = new Map();   // pid -> { res, audio, since, ip }
function soundPage() {
  const all = [...musicPages].filter(([, p]) => p.audio), there = all.filter(([, p]) => p.ip === player.soundFrom);
  return (there.length ? there : all).reduce((a, b) => !a || b[1].since < a[1].since ? b : a, null)?.[0] || null;
}
// full: for the control room only, with the pages' addresses
function pagesInfo(full) {
  const sound = [...musicPages.values()].filter(p => p.audio), now = soundPage();
  return { total: musicPages.size, sound: sound.length,
    ...(full ? { from: player.soundFrom, playing: now ? musicPages.get(now).ip : '', addresses: [...new Set(sound.map(p => p.ip))] } : {}) };
}
const publicPlayer = () => { const { soundFrom, ...p } = player; return p; };
function musicEvent(res) {
  return `event: music\ndata: ${JSON.stringify({ player: publicPlayer(), track: publicTrack(trackById(player.trackId)), serverNow: Date.now(),
    audioPage: res.pid && res.pid === soundPage() ? res.pid : null, pages: pagesInfo(res.trusted) })}\n\n`;
}
const sendMusic = () => { for (const res of viewers) if (res.role === 'music' || res.role === 'control') push(res, musicEvent(res)); };
function musicChanged() {
  writeAtomic(path.join(MUSIC_DIR, 'player.json'), JSON.stringify({ ...player, playing: false }));
  sendMusic();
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
  stopPlayer();
}
function stopPlayer(changes = {}) {
  Object.assign(player, { playing: false, position: 0, refAt: Date.now(), ...changes }); player.playId++; musicChanged();
}
function play(id, position = 0) {
  Object.assign(player, { trackId: id, playing: true, position, refAt: Date.now() }); player.playId++; musicChanged();
}
// Streams a whole request body to a file, with a size cap. Resolves with the byte count.
function bodyToFile(req, file, limit) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file); let size = 0, failed = false;
    const fail = e => {
      if (failed) return; failed = true;
      const gone = () => fs.rm(file, { force: true }, () => reject(e));   // only once it is closed: it may still be being opened
      req.unpipe(out); if (out.closed) gone(); else { out.once('close', gone); out.destroy(); }
    };
    req.on('data', c => { size += c.length; if (size > limit && !failed) { fail(Object.assign(new Error('File too large'), { status: 413 })); req.resume(); } });   // the rest is thrown away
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
// What a file really is, from its first bytes (the Content-Type header is only the browser's claim)
function sniff(file) {
  const b = Buffer.alloc(12), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
  const at = (i, s) => b.toString('latin1', i, i + s.length) === s;
  if (at(0, '\xff\xd8\xff') || at(0, '\x89PNG') || at(0, 'GIF8') || (at(0, 'RIFF') && at(8, 'WEBP'))) return 'image';
  if (at(0, 'ID3') || at(4, 'ftyp') || at(0, 'OggS') || at(0, 'fLaC') || at(0, '\x1a\x45\xdf\xa3') || (at(0, 'RIFF') && at(8, 'WAVE'))
    || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio';   // the last test is bare MP3 / AAC frames
  return null;
}
// Saves an upload under a temporary name and only moves it into place if it is the right kind of file.
async function saveUpload(req, file, limit, kind) {
  const tmp = file + '.' + rand(6) + '.tmp';
  const size = await bodyToFile(req, tmp, limit);   // removes tmp itself if it fails
  if (sniff(tmp) !== kind) { fs.rmSync(tmp, { force: true }); throw Object.assign(new Error('wrong contents'), { status: 415 }); }
  fs.renameSync(tmp, file);
  return size;
}
function uploadError(res, e, tooBig) {
  if (e.status !== 413 && e.status !== 415) console.error(e);
  const message = e.status === 413 ? tooBig : e.status === 415 ? 'That file\'s contents aren\'t in a supported format.' : 'Upload failed.';
  return json(res, e.status || 400, { error: message });
}
const mediaType = req => (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
const cleanMeta = (b, t = {}) => ({
  title: str(b.title ?? t.title, 200).trim() || 'Untitled', artist: str(b.artist ?? t.artist, 200).trim(), album: str(b.album ?? t.album, 200).trim(),
  duration: Number.isFinite(+b.duration) && +b.duration > 0 ? Math.min(+b.duration, 86400) : t.duration || 0 });

async function handleMusic(req, res, url, op, isControl, isOwner) {
  // ---- open to overlay pages: the audio file and artwork
  let m = /^\/(audio|art)\/([\w-]+)$/.exec(op);
  if (m && ['GET', 'HEAD'].includes(req.method)) {
    const t = trackById(m[2]);
    if (!t || (m[1] === 'art' && !t.artType)) return json(res, 404, { error: 'not found' });
    return m[1] === 'audio' ? sendFile(req, res, audioPath(t.id), t.type) : sendFile(req, res, artPath(t.id), t.artType);
  }
  if (!isControl) return json(res, 403, { error: 'Sign in to the control room first.' });

  // ---- control (signed in)
  if (req.method === 'GET' && op === '/library')
    return json(res, 200, { tracks: library.map(publicTrack), player: publicPlayer(), pages: pagesInfo(true), serverNow: Date.now() });

  if (req.method === 'POST' && op === '/upload') {
    const type = mediaType(req);
    if (!AUDIO_TYPES[type]) return json(res, 415, { error: 'That file type isn\'t supported. Use MP3, M4A/AAC, WAV, OGG, Opus or FLAC.' });
    const room = MAX_LIBRARY - library.reduce((n, t) => n + (t.size || 0), 0);
    if (room <= 0 || +req.headers['content-length'] > room) return json(res, 413, { error: 'The music library is full. Delete some songs first.' });
    const id = rand(9);
    let size;
    try { size = await saveUpload(req, audioPath(id), Math.min(MAX_SONG, room), 'audio'); }
    catch (e) { return uploadError(res, e, 'Songs can be up to 200 MB, within the library size limit.'); }
    const meta = Object.fromEntries(url.searchParams);
    const t = { id, ...cleanMeta(meta), type: type === 'audio/mp3' ? 'audio/mpeg' : type, size, artType: null, addedAt: Date.now() };
    library.push(t); saveLib();
    info(`music: added "${t.title}" (${(size / 1048576).toFixed(1)} MB)`);
    return json(res, 200, { ok: true, track: publicTrack(t) });
  }

  m = /^\/track\/([\w-]+)(\/art)?$/.exec(op);
  if (m) {
    const t = trackById(m[1]);
    if (!t) return json(res, 404, { error: 'That song is no longer in the library.' });
    if (m[2] && req.method === 'PUT') {
      const type = mediaType(req);
      if (!ART_TYPES[type]) return json(res, 415, { error: 'Artwork must be JPEG, PNG, WebP or GIF.' });
      try { await saveUpload(req, artPath(t.id), MAX_ART, 'image'); }
      catch (e) { return uploadError(res, e, 'Artwork can be up to 5 MB.'); }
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
      Object.assign(t, cleanMeta(await jsonBody(req, 8192), t)); saveLib();
      if (player.trackId === t.id) musicChanged();
      return json(res, 200, { ok: true, track: publicTrack(t) });
    }
    if (!m[2] && req.method === 'DELETE') {
      if (!isOwner) return json(res, 403, { error: 'Only the control room owner can delete songs.', reason: 'ownerOnly' });
      library = library.filter(x => x.id !== t.id); saveLib();
      fs.rm(audioPath(t.id), { force: true }, () => {}); fs.rm(artPath(t.id), { force: true }, () => {});
      if (player.trackId === t.id) stopPlayer({ trackId: null });
      info(`music: deleted "${t.title}"`);
      return json(res, 200, { ok: true });
    }
  }

  if (req.method === 'POST' && op === '/order') {
    const ids = await jsonBody(req, 65536);
    if (!Array.isArray(ids)) return json(res, 400, { error: 'bad order' });
    const rank = new Map(ids.map((id, i) => [id, i]));
    library.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9)); saveLib();
    return json(res, 200, { ok: true, tracks: library.map(publicTrack) });
  }

  if (req.method === 'POST' && op === '/control') {
    const b = await jsonBody(req, 4096);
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
      case 'stop': stopPlayer(); break;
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
      // which address the sound plays at ('' = whichever page has been open longest)
      case 'sound': if (typeof b.address !== 'string' || !/^[\da-fA-F:.]{0,45}$/.test(b.address)) return json(res, 400, { error: 'Give the address of a Now Playing page, or "" for automatic.' });
        player.soundFrom = b.address; musicChanged(); break;
      default: return json(res, 400, { error: 'unknown action' });
    }
    return json(res, 200, { ok: true, player: publicPlayer(), pages: pagesInfo(true), viewers: overlayCount(), serverNow: Date.now() });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- finishing a sign-in
const REPEAT_MS = 60e3;   // how long a finished sign-in still answers a repeated callback
const MAX_CODES = 3;      // how many of Google's codes one sign-in may try
// Trades Google's code for tokens and checks the channel. Returns { email, channelId }, { page: [status, title, html] } or { redirect }.
async function completeSignIn(saved, code) {
  const tok = await postForm('https://oauth2.googleapis.com/token', { code,
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code', code_verifier: saved.verifier });
  if (tok.status !== 200) return { page: [400, 'Sign-in failed', `<p>Google said: ${esc(tok.body.error_description || tok.body.error || tok.status)}</p>`] };
  const t = tok.body, granted = (t.scope || '').split(' ');
  if (!SCOPES.slice(2).every(s => granted.includes(s)))
    return { page: [400, 'More permission needed', '<p>Please sign in again and leave <b>all</b> the YouTube permission boxes ticked — the control room needs them to manage broadcasts and chat.</p>' + againLink('?reconnect=1')] };
  let email = '';
  try { const who = JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url').toString()); if (who.email_verified !== false) email = who.email || ''; } catch {}  // came straight from Google over TLS
  const ch = await timed('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: 'Bearer ' + t.access_token } })
    .then(r => r.json()).catch(() => ({}));
  const c = ch.items?.[0];
  if (!c) return { page: [403, 'No YouTube channel on that account', `<p>${esc(email)} doesn't have a YouTube channel. Sign in again and pick the account — or Brand Account — that owns your channel.</p>${againLink()}`] };

  // Only the approved channel gets in, even when nothing is connected or the stored token has stopped working
  const allowed = allowedChannel();
  if (!allowed) {
    warn(`sign-in refused: no channel approved yet (${email}, channel ${c.id})`);
    return { page: [403, 'Channel not approved yet', `<p>To let <b>${esc(c.snippet.title)}</b> use this control room, add this line to <code>/etc/overlay-relay.env</code> on the server:</p><p><code>ALLOWED_CHANNEL_ID=${esc(c.id)}</code></p><p>Then run <code>systemctl restart overlay-relay</code> and sign in again.</p>`] };
  }
  if (c.id !== allowed) {
    warn(`sign-in refused: ${email} (channel ${c.id}) is not the approved channel`);
    return { page: [403, 'Not allowed', `<p><b>${esc(email)}</b> signed in as <b>${esc(c.snippet.title)}</b>, which isn't the channel this control room manages.</p>${againLink()}`] };
  }
  if (state.ownerId && state.ownerId !== allowed) state.adminEmail = '';   // switched channels: new owner
  state.ownerId = allowed;
  if (!state.channel || state.channel.broken || state.channel.id !== c.id || saved.reconnect) {
    const refreshToken = t.refresh_token || (state.channel?.id === c.id ? getToken(state.channel) : null);
    if (!refreshToken) return { redirect: saved.home + '/auth/login?reconnect=1' };
    state.channel = { id: c.id, title: c.snippet.title, thumb: c.snippet.thumbnails?.default?.url || '',
      connectedBy: email, connectedAt: Date.now(), lastRefresh: Date.now(), broken: false };
    setToken(state.channel, refreshToken);
    access = { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 };
  }
  if (!state.adminEmail) state.adminEmail = email;   // no owner on record yet
  save();
  return { email, channelId: c.id };
}

// ---------------------------------------------------------------- routes
async function handle(req, res) {
  const url = new URL(req.url, PUBLIC_URL);
  const p = url.pathname;

  // ---------- auth
  if (p === '/auth/login' && req.method === 'GET') {
    if (!CLIENT_ID || !CLIENT_SECRET) return page(res, 503, 'Sign-in isn\'t set up yet',
      '<p>The server needs <code>GOOGLE_CLIENT_SECRET</code> in <code>/etc/overlay-relay.env</code>. See the setup notes.</p>');
    // the sign-in must start on one of our names, so the browser-binding cookie comes back to /auth/finish
    const home = OUR_ORIGINS.find(o => hostOf(o) === req.headers.host);
    if (!home) { res.writeHead(302, { Location: PUBLIC_URL + '/auth/login' + url.search }); return res.end(); }
    const st = rand(24), nonce = rand(24), verifier = rand(48);
    const ret = ourPath(url.searchParams.get('return'));
    const reconnect = url.searchParams.get('reconnect') === '1' || !state.channel || state.channel.broken;
    // anyone can start a sign-in, so cap how many are remembered (oldest go first)
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    pending.set(st, { ret, reconnect, home, nonce, verifier, expires: Date.now() + 600e3 });
    const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code',
      scope: SCOPES.join(' '), access_type: 'offline', include_granted_scopes: 'true', state: st,
      prompt: reconnect ? 'consent select_account' : 'select_account',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q,
      'Set-Cookie': cookie(bindName(nonce), nonce, { path: '/auth', sameSite: 'Lax', maxAge: 600 }) });
    return res.end();
  }

  // Last step of every sign-in: only the browser that started it holds the matching cookie
  if (p === '/auth/finish' && req.method === 'GET') {
    const h = handoffs.get(url.searchParams.get('h') || '');
    if (h) handoffs.delete(url.searchParams.get('h'));
    if (!h || h.expires < Date.now() || !same(cookies(req)[bindName(h.nonce)] || '', h.nonce) || state.channel?.id !== h.channelId)
      return page(res, 400, 'Sign-in expired', '<p>Please start the sign-in again, in this browser.</p>');
    const sid = rand(32), lasts = isAdmin(h.email) ? SESSION_MS : OTHERS_MS, now = Date.now();
    state.sessions[hashSid(sid)] = { email: h.email, channelId: h.channelId, created: now, expires: now + lasts, seen: now, ip: ipOf(req) };
    save();
    info(`sign-in: ${h.email} (${state.channel.title})`);
    // the binding cookie stays for as long as the callback may be repeated (below)
    res.writeHead(302, { Location: h.ret || '/', 'Set-Cookie': [cookie(bindName(h.nonce), h.nonce, { path: '/auth', sameSite: 'Lax', maxAge: REPEAT_MS / 1000 }),
      cookie('sid', sid, { maxAge: lasts / 1000 })] });
    return res.end();
  }

  if (p === '/auth/callback' && req.method === 'GET') {
    const st = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '', saved = pending.get(st);
    if (url.searchParams.get('error')) { pending.delete(st); return page(res, 400, 'Sign-in cancelled', `<p>Google said: ${esc(url.searchParams.get('error'))}</p>`); }
    const known = saved?.results?.get(code);
    if (!saved || saved.expires < Date.now() || (!known && saved.results?.size >= MAX_CODES)) {
      // says what was wrong, never the values: they are one-time secrets
      warn(`sign-in callback refused: state ${!st ? 'missing' : !saved ? 'unknown' : saved.expires < Date.now() ? 'expired' : 'known'}, code ${!code ? 'missing' : known ? 'same' : 'new'}, tries ${saved?.results?.size || 0}, waiting ${pending.size}`);
      return page(res, 400, 'Sign-in expired', '<p>Please start the sign-in again.</p>');
    }
    // Google sometimes sends the browser here twice, usually with a second code, and the first answer is dropped. Each code
    // is traded once (Google checks it belongs to this sign-in: PKCE) and a repeat of it gets the same outcome;
    // /auth/finish still needs the cookie of the browser that started it.
    if (!saved.results) { saved.results = new Map(); saved.expires = Date.now() + REPEAT_MS; }
    if (!known) saved.results.set(code, completeSignIn(saved, code));
    const r = await saved.results.get(code);
    if (r.page) return page(res, ...r.page);
    if (r.redirect) { res.writeHead(302, { Location: r.redirect }); return res.end(); }
    // back to the name the sign-in started on, with a one-time code (good for 60 s)
    const h = rand(32); handoffs.set(h, { email: r.email, channelId: r.channelId, nonce: saved.nonce, ret: saved.ret, expires: Date.now() + 60e3 });
    res.writeHead(302, { Location: saved.home + '/auth/finish?h=' + h });
    return res.end();
  }

  if (p === '/auth/me' && req.method === 'GET') {
    const s = sessionOf(req);
    if (!s) return json(res, 401, { signedIn: false, channelConnected: !!state.channel, configured: !!(CLIENT_ID && CLIENT_SECRET), sessionDays: SESSION_MS / 864e5 });
    const c = state.channel;
    return json(res, 200, { signedIn: true, email: s.email, expires: s.expires, admin: isAdmin(s.email),
      channel: { id: c.id, title: c.title, thumb: c.thumb, connectedBy: c.connectedBy, connectedAt: c.connectedAt, lastRefresh: c.lastRefresh, broken: !!c.broken } });
  }

  if (p === '/auth/logout' && req.method === 'POST') {
    const s = sessionOf(req);
    if (s && fromOurSite(req)) { delete state.sessions[s.sid]; save(); }
    return json(res, 200, { ok: true }, signedOut());
  }

  if (p === '/auth/logout-all' && req.method === 'POST') {
    const s = sessionOf(req);
    if (!s || !fromOurSite(req)) return json(res, 401, { error: 'Sign in first.' });
    if (!isAdmin(s.email)) return json(res, 403, { error: 'Only the control room owner can sign everyone out.' });
    state.sessions = {}; handoffs.clear(); save(); chat.stopAll();
    info(`audit: ${s.email} signed everyone out`);
    return json(res, 200, { ok: true }, signedOut());
  }

  // who is signed in, and ending one sign-in (a manager who left, a browser left open somewhere)
  if (p === '/auth/sessions' && req.method === 'GET') {
    const s = sessionOf(req);
    if (!s) return json(res, 401, { error: 'Sign in first.' });
    if (!isAdmin(s.email)) return json(res, 403, { error: 'Only the control room owner can see who is signed in.' });
    pruneSessions();
    return json(res, 200, { sessions: Object.entries(state.sessions).map(([id, x]) => ({ id: id.slice(0, 16), email: x.email, created: x.created || null,
      seen: x.seen, expires: x.expires, ip: x.ip || '', current: id === s.sid })).sort((a, b) => b.seen - a.seen) });
  }
  if (p === '/auth/sessions/end' && req.method === 'POST') {
    const s = sessionOf(req);
    if (!s || !fromOurSite(req)) return json(res, 401, { error: 'Sign in first.' });
    if (!isAdmin(s.email)) return json(res, 403, { error: 'Only the control room owner can end a sign-in.' });
    const { id } = await jsonBody(req, 4096);
    const key = typeof id === 'string' && id.length === 16 && Object.keys(state.sessions).find(k => k.startsWith(id));
    if (!key) return json(res, 404, { error: 'That sign-in has already ended.' });
    const email = state.sessions[key].email;
    delete state.sessions[key]; save();
    info(`audit: ${s.email} ended a sign-in of ${email}`);
    return json(res, 200, { ok: true }, key === s.sid ? signedOut() : {});
  }

  if (p === '/auth/disconnect' && req.method === 'POST') {
    const s = sessionOf(req);
    if (!s || !fromOurSite(req)) return json(res, 401, { error: 'Sign in first.' });
    if (!isAdmin(s.email)) return json(res, 403, { error: 'Only the control room owner can disconnect the channel.' });
    const rt = getToken(state.channel);
    if (rt) await postForm('https://oauth2.googleapis.com/revoke', { token: rt }).catch(() => {});
    // ownerId stays: only the same channel can reconnect
    state.channel = null; state.sessions = {}; access = { token: null, exp: 0 }; save(); chat.stopAll();
    info(`channel disconnected by ${s.email}`);
    return json(res, 200, { ok: true }, signedOut());
  }

  // ---------- YouTube API proxy
  //   /api/yt/*  → YouTube Data API     /api/ytu/* → YouTube uploads (thumbnails)
  const m = /^\/api\/(yt|ytu)\/([A-Za-z\/]+)$/.exec(p);
  if (m) {
    const s = sessionOf(req);
    if (!s) return json(res, 401, { error: { message: 'Sign in first.', errors: [{ reason: 'signedOut' }] } });
    if (req.method !== 'GET' && !fromOurSite(req)) return json(res, 403, { error: { message: 'Bad origin.' } });
    if (!PROXY_ALLOW[m[1]][req.method]?.includes(m[2])) return json(res, 403, { error: { message: 'The control room doesn\'t use that YouTube call.', errors: [{ reason: 'notAllowed' }] } });
    if (req.method === 'DELETE' && !isAdmin(s.email)) return json(res, 403, { error: { message: 'Only the control room owner can delete.', errors: [{ reason: 'ownerOnly' }] } });
    const bases = { yt: 'https://www.googleapis.com/youtube/v3/', ytu: 'https://www.googleapis.com/upload/youtube/v3/' };
    const target = bases[m[1]] + m[2] + url.search;
    const body = req.method === 'POST' ? await readBody(req, m[1] === 'ytu' ? 2.5 * 1024 * 1024 : 65536) : undefined;
    const type = m[1] === 'ytu' ? (/^image\/(jpeg|png)$/.test(req.headers['content-type'] || '') ? req.headers['content-type'] : null) : 'application/json';
    if (body?.length && !type) return json(res, 415, { error: { message: 'Thumbnails must be JPEG or PNG.' } });
    const call = async force => timed(target, { method: req.method, body: body?.length ? body : undefined,
      headers: { Authorization: 'Bearer ' + await channelToken(force), ...(body?.length ? { 'Content-Type': type } : {}) } });
    let up, data;
    try {
      up = await call(false);
      if (up.status === 401) { up.body?.cancel().catch(() => {}); up = await call(true); }
      data = Buffer.from(await up.arrayBuffer());
    } catch (e) {
      // our own token errors are meant to be read; anything else stays in the journal
      const ours = ['not_connected', 'refresh_failed'].includes(e.code);
      if (!ours) console.error(e);
      return json(res, 502, { error: { message: ours ? e.message : 'Could not reach YouTube. Try again.', errors: [{ reason: ours ? e.code : 'upstream' }] } });
    }
    if (req.method !== 'GET') info(`audit: ${s.email} ${req.method} ${m[1]}/${m[2]} ${JSON.stringify(Object.fromEntries(url.searchParams))} -> ${up.status}`);
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' });
    return res.end(data);
  }

  // ---------- live chat, streamed from YouTube by this server
  if (p === '/api/chat/stream' && req.method === 'GET') {
    const s = sessionOf(req);
    if (!s) return json(res, 401, { error: 'Sign in first.' });
    const id = url.searchParams.get('liveChatId') || '';
    if (!chat.enabled || !/^[\w=.-]{1,300}$/.test(id)) return json(res, 404, { error: 'Chat streaming is not available.' });
    const alive = () => !!state.sessions[s.sid] && !ended(state.sessions[s.sid]) && !!state.channel;
    if (!chat.watch(res, id, alive)) return json(res, 503, { error: 'Too many chats are being watched.' });
    return;
  }

  // ---------- overlay relay
  if (p.startsWith('/overlay/api/')) {
    const op = p.slice('/overlay/api'.length);
    const controlKey = req.headers['x-control-key'] || '';         // never taken from the URL, which ends up in logs
    const s = sessionOf(req);
    const hasKey = CONTROL_KEY.length >= 16 && same(controlKey, CONTROL_KEY);
    const isControl = hasKey || !!(s && fromOurSite(req)), isOwner = hasKey || !!(s && fromOurSite(req) && isAdmin(s.email));
    if (controlKey && !hasKey && Date.now() - wrongKeyAt > 10e3) { wrongKeyAt = Date.now(); warn(`audit: wrong control key from ${ipOf(req)}`); }   // at most one line per 10 s
    if (req.method === 'GET' && op === '/events') {
      const ip = ipOf(req);
      if (!makeRoom(ip)) return json(res, 503, { error: 'Too many overlay pages are connected.' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const role = url.searchParams.get('role');
      res.ip = ip; res.trusted = isControl;
      res.role = ['music', 'control', 'rundown', 'chapters'].includes(role) ? role : 'chat';   // control = the control room listening in, not an overlay
      res.write(`retry: 2000\n\nevent: hello\ndata: ${JSON.stringify({ build: BOOT })}\n\n`);   // pages reload themselves when the server was updated
      viewers.add(res);
      if (['chat', 'music', 'rundown', 'chapters'].includes(res.role)) res.write(lookEvent(res.role));   // first how to look, then what to show
      // a Now Playing page says so (&role=music&pid=…&audio=1)
      const pid = res.role === 'music' ? str(url.searchParams.get('pid'), 40).replace(/[^\w-]/g, '') : '';
      if (pid) {
        res.pid = pid;
        musicPages.set(pid, { res, ip, audio: url.searchParams.get('audio') !== '0',
          since: musicPages.get(pid)?.since || Date.now() });   // a reconnecting page keeps its place
        sendMusic();          // everyone learns who plays the sound now
      } else res.write(res.role === 'chat' ? stateEvent() : res.role === 'rundown' ? listEvent('rundown', rundown.view()) : res.role === 'chapters' ? listEvent('chapters', chapters.view())
        : musicEvent(res) + listEvent('rundown', rundown.view()) + listEvent('chapters', chapters.view()) + listEvent('chapterTimes', chapterTimes.view()));
      res.on('close', () => {
        viewers.delete(res);
        if (pid && musicPages.get(pid)?.res === res) { musicPages.delete(pid); sendMusic(); }   // hand the sound to the next page
      });
      return;
    }
    if (op === '/health') return json(res, 200, { ok: true });
    if (req.method !== 'GET' && isControl) res.on('finish', () =>
      info(`audit: ${s?.email || 'control-key'} ${req.method} overlay${op} -> ${res.statusCode}`));
    if (op.startsWith('/music/')) return handleMusic(req, res, url, op.slice('/music'.length), isControl, isOwner);
    if (op.startsWith('/ograf/')) return handleOgraf(req, res, op.slice('/ograf'.length), isControl, isOwner);
    if (!isControl) return json(res, 403, { error: 'Sign in to the control room first.' });
    // the chapters' stream times are a list of their own under /chapters/times
    const times = op === '/chapters/times' || op.startsWith('/chapters/times/');
    const base = times ? '/chapters/times' : Object.keys(LISTS).find(b => op === b || op.startsWith(b + '/'));
    if (base) {
      const list = times ? chapterTimes : LISTS[base], action = op === base ? (req.method === 'GET' ? 'view' : times ? 'settings' : 'set') : op.slice(base.length + 1);
      if (action === 'view' || (req.method === 'GET' && !action)) return json(res, 200, list.view());
      if (req.method !== 'POST' && req.method !== 'PUT') return json(res, 405, { error: 'Use POST for actions.' });
      // the details can come as JSON or as ?name=value, so a switcher that can't send a body still works
      let input = Object.fromEntries(url.searchParams);
      const raw = await readBody(req, 16384);
      if (raw.length) { try { input = { ...input, ...JSON.parse(raw) }; } catch { return json(res, 400, { error: 'The body must be JSON.' }); } }
      try { return json(res, 200, list.apply(action, input)); }
      catch (e) { if (!e.status) throw e; return json(res, e.status, { error: e.message }); }
    }
    if (req.method === 'GET' && op === '/info') {
      const roles = { chat: 0, music: 0, rundown: 0, chapters: 0 };
      for (const v of viewers) if (v.role in roles) roles[v.role]++;
      return json(res, 200, { ok: true, viewers: overlayCount(), roles, pages: pagesInfo(true), message: current });
    }
    if (req.method === 'POST' && op === '/show') {
      current = { ...cleanMsg(await jsonBody(req, 16384)), shownAt: Date.now() }; broadcastOverlay();
      return json(res, 200, { ok: true, viewers: overlayCount() });
    }
    if (req.method === 'POST' && op === '/clear') { current = null; broadcastOverlay(); return json(res, 200, { ok: true, viewers: overlayCount() }); }
    return json(res, 404, { error: 'not found' });
  }

  json(res, 404, { error: 'not found' });
}

http.createServer((req, res) => handle(req, res).catch(e => {
  if ([400, 413].includes(e.status) && !res.headersSent) { const error = e.status === 400 ? e.message : 'That is too large.'; return json(res, e.status, { error: req.url.startsWith('/api/') ? { message: error } : error }); }
  console.error(e);
  if (!res.headersSent) json(res, 500, { error: { message: 'Server error. Details are in the server log.' } }); else res.end();
})).listen(PORT, '127.0.0.1', () => info(`control-room server on 127.0.0.1:${PORT} (redirect URI ${REDIRECT_URI})`));
