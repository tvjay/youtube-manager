// =====================================================================
//  Config & state
// =====================================================================
// All YouTube calls go through our server, which holds the channel's long-lived token.
const DATA = '/api/yt/';
const CHAT_COST = 5;

const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  sget(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch { return null; } },
  sset(k, v) { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const S = {
  me: null,   // server session: { email, channel: {...} } when signed in
  quota: +(store.sget('ytx.quota') || 0),
  channel: null, broadcasts: null, broadcastsAt: null,
  chat: { broadcast: null, liveChatId: null, running: false, timer: null, gen: 0,
          // mode: stream (the server pushes messages) or poll (the fallback); es = the open stream; ids = messages already added
          mode: 'stream', es: null, watch: null, ids: new Set(), unitsSeen: 0, pageToken: null, interval: +store.get('ytx.chatInterval5', 5),   // seconds between chat updates (default 5)
          all: [], questions: [], newViewers: [], supers: [], clicked: new Set(), lastPoll: null, error: null, seen: null, seeded: false,
          // Per column: follow = stick to the newest message; unseen drives the "↓ N new" button;
          // lastN = running number (m._n) of the newest message drawn; seq = last number handed out.
          follow: { all: true, q: true, new: true, sup: true }, unseen: {}, lastN: {}, seq: 0 },
};

// =====================================================================
//  Helpers
// =====================================================================
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => n == null ? '—' : Number(n).toLocaleString();
const compact = n => n == null ? '—' : Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const fmtDate = d => d ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
const fmtTime = d => d ? new Date(d).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '—';
const thumb = sn => sn?.thumbnails?.medium?.url || sn?.thumbnails?.high?.url || sn?.thumbnails?.default?.url || '';
const hms = ms => { if (ms < 0 || !isFinite(ms)) return ''; const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const isoDur = d => { const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || ''); if (!m) return '';
  const [h, mi, s] = [+m[1] || 0, +m[2] || 0, +m[3] || 0]; return h ? `${h}:${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${mi}:${String(s).padStart(2, '0')}`; };
function statusPill(b) {
  const s = b.status?.lifeCycleStatus;
  if (s === 'live' || s === 'liveStarting') return '<span class="pill live">Live</span>';
  if (s === 'testing' || s === 'testStarting') return '<span class="pill warn">Testing</span>';
  if (s === 'ready' || s === 'created') return '<span class="pill upcoming">Upcoming</span>';
  if (s === 'complete') return '<span class="pill">Complete</span>';
  return `<span class="pill">${esc(s || '?')}</span>`;
}
const isLive = b => ['live', 'liveStarting'].includes(b.status?.lifeCycleStatus);
const isUpcoming = b => ['ready', 'created', 'testing', 'testStarting'].includes(b.status?.lifeCycleStatus);

function renderQuota() { const q = $('#quota'); if (q) q.textContent = `Quota used: ~${num(S.quota)} units`; }
function addQuota(n) { S.quota += n; store.sset('ytx.quota', S.quota); renderQuota(); }

class AuthError extends Error {}
// every call to our server: sends the session cookie, reads a JSON answer
async function request(url, method = 'GET', payload) {
  const json = payload !== undefined;
  const res = await fetch(url, { method, credentials: 'same-origin', cache: 'no-store',
    headers: json ? { 'Content-Type': 'application/json' } : {}, body: json ? JSON.stringify(payload) : undefined });
  const body = res.status === 204 ? {} : await res.json().catch(() => ({}));
  return { res, body };
}
// sign-out style actions: says so if the server didn't do it
async function post(url) {
  try {
    const { res, body } = await request(url, 'POST');
    if (!res.ok) throw new Error(body.error || res.status);
    return true;
  } catch (e) { toast('That didn\'t work: ' + e.message); return false; }
}
async function api(path, params = {}, cost = 1, method = 'GET', payload) {
  if (!S.me) throw new AuthError('Sign in first.');
  const base = path.startsWith('/') ? path : DATA + path;
  const url = base + '?' + new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== '')));
  const { res, body } = await request(url, method, payload);
  addQuota(cost);
  if (res.status === 401 && body.error?.errors?.[0]?.reason === 'signedOut') { setSignedOut(); throw new AuthError('Your session ended. Sign in again to continue.'); }
  if (res.status === 502 && ['refresh_failed', 'not_connected'].includes(body.error?.errors?.[0]?.reason)) {
    await loadMe(); renderBanner();
    throw new Error('The YouTube connection needs to be reconnected: ' + (body.error?.message || ''));
  }
  if (!res.ok) {
    const reason = body.error?.errors?.[0]?.reason;
    const e = new Error(`${res.status}${reason ? ' (' + reason + ')' : ''}: ${body.error?.message || res.statusText}`);
    e.reason = reason; e.status = res.status; throw e;
  }
  return body;
}

async function getChannel(force) {
  if (S.channel && !force) return S.channel;
  const r = await api('channels', { part: 'snippet,contentDetails,statistics', mine: 'true' });
  S.channel = r.items?.[0] || null;
  renderChan();
  return S.channel;
}
async function getBroadcasts(force) {
  if (S.broadcasts && !force) return S.broadcasts;
  const r = await api('liveBroadcasts', { part: 'snippet,contentDetails,status,statistics', broadcastStatus: 'all', broadcastType: 'all', maxResults: 50 });
  const rank = b => isLive(b) ? 0 : isUpcoming(b) ? 1 : 2;
  S.broadcasts = (r.items || []).sort((a, b) => rank(a) - rank(b) || (rank(a) === 1
    ? new Date(a.snippet.scheduledStartTime) - new Date(b.snippet.scheduledStartTime)
    : new Date(b.snippet.actualStartTime || b.snippet.scheduledStartTime) - new Date(a.snippet.actualStartTime || a.snippet.scheduledStartTime)));
  S.broadcastsAt = new Date();
  return S.broadcasts;
}

// =====================================================================
//  Auth — handled by our server (/auth/*). It keeps the channel's long-lived
//  token, so there is no hourly sign-in; this browser just holds a session that lasts a few days.
// =====================================================================
// A server that can't be reached (restarting, network down) is not a sign-out: S.me stays and S.authInfo.error says so.
async function loadMe() {
  try {
    const { res, body } = await request('/auth/me');
    if (!res.ok && res.status !== 401) throw new Error('HTTP ' + res.status);
    S.me = res.ok && body.signedIn ? body : null;
    S.authInfo = body;
  } catch { S.authInfo = { error: true }; }
  renderAuth();
  return S.me;
}
function setSignedOut() { rdStop(); S.me = null; S.channel = null; S.broadcasts = null; stopChat(); muStopListening(); renderChan(); renderBanner(); }
// Sends the browser to Google (via our server) and back to the page you were on.
function signIn(reconnect = false) {
  location.href = '/auth/login?return=' + encodeURIComponent('/' + location.hash) + (reconnect ? '&reconnect=1' : '');
}
async function signOut() {
  if (!await post('/auth/logout')) return;
  setSignedOut(); route();
}
function renderAuth() {
  const b = $('#authBtn'), w = $('#who');
  if (b) { b.textContent = S.me ? 'Sign out' : 'Sign in'; b.onclick = () => S.me ? signOut() : signIn(); }
  if (w) {
    w.textContent = S.me ? S.me.email || 'Signed in' : 'Signed out';
    w.title = S.me ? `Signed in as ${S.me.email}` : '';
  }
}
function renderChan() {
  const c = S.channel;
  $('#chan').innerHTML = c
    ? `<img src="${esc(c.snippet.thumbnails?.default?.url)}" alt=""><div class="nm">${esc(c.snippet.title)}</div>`
    : `<div class="ph"></div><div class="nm muted">${S.me ? 'Loading…' : 'Not signed in'}</div>`;
  renderAuth();
}
// Only shows when the server's YouTube connection itself needs attention.
function renderBanner() {
  const b = $('#banner');
  b.innerHTML = S.me?.channel?.broken
    ? `<div class="banner">The YouTube connection stopped working (Google revoked or expired it). Reconnect to keep controlling the channel.
       <button class="btn sm" data-do="reconnect">Reconnect YouTube</button></div>` : '';
}

function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), 7000);
}
// A dialog over the page. Escape, a click outside it, or a [data-a=no] button answers `cancel`;
// `setup(overlay, done)` wires up the rest and calls done(value).
function openModal(html, cancel, setup) {
  return new Promise(resolve => {
    const o = document.createElement('div');
    o.className = 'modal'; o.innerHTML = html;
    const done = v => { o.remove(); document.removeEventListener('keydown', key); resolve(v); };
    const key = e => { if (e.key === 'Escape') done(cancel); };
    document.addEventListener('keydown', key);
    o.onclick = e => { if (e.target === o || e.target.closest('[data-a=no]')) done(cancel); };
    document.body.appendChild(o);
    setup(o, done);
  });
}
async function copyText(button, text, failed) {
  try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; setTimeout(() => button.textContent = 'Copy', 1500); }
  catch { toast(failed); }
}
// unfinished broadcasts that use a stream key
const boundTo = (broadcasts, streamId) => broadcasts.filter(b => b.contentDetails?.boundStreamId === streamId && b.status?.lifeCycleStatus !== 'complete');

// =====================================================================
//  Router
// =====================================================================
const V = () => $('#view');
const views = {};
let nav = 0;   // counts page changes
// call when a page starts loading; the result says whether it is still the page being shown
const pageGuard = () => { const me = nav; return () => me === nav; };
function route() {
  nav++;
  const [name, arg] = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('/');
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.dataset.r === (name === 'broadcast' ? 'broadcasts' : name)));
  if (name !== 'music') muStopListening();

  if (name !== 'rundown' && name !== 'chapters') rdStop();
  const fn = views[name] || views.dashboard;
  if (!S.me) { signInView(); return; }
  const here = pageGuard();
  Promise.resolve(fn(arg)).catch(e => { if (here() || e instanceof AuthError) showError(e); });
}
window.addEventListener('hashchange', route);
function showError(e) {
  if (e instanceof AuthError) { signInView(e.message); return; }
  let hint = '';
  if (e.reason === 'accessNotConfigured' || /has not been used|is disabled/i.test(e.message))
    hint = '<p class="note">Enable this API in Google Cloud → APIs &amp; Services → Library, wait a minute, then try again.</p>';
  if (e.reason === 'quotaExceeded') hint = '<p class="note">The daily YouTube API quota is used up. It resets at midnight Pacific time.</p>';
  V().innerHTML = `<div class="page"><div class="card"><div class="err">${esc(e.message)}</div>${hint}</div></div>`;
}
function signInView(msg) {
  const a = S.authInfo || {};
  V().innerHTML = `<div class="page"><h1>Sign in</h1>
    <p class="sub">Sign in with a Google account that manages the YouTube channel.</p>
    <div class="card">${msg ? `<p class="err">${esc(msg)}</p>` : ''}
      ${a.error ? '<p class="err">Can\'t reach the control-room server. Check that it\'s running, then reload.</p>'
        : a.configured === false ? '<p class="err">Sign-in isn\'t set up on the server yet (the Google client secret is missing).</p>' : ''}
      <button class="btn primary" data-do="signIn">Sign in with Google</button>
      <button class="btn ghost" data-do="showWelcome">Google setup guide</button>
      <p class="note" style="margin-top:12px">${a.channelConnected === false
        ? 'The first sign-in connects your YouTube channel to this control room (the server only accepts the channel approved in its settings). Pick the account (or Brand Account) that owns the channel and leave every permission box ticked.'
        : `You'll stay signed in on this browser for up to ${Number(a.sessionDays) || 7} days. The YouTube connection itself never times out during a show.`}</p></div></div>`;
}
const loading = (title, wide) => { V().innerHTML = `<div class="page${wide ? ' wide' : ''}"><h1>${esc(title)}</h1><p class="sub">Loading…</p></div>`; };

// =====================================================================
//  Dashboard
// =====================================================================
views.dashboard = async () => {
  const here = pageGuard();
  loading('Dashboard');
  const [ch, bcs] = await Promise.all([getChannel(), getBroadcasts().catch(() => [])]);
  const live = bcs.filter(isLive), next = bcs.find(isUpcoming);
  const st = ch?.statistics || {};
  if (!here()) return;
  V().innerHTML = `<div class="page">
    <div class="bar" style="justify-content:space-between"><h1>Dashboard</h1>
      <button class="btn primary" data-do="newLivestream">+ New livestream</button></div><p class="sub">${esc(ch?.snippet?.title)} ${ch?.snippet?.customUrl ? '· ' + esc(ch.snippet.customUrl) : ''}</p>
    ${live.map(b => bcCard(b, 'On air now')).join('')}
    ${!live.length && next ? bcCard(next, 'Next up') : ''}
    ${!live.length && !next ? '<div class="card muted">Nothing live or scheduled. <a href="#/broadcasts">See all broadcasts</a></div>' : ''}
    <h2>Channel</h2>
    <div class="tiles">
      <div class="tile"><div class="l">Subscribers</div><div class="v">${st.hiddenSubscriberCount ? 'Hidden' : compact(st.subscriberCount)}</div></div>
      <div class="tile"><div class="l">Total views</div><div class="v">${compact(st.viewCount)}</div></div>
      <div class="tile"><div class="l">Videos</div><div class="v">${num(st.videoCount)}</div></div>
    </div>
    <h2>Account</h2>
    <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <div><div id="who" class="muted">Signed out</div><div id="quota" class="note">Quota used: 0 units</div></div>
      <button class="btn sm" id="authBtn">Sign in</button>
    </div>
  </div>`;
  renderAuth(); renderQuota();
};
function bcCard(b, label) {
  const sn = b.snippet, mon = S.chat.running && S.chat.broadcast?.id === b.id;
  const when = isLive(b) || b.status?.lifeCycleStatus === 'complete'
    ? `started ${fmtDate(sn.actualStartTime || sn.scheduledStartTime)}` : `scheduled ${fmtDate(sn.scheduledStartTime)}`;
  return `<div class="card bc">
    <a href="#/broadcast/${esc(b.id)}"><img class="th" src="${esc(thumb(sn))}" alt=""></a>
    <div>${label ? `<div class="note" style="margin-bottom:2px">${esc(label)}</div>` : ''}
      <div class="t"><a href="#/broadcast/${esc(b.id)}" style="color:inherit">${esc(sn.title)}</a></div>
      <div class="meta">${statusPill(b)} · ${esc(b.status?.privacyStatus)} · ${when}</div>
      ${mon ? '<div class="meta" style="margin-top:6px">Monitoring chat.</div>' : ''}
      <div class="actions">
        ${goLiveBtns(b)}${stopBtn(b)}
        ${sn.liveChatId && b.status?.lifeCycleStatus !== 'complete'
          ? (mon ? `<a class="btn" href="${CHAT_BOARD}">Monitoring chat — open</a>`
                 : `<button class="btn" data-do="startChatFor" data-id="${esc(b.id)}">Monitor chat</button>`) : ''}
        <a class="btn" href="#/broadcast/${esc(b.id)}">Details</a>
        <a class="btn" href="https://www.youtube.com/watch?v=${esc(b.id)}" target="_blank" rel="noopener">Watch on YouTube</a>
        ${deleteBtn(b)}
      </div></div></div>`;
}
const isTesting = b => ['testing', 'testStarting'].includes(b.status?.lifeCycleStatus);
// Live/testing broadcasts get a red "Stop livestream" (shown first); everything else can be deleted.
const stopBtn = b => isLive(b) || isTesting(b)
  ? `<button class="btn danger-solid" data-do="endBroadcast" data-id="${esc(b.id)}">■ Stop livestream</button>` : '';
const deleteBtn = b => isLive(b) || isTesting(b) ? ''
  : `<button class="btn danger" data-do="deleteBroadcast" data-id="${esc(b.id)}">Delete</button>`;

// =====================================================================
//  Go live / Start preview
// =====================================================================
const monitorOn = b => b.contentDetails?.monitorStream?.enableMonitorStream !== false;
function goLiveBtns(b) {
  const s = b.status?.lifeCycleStatus, id = esc(b.id);
  if (s === 'ready') return `<button class="btn go" data-do="goLive" data-id="${id}">▶ Go live</button>`
    + (monitorOn(b) ? `<button class="btn" data-do="startPreview" data-id="${id}">Start preview</button>` : '');
  if (s === 'testing') return `<button class="btn go" data-do="goLive" data-id="${id}">▶ Go live</button>`;
  if (s === 'created') return `<button class="btn go" disabled title="Bind a stream key to this broadcast first (in YouTube Studio)">▶ Go live</button>`;
  if (s === 'testStarting' || s === 'liveStarting') return `<span class="pill warn">Starting…</span>`;
  return '';
}
// A toast that stays up and can be updated while a multi-step action runs.
function progress(msg) {
  const t = document.createElement('div'), text = document.createElement('span'), stop = document.createElement('button');
  t.className = 'toast busy'; text.textContent = msg;
  stop.className = 'btn sm'; stop.textContent = 'Stop waiting'; stop.hidden = true;
  t.append(text, stop); document.body.appendChild(t);
  const p = { cancelled: false, set: m => { text.textContent = m; }, waiting: on => { stop.hidden = !on; }, close: () => t.remove() };
  stop.onclick = () => { p.cancelled = true; stop.disabled = true; p.set('Stopping…'); };
  return p;
}
const STOPPED = 'Stopped waiting. YouTube may still switch the broadcast, so check it before trying again.';
async function transition(id, to) {
  try { await api('liveBroadcasts/transition', { broadcastStatus: to, id, part: 'status' }, 1, 'POST'); }
  catch (e) { if (e.reason !== 'redundantTransition') throw e; }   // already there — fine
}
// Polls until the broadcast reaches one of `want` (YouTube takes a few seconds to switch).
async function waitForStatus(id, want, p, label) {
  const until = Date.now() + 90e3;
  p.waiting(true);
  try {
    while (Date.now() < until) {
      if (p.cancelled) throw new Error(STOPPED);
      const b = (await api('liveBroadcasts', { part: 'status', id })).items?.[0];
      const s = b?.status?.lifeCycleStatus;
      if (want.includes(s)) return b;
      if (s === 'complete' || s === 'revoked') throw new Error(`The broadcast ended up "${s}".`);
      if (!p.cancelled) p.set(`${label} (YouTube says: ${s})…`);
      await new Promise(r => setTimeout(r, 3000));
    }
    throw new Error('YouTube is taking longer than usual. Check the broadcast in a moment — it may still switch.');
  } finally { p.waiting(false); }
}
// Checks the bound stream key is receiving video; returns the stream or null (after explaining why).
async function encoderReady(b) {
  const sid = b.contentDetails?.boundStreamId;
  if (!sid) { toast('No stream key is bound to this broadcast. Bind one in YouTube Studio, then try again.'); return null; }
  const st = (await api('liveStreams', { part: 'status,snippet', id: sid })).items?.[0];
  const ss = st?.status?.streamStatus;
  if (ss !== 'active') {
    toast(`YouTube isn't receiving video on "${st?.snippet?.title || 'the stream key'}" yet (status: ${ss || 'unknown'}). Start your encoder, wait a few seconds, then try again.`);
    return null;
  }
  return st;
}
async function goLive(id) {
  let p;
  try {
    const b = (await api('liveBroadcasts', { part: 'snippet,status,contentDetails', id })).items?.[0];
    if (!b) { toast('Broadcast not found.'); return; }
    if (isLive(b)) { toast('It\'s already live.'); route(); return; }
    const st = await encoderReady(b); if (!st) return;
    const health = st.status?.healthStatus?.status;
    const ok = await confirmModal({
      title: 'Go live now?',
      body: `<b>${esc(b.snippet.title)}</b> will start for viewers (${esc(b.status?.privacyStatus)}).
        ${health && !['good', 'ok'].includes(health) ? `<br><br><span style="color:var(--amber)">YouTube rates the incoming stream health as <b>${esc(health)}</b>.</span>` : ''}`,
      confirmText: '▶ Go live' });
    if (!ok) return;
    p = progress('Going live…');
    if (b.status.lifeCycleStatus === 'ready' && monitorOn(b)) {
      // With the monitor stream on, YouTube requires a preview (testing) step before live.
      p.set('Starting preview first (YouTube requires it for this broadcast)…');
      await transition(id, 'testing');
      await waitForStatus(id, ['testing'], p, 'Starting preview');
    }
    p.set('Going live…');
    await transition(id, 'live');
    await waitForStatus(id, ['live'], p, 'Going live');
    p.close();
    toast(`"${b.snippet.title}" is LIVE.`);
    S.broadcasts = null; route();
  } catch (e) {
    p?.close();
    if (e instanceof AuthError) { showError(e); return; }
    toast(e.message === STOPPED ? STOPPED : e.reason === 'errorStreamInactive' ? 'YouTube stopped receiving video from the encoder. Check the encoder and try again.'
      : e.reason === 'invalidTransition' ? 'YouTube refused to go live from the broadcast\'s current state. Wait a few seconds and try again.'
      : 'Could not go live: ' + e.message);
    S.broadcasts = null; route();
  }
}
async function startPreview(id) {
  let p;
  try {
    const b = (await api('liveBroadcasts', { part: 'snippet,status,contentDetails', id })).items?.[0];
    if (!b) { toast('Broadcast not found.'); return; }
    if (!await encoderReady(b)) return;
    p = progress('Starting preview…');
    await transition(id, 'testing');
    await waitForStatus(id, ['testing'], p, 'Starting preview');
    p.close();
    toast(`Preview started for "${b.snippet.title}". Check it in YouTube Studio, then click ▶ Go live.`);
    S.broadcasts = null; route();
  } catch (e) {
    p?.close();
    if (e instanceof AuthError) { showError(e); return; }
    toast(e.message === STOPPED ? STOPPED : 'Could not start the preview: ' + e.message);
    S.broadcasts = null; route();
  }
}

// =====================================================================
//  New livestream (create broadcast → bind stream key → optional thumbnail)
// =====================================================================
const pad2 = n => String(n).padStart(2, '0');
const toLocalInput = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

function newLivestreamForm(streams) {
  const P = (() => { try { return JSON.parse(store.get('ytx.newLive', '{}')); } catch { return {}; } })();
  const soon = new Date(Date.now() + 30 * 60e3); soon.setMinutes(Math.ceil(soon.getMinutes() / 15) * 15, 0, 0);
  const active = streams.find(s => s.status?.streamStatus === 'active');
  const defKey = streams.some(s => s.id === P.streamId) ? P.streamId : active?.id || streams[0]?.id || '';
  const chk = (k, d) => (P[k] ?? d) ? 'checked' : '';
  return openModal(`<form class="dlg wide" role="dialog" aria-modal="true">
      <h3>New livestream</h3>
      <p>Creates the broadcast on YouTube and connects it to a stream key. You go live from the control room afterwards.</p>

      <label class="meta" for="nl-t">Title</label>
      <input id="nl-t" maxlength="100" required>
      <label class="meta" for="nl-d">Description <span class="dim">(optional)</span></label>
      <textarea id="nl-d" maxlength="5000" placeholder="Shown under the video on YouTube"></textarea>

      <label class="meta">When</label>
      <div class="radios"><label><input type="radio" name="nl-when" value="now" checked> Now (go live when ready)</label>
        <label><input type="radio" name="nl-when" value="later"> Schedule for later</label></div>
      <input id="nl-at" type="datetime-local" value="${toLocalInput(soon)}" style="display:none">

      <div class="grid2">
        <div><label class="meta" for="nl-p">Privacy</label>
          <select id="nl-p">${['public', 'unlisted', 'private'].map(v => `<option value="${v}" ${(P.privacy || 'public') === v ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`).join('')}</select></div>
        <div><label class="meta" for="nl-l">Latency</label>
          <select id="nl-l">${[['normal', 'Normal (best quality)'], ['low', 'Low'], ['ultraLow', 'Ultra-low (best for chat)']].map(([v, l]) =>
            `<option value="${v}" ${(P.latency || 'low') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      </div>

      <label class="meta" for="nl-k">Stream key</label>
      <select id="nl-k">${streams.map(s => `<option value="${esc(s.id)}" ${s.id === defKey ? 'selected' : ''}>${esc(s.snippet.title)} — ${
          s.status?.streamStatus === 'active' ? '● receiving video now' : 'idle'} (${esc(s.cdn?.resolution || '')})</option>`).join('')}
        <option value="" ${!defKey ? 'selected' : ''}>Don't connect a key yet</option></select>
      ${streams.length ? '' : '<div class="hint">You have no stream keys yet — make one on the Streams &amp; keys page.</div>'}

      <label class="meta">Options</label>
      <div class="checks">
        <label><input type="checkbox" id="nl-dvr" ${chk('dvr', true)}> Viewers can rewind (DVR)</label>
        <label><input type="checkbox" id="nl-as" ${chk('autoStart', false)}> Go live automatically when the encoder starts</label>
        <label><input type="checkbox" id="nl-ae" ${chk('autoStop', true)}> End automatically when the encoder stops</label>
        <label><input type="checkbox" id="nl-pv" ${chk('preview', false)}> Preview step before going live</label>
      </div>

      <label class="meta">Made for kids?</label>
      <div class="radios"><label><input type="radio" name="nl-kids" value="no" ${P.kids ? '' : 'checked'}> No</label>
        <label><input type="radio" name="nl-kids" value="yes" ${P.kids ? 'checked' : ''}> Yes</label></div>

      <label class="meta" for="nl-th">Thumbnail <span class="dim">(optional, JPEG or PNG, up to 2 MB, 1280×720 recommended)</span></label>
      <input id="nl-th" type="file" accept="image/jpeg,image/png">

      <div class="err" id="nl-err" style="margin-bottom:10px"></div>
      <div class="bar" style="justify-content:flex-end"><button type="button" class="btn" data-a="no">Cancel</button>
        <button type="submit" class="btn primary" disabled>Create livestream</button></div></form>`, null, (o, done) => {
    const $o = s => o.querySelector(s);
    const go = $o('[type=submit]'), t = $o('#nl-t'), at = $o('#nl-at'), err = $o('#nl-err');
    t.oninput = () => go.disabled = !t.value.trim();
    o.querySelectorAll('[name=nl-when]').forEach(r => r.onchange = () => at.style.display = $o('[name=nl-when]:checked').value === 'later' ? '' : 'none');
    $o('form').onsubmit = e => {
      e.preventDefault(); err.textContent = '';
      const later = $o('[name=nl-when]:checked').value === 'later';
      const when = later ? new Date(at.value) : new Date(Date.now() + 60e3);
      if (later && (!at.value || isNaN(when) || when < Date.now())) { err.textContent = 'Pick a start time in the future.'; return; }
      const file = $o('#nl-th').files[0];
      if (file && (!/^image\/(jpeg|png)$/.test(file.type) || file.size > 2 * 1024 * 1024)) { err.textContent = 'The thumbnail must be a JPEG or PNG under 2 MB.'; return; }
      const v = { title: t.value.trim(), description: $o('#nl-d').value.trim(), start: when.toISOString(), later,
        privacy: $o('#nl-p').value, latency: $o('#nl-l').value, streamId: $o('#nl-k').value,
        dvr: $o('#nl-dvr').checked, autoStart: $o('#nl-as').checked, autoStop: $o('#nl-ae').checked, preview: $o('#nl-pv').checked,
        kids: $o('[name=nl-kids]:checked').value === 'yes', file };
      const { title, description, start, later: _l, file: _f, ...prefs } = v;   // remember settings, not the content
      store.set('ytx.newLive', JSON.stringify(prefs));
      done(v);
    };
    t.focus();
  });
}

async function newLivestream() {
  let p, created;
  try {
    const streams = (await api('liveStreams', { part: 'snippet,cdn,status', mine: 'true', maxResults: 50 })).items || [];
    const v = await newLivestreamForm(streams);
    if (!v) return;
    p = progress('Creating the livestream…');
    created = await api('liveBroadcasts', { part: 'snippet,status,contentDetails' }, 1, 'POST', {
      snippet: { title: v.title, description: v.description, scheduledStartTime: v.start },
      status: { privacyStatus: v.privacy, selfDeclaredMadeForKids: v.kids },
      contentDetails: { enableDvr: v.dvr, enableAutoStart: v.autoStart, enableAutoStop: v.autoStop, latencyPreference: v.latency,
        monitorStream: { enableMonitorStream: v.preview, broadcastStreamDelayMs: 0 } },
    });
    const problems = [];
    if (v.streamId) {
      p.set('Connecting the stream key…');
      try { await api('liveBroadcasts/bind', { id: created.id, streamId: v.streamId, part: 'id,contentDetails' }, 1, 'POST'); }
      catch (e) { problems.push('the stream key couldn\'t be connected (' + e.message + ') — connect one in YouTube Studio'); }
    }
    if (v.file) {
      p.set('Uploading the thumbnail…');
      const r = await fetch('/api/ytu/thumbnails/set?videoId=' + encodeURIComponent(created.id), { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': v.file.type }, body: v.file });
      addQuota(50);
      if (!r.ok) {
        const b = await r.json().catch(() => ({}));
        const reason = b.error?.errors?.[0]?.reason;
        problems.push(reason === 'forbidden' || /verif|permission/i.test(b.error?.message || '')
          ? 'the thumbnail wasn\'t accepted — custom thumbnails need a verified YouTube channel'
          : 'the thumbnail upload failed (' + (b.error?.message || r.status) + ')');
      }
    }
    p.close();
    toast(problems.length ? `Created "${v.title}", but ${problems.join('; ')}.`
      : `Created "${v.title}".${v.later ? ` Scheduled for ${fmtDate(v.start)}.` : ' Start your encoder, then click ▶ Go live.'}`);
    S.broadcasts = null;
    location.hash = '#/broadcast/' + created.id;
  } catch (e) {
    p?.close();
    if (e instanceof AuthError) { showError(e); return; }
    toast(e.reason === 'liveStreamingNotEnabled'
      ? 'Live streaming isn\'t enabled on this channel. Turn it on in YouTube Studio (it can take up to 24 hours).'
      : 'Could not create the livestream: ' + e.message);
  }
}

// Ends a live (or testing) broadcast on YouTube — same as "End stream" in Studio.
async function endBroadcast(id) {
  try {
    const b = (await api('liveBroadcasts', { part: 'snippet,status,contentDetails', id })).items?.[0];
    if (!b) { toast('Broadcast not found.'); return; }
    if (!isLive(b) && !isTesting(b)) { toast(`"${b.snippet.title}" isn't live (status: ${b.status?.lifeCycleStatus}).`); route(); return; }
    const ok = await confirmModal({
      title: 'Stop this livestream?',
      body: `<b>${esc(b.snippet.title)}</b> will go off the air for viewers right now, the same as <b>End stream</b> in YouTube Studio.
        This broadcast can't go live again afterwards (the recording stays on your channel).${b.contentDetails?.enableAutoStop ? '' : '<br><br>Remember to stop your encoder too.'}`,
      confirmText: 'Stop livestream',
      typeToConfirm: 'STOP',
    });
    if (!ok) return;
    await api('liveBroadcasts/transition', { broadcastStatus: 'complete', id, part: 'status' }, 1, 'POST');
    toast(`Stopped the livestream "${b.snippet.title}".`);
    if (S.chat.broadcast?.id === id) { stopChat(); S.chat.ended = true; S.chat.error = null; }   // no point reading its chat any more
    S.broadcasts = null;   // force a fresh list
    route();
  } catch (e) {
    if (e instanceof AuthError) { showError(e); return; }
    toast(e.reason === 'invalidTransition'
      ? 'YouTube refused to end it from its current state. Try again in a few seconds, or end it in YouTube Studio.'
      : 'Could not end the broadcast: ' + e.message);
  }
}

// =====================================================================
//  Delete a broadcast (needs the manage permission; asked for on first use)
// =====================================================================
function confirmModal({ title, body, confirmText, typeToConfirm }) {
  return openModal(`<div class="dlg" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3><p>${body}</p>
      ${typeToConfirm ? `<label class="meta" for="mconf">Type <b>${esc(typeToConfirm)}</b> to confirm</label><input id="mconf" autocomplete="off" spellcheck="false">` : ''}
      <div class="bar" style="justify-content:flex-end"><button class="btn" data-a="no">Cancel</button>
        <button class="btn danger-solid" data-a="yes" ${typeToConfirm ? 'disabled' : ''}>${esc(confirmText)}</button></div></div>`, false, (o, done) => {
    const inp = o.querySelector('#mconf'), yes = o.querySelector('[data-a=yes]');
    yes.onclick = () => done(true);
    if (inp) { inp.oninput = () => yes.disabled = inp.value.trim() !== typeToConfirm; inp.focus(); } else o.querySelector('[data-a=no]').focus();
  });
}

async function deleteBroadcast(id) {
  try {
    let b = (S.broadcasts || []).find(x => x.id === id);
    if (!b) b = (await api('liveBroadcasts', { part: 'snippet,status', id })).items?.[0];
    if (!b) { toast('Broadcast not found — it may already be deleted.'); return; }
    if (isLive(b)) { toast('This broadcast is live. Stop the livestream before deleting it.'); return; }
    const complete = b.status?.lifeCycleStatus === 'complete';
    const ok = await confirmModal({
      title: 'Delete this broadcast?',
      body: complete
        ? `<b>${esc(b.snippet.title)}</b> has already aired. Deleting it also deletes its recorded video from YouTube, with its views and comments. This can't be undone.`
        : `<b>${esc(b.snippet.title)}</b> (${esc(fmtDate(b.snippet.scheduledStartTime))}) will be removed from YouTube. Your stream key isn't affected. This can't be undone.`,
      confirmText: complete ? 'Delete broadcast and video' : 'Delete broadcast',
      typeToConfirm: complete ? 'DELETE' : null,
    });
    if (!ok) return;
    await api('liveBroadcasts', { id }, 1, 'DELETE');
    if (S.chat.broadcast?.id === id) { stopChat(); S.chat.broadcast = null; S.chat.liveChatId = null; }
    S.broadcasts = (S.broadcasts || []).filter(x => x.id !== id);
    toast(`Deleted "${b.snippet.title}".`);
    if (location.hash.startsWith('#/broadcast/')) location.hash = '#/broadcasts'; else route();
  } catch (e) {
    if (e instanceof AuthError) { showError(e); return; }
    toast('Delete failed: ' + e.message);
  }
}

// =====================================================================
//  Live broadcasts list + detail
// =====================================================================
views.broadcasts = async (arg, force) => {
  if (arg === 'chat') return chatBoard();   // #/broadcasts/chat — the chat board for the broadcast being monitored
  const here = pageGuard();
  if (!S.broadcasts) loading('Live broadcasts');
  const bcs = await getBroadcasts(force);
  if (!here()) return;
  const c = S.chat, mon = c.broadcast && (c.running || c.all.length);
  V().innerHTML = `<div class="page">
    <div class="bar" style="justify-content:space-between"><h1>Live broadcasts</h1>
      <button class="btn primary" data-do="newLivestream">+ New livestream</button></div>
    <p class="sub">Check whether anything is live on your channel, then pick one to monitor chat from.</p>
    ${mon ? `<div class="card bar" style="justify-content:space-between;border-color:${c.running ? 'var(--green)' : 'var(--border)'}">
        <span>${c.running ? '<span class="pill ok">Monitoring chat</span>' : '<span class="pill">Chat stopped</span>'} <b>${esc(c.broadcast.snippet.title)}</b>
          <span class="meta">· ${c.running ? 'last update ' + fmtTime(c.lastPoll) : c.ended ? 'the livestream is over' : 'paused'} · ${num(c.all.length)} messages</span></span>
        <a class="btn primary" href="${CHAT_BOARD}">Open chat board</a></div>` : ''}
    <div class="card bar"><button class="btn primary" id="chk">Check for live broadcasts</button>
      <span class="meta">Last checked ${fmtTime(S.broadcastsAt)}</span></div>
    ${bcs.length ? bcs.map(b => bcCard(b)).join('') : '<div class="empty">No broadcasts found on this channel.</div>'}
  </div>`;
  $('#chk').onclick = async e => { e.target.disabled = true; e.target.textContent = 'Checking…'; await views.broadcasts(null, true).catch(showError); };
};

views.broadcast = async id => {
  if (!/^[\w-]+$/.test(id || '')) throw new Error('Broadcast not found.');   // it comes from the address bar
  const here = pageGuard();
  loading('Broadcast');
  const [b, v] = await Promise.all([
    api('liveBroadcasts', { part: 'snippet,contentDetails,status', id }).then(r => r.items?.[0]),
    api('videos', { part: 'liveStreamingDetails,statistics,status', id }).then(r => r.items?.[0]),
  ]);
  if (!here()) return;
  if (!b) throw new Error('Broadcast not found.');
  const sn = b.snippet, cd = b.contentDetails || {}, ls = v?.liveStreamingDetails || {};
  const mon = S.chat.running && S.chat.broadcast?.id === id;
  const start = ls.actualStartTime ? new Date(ls.actualStartTime) : null;
  const qs = S.chat.broadcast?.id === id ? S.chat.questions : [];
  V().innerHTML = `<div class="page">
    <a class="back" href="#/broadcasts">← All broadcasts</a>
    <h1>${esc(sn.title)}</h1>
    <p class="sub">${statusPill(b)} · ${esc(sn.channelTitle || S.channel?.snippet?.title || '')}</p>
    <div class="card bc">
      <img class="th" src="${esc(thumb(sn))}" alt="">
      <div>
        <dl class="kv">
          <dt>Video ID</dt><dd class="mono">${esc(id)}</dd>
          ${sn.liveChatId ? `<dt>Live chat ID</dt><dd class="mono">${esc(sn.liveChatId)}</dd>` : ''}
          <dt>Scheduled</dt><dd>${fmtDate(sn.scheduledStartTime)}</dd>
          <dt>Started</dt><dd>${fmtDate(ls.actualStartTime)}</dd>
          ${ls.actualEndTime ? `<dt>Ended</dt><dd>${fmtDate(ls.actualEndTime)}</dd>` : ''}
          ${ls.concurrentViewers ? `<dt>Watching now</dt><dd>${num(ls.concurrentViewers)}</dd>` : ''}
          <dt>Views · likes</dt><dd>${num(v?.statistics?.viewCount)} · ${num(v?.statistics?.likeCount)}</dd>
          <dt>Privacy</dt><dd>${esc(b.status?.privacyStatus)}${b.status?.selfDeclaredMadeForKids ? ' · made for kids' : ''}</dd>
          <dt>Latency · DVR</dt><dd>${esc(cd.latencyPreference || '—')} · ${cd.enableDvr ? 'on' : 'off'}</dd>
          <dt>Auto start / stop</dt><dd>${cd.enableAutoStart ? 'on' : 'off'} / ${cd.enableAutoStop ? 'on' : 'off'}</dd>
          <dt>Stream</dt><dd>${cd.boundStreamId ? `<span class="mono">${esc(cd.boundStreamId)}</span>` : '<span class="err">No stream bound</span>'}</dd>
          ${mon ? `<dt>Monitoring</dt><dd>Since ${fmtTime(S.chat.since)} · last poll ${fmtTime(S.chat.lastPoll)}</dd>` : ''}
        </dl>
        <div class="actions">
          ${goLiveBtns(b)}${stopBtn(b)}
          ${sn.liveChatId && b.status?.lifeCycleStatus !== 'complete'
            ? (mon ? `<a class="btn" href="${CHAT_BOARD}">Open chat</a>`
                   : `<button class="btn" data-do="startChatFor" data-id="${esc(id)}">Monitor chat</button>`) : ''}
          <a class="btn" href="https://www.youtube.com/watch?v=${esc(id)}" target="_blank" rel="noopener">Watch on YouTube</a>
          <a class="btn" href="https://studio.youtube.com/video/${esc(id)}/livestreaming" target="_blank" rel="noopener">Open in Studio</a>
          ${deleteBtn(b)}
        </div>
      </div>
    </div>
    <h2>Questions from chat <span class="muted" style="font-weight:500">(${qs.length})</span></h2>
    <div class="card qlist">${qs.length ? qs.map(m => `<div class="q"><span class="ts">${(start && hms(new Date(m.snippet.publishedAt) - start)) || fmtTime(m.snippet.publishedAt)}</span>
      <span><b>${esc(m.authorDetails.displayName)}</b> ${esc(msgText(m))}</span></div>`).join('')
      : `<div class="note">${mon ? 'No questions yet.' : 'Monitor this broadcast\'s chat to collect questions here.'}</div>`}</div>
  </div>`;
};

// =====================================================================
//  Chat monitoring
// =====================================================================
const msgText = m => {
  const s = m.snippet;
  if (s.type === 'superChatEvent') return s.superChatDetails?.userComment || '';
  if (s.type === 'superStickerEvent') return s.superStickerDetails?.superStickerMetadata?.altText || '';
  if (s.type === 'memberMilestoneChatEvent') return s.memberMilestoneChatDetails?.userComment || '';
  return s.textMessageDetails?.messageText || s.displayMessage || '';
};
const isQuestion = m => m.snippet.type === 'textMessageEvent' && (/\?/.test(msgText(m)) || /^\s*q\s*[:\-.]/i.test(msgText(m)));
const SUPER_TYPES = ['superChatEvent', 'superStickerEvent', 'newSponsorEvent', 'memberMilestoneChatEvent', 'membershipGiftingEvent', 'giftMembershipReceivedEvent'];

async function startChatFor(id) {
  try {
    const bcs = await getBroadcasts();
    let b = bcs.find(x => x.id === id);
    if (!b) b = (await api('liveBroadcasts', { part: 'snippet,contentDetails,status', id })).items?.[0];
    if (!b?.snippet?.liveChatId) { toast('That broadcast has no live chat.'); return; }
    stopChat();
    const sameChat = S.chat.liveChatId === b.snippet.liveChatId;
    Object.assign(S.chat, { broadcast: b, liveChatId: b.snippet.liveChatId, running: true, error: null, ended: false, statusAt: 0, since: new Date(),
      ...(sameChat ? {} : { pageToken: null, ids: new Set(), all: [], questions: [], newViewers: [], supers: [], seeded: false,
            clicked: new Set(store.sget('ytx.clicked.' + b.snippet.liveChatId) || []) }) });
    const key = 'ytx.seen.' + (S.channel?.id || 'x');
    S.chat.seenKey = key;
    try { S.chat.seen = new Set(JSON.parse(store.get(key, '[]'))); } catch { S.chat.seen = new Set(); }
    if (onChatBoard()) route(); else location.hash = CHAT_BOARD;   // changing the address draws the board
    runChat();
  } catch (e) { showError(e); }
}
// `gen` changes with every stop, so a request still in flight from before knows to give up
function stopChat() {
  const c = S.chat; flushSeen();
  clearTimeout(c.timer); clearTimeout(c.watch); c.es?.close();
  c.timer = c.watch = c.es = null; c.running = false; c.gen++;
}
// The livestream is over: stop polling (saves quota) and say so. The board keeps its messages.
function chatOver() {
  const c = S.chat, was = c.running;
  stopChat(); c.error = null; c.ended = true;
  if (c.broadcast?.status) c.broadcast.status.lifeCycleStatus = 'complete';
  if (was) toast('The livestream is over, so chat monitoring stopped.');
  if (onChatBoard()) chatBoard();
}

// Adds messages to the board's lists, whichever way they arrived.
function addMessages(items) {
  const c = S.chat;
  const firstSession = c.seen.size === 0 && !c.seeded;
  let newAuthor = false;
  for (const m of items) {
    if (c.ids.has(m.id)) continue;   // a reconnect sends recent messages again
    c.ids.add(m.id);
    m._n = ++c.seq;   // running number: the board draws "newer than the last one shown", so trimming old messages never stalls it
    c.all.push(m);
    if (isQuestion(m)) c.questions.push(m);
    if (SUPER_TYPES.includes(m.snippet.type)) c.supers.push(m);
    const aid = m.authorDetails?.channelId;
    if (aid && !c.seen.has(aid)) { c.seen.add(aid); newAuthor = true; if (!firstSession && !m.authorDetails.isChatOwner) c.newViewers.push(m); }
  }
  // keep memory bounded on long shows (the columns only ever show the newest MAX_SHOWN)
  if (c.ids.size > 5000) c.ids = new Set([...c.ids].slice(-4000));
  if (c.seen.size > 25000) c.seen = new Set([...c.seen].slice(-20000));
  for (const [k, max] of [['all', 2000], ['questions', 1000], ['newViewers', 1000], ['supers', 1000]]) if (c[k].length > max) c[k].splice(0, c[k].length - max);
  if (newAuthor) seenDirty = true;   // saved by flushSeen, not on every new chatter
}
// the list of people seen is large, so it is written at most every 30 s, and when chat stops or the page closes
let seenDirty = false;
function flushSeen() { const c = S.chat; if (seenDirty && c.seen && c.seenKey) { seenDirty = false; store.set(c.seenKey, JSON.stringify([...c.seen].slice(-20000))); } }
setInterval(flushSeen, 30e3); addEventListener('pagehide', flushSeen);
function drawChat() {
  if (!onChatBoard() || !$('#c-all')) return;
  renderChatBoard();
  // ask the server how many overlays are open at most every 30 s, not on every chat update
  if (Date.now() - (OV.checkedAt || 0) > 30e3) refreshOverlayStatus(); else drawOverlayStatus();
}
// YouTube keeps the chat open for a while after a stream ends, so also watch the broadcast itself (1 unit a minute).
// Returns true when the broadcast is over.
async function broadcastOver() {
  const c = S.chat, gen = c.gen;
  c.statusAt = Date.now();
  const b = (await api('liveBroadcasts', { part: 'status', id: c.broadcast.id })).items?.[0];
  if (gen !== c.gen) return false;
  if (b) c.broadcast.status = b.status;
  return !b || ['complete', 'revoked'].includes(b.status?.lifeCycleStatus);
}

// Starts reading the chat: as a stream, falling back to polling if that doesn't work.
function runChat() {
  const c = S.chat;
  c.mode = 'stream';
  streamChat();
}
function pollInstead(why) {
  const c = S.chat;
  if (!c.running) return;
  clearTimeout(c.watch); c.es?.close(); c.es = null;
  c.mode = 'poll';
  toast(`Live chat streaming isn't working${why ? ' (' + why + ')' : ''}, so chat now updates every ${c.interval} seconds.`);
  if (onChatBoard()) chatBoard();
  pollChat();
}
function streamChat(attempt = 0) {
  const c = S.chat; if (!c.running) return;
  const gen = c.gen, stale = () => gen !== c.gen;
  const es = c.es = new EventSource('/api/chat/stream?liveChatId=' + encodeURIComponent(c.liveChatId));
  es.addEventListener('hello', e => { if (!stale()) c.unitsSeen = JSON.parse(e.data).units; });
  es.addEventListener('messages', e => {
    if (stale()) return;
    attempt = 0; addMessages(JSON.parse(e.data).items); c.lastPoll = new Date(); c.error = null; drawChat();
  });
  es.addEventListener('status', e => {
    if (stale()) return;
    const s = JSON.parse(e.data);
    if (s.units > c.unitsSeen) addQuota(s.units - c.unitsSeen);
    c.unitsSeen = s.units;
    if (s.ready) { c.seeded = true; c.lastPoll = new Date(); c.error = null; attempt = 0; }
    if (s.state === 'ended') return chatOver();
    if (s.state === 'failed') return pollInstead(s.error);
    if (s.state === 'quota') { c.error = 'The daily YouTube API quota is used up. It resets at midnight Pacific time.'; stopChat(); if (onChatBoard()) chatBoard(); return; }
    drawChat();
  });
  es.onerror = () => {
    if (stale()) return;
    if (es.readyState !== EventSource.CLOSED) { c.error = 'Reconnecting to the control-room server…'; drawChat(); return; }
    // the server refused the stream (signed out, switched off, or restarting)
    loadMe().then(me => {
      if (stale()) return;
      if (!me) { setSignedOut(); signInView('Your session ended. Sign in again to continue.'); return; }
      const down = !!S.authInfo?.error;   // the whole server is away: keep trying, polling wouldn't work either
      if (!down && attempt >= 2) return pollInstead();
      if (down) { c.error = 'Can\'t reach the control-room server. Trying again…'; drawChat(); }
      c.timer = setTimeout(() => { if (!stale()) streamChat(down ? attempt : attempt + 1); }, 5000);
    });
  };
  const replaced = () => stale() || c.es !== es;   // a reconnect starts its own check
  const check = async () => {
    if (replaced()) return;
    try { if (await broadcastOver()) { if (!stale()) chatOver(); return; } }
    catch (e) { if (e instanceof AuthError) { showError(e); return; } }
    if (!replaced()) c.watch = setTimeout(check, 60e3);
  };
  clearTimeout(c.watch); c.watch = setTimeout(check, 60e3);
  drawChat();
}

async function pollChat() {
  const c = S.chat; if (!c.running) return;
  const gen = c.gen, stale = () => gen !== c.gen;
  clearTimeout(c.timer);
  let wait = c.interval * 1000;
  try {
    const r = await api('liveChat/messages', { liveChatId: c.liveChatId, part: 'snippet,authorDetails', maxResults: 2000, pageToken: c.pageToken }, CHAT_COST);
    if (stale()) return;
    c.pageToken = r.nextPageToken; c.lastPoll = new Date(); c.error = null;
    addMessages(r.items || []);
    c.seeded = true;
    if (r.offlineAt) { chatOver(); return; }
    wait = Math.max(wait, r.pollingIntervalMillis || 0);
    if (Date.now() - (c.statusAt || 0) > 60e3) {
      const over = await broadcastOver();
      if (stale()) return;
      if (over) { chatOver(); return; }
    }
  } catch (e) {
    if (e instanceof AuthError) { showError(e); return; }
    if (stale()) return;
    if (e.reason === 'liveChatEnded' || e.reason === 'liveChatNotFound') { chatOver(); return; }
    c.error = e.message;
    if (e.reason === 'quotaExceeded') stopChat();
    else wait = Math.max(wait, 30e3);
  }
  drawChat();
  if (c.running) c.timer = setTimeout(pollChat, wait);
}

// The chat board lives under Live broadcasts (#/broadcasts/chat). Old #/chat links land here too.
views.chat = () => { location.hash = S.chat.broadcast ? '#/broadcasts/chat' : '#/broadcasts'; };
const CHAT_BOARD = '#/broadcasts/chat';
const onChatBoard = () => location.hash.startsWith(CHAT_BOARD);

async function chatBoard() {
  const c = S.chat;
  if (!c.broadcast) { location.hash = '#/broadcasts'; return; }   // nothing picked yet: choose one from the list
  V().innerHTML = `<div class="page wide">
    <div class="bar" style="justify-content:space-between">
      <div><a class="back" href="#/broadcasts" style="margin-bottom:4px">← All broadcasts</a>
        <h1>Chat</h1><div class="meta">${statusPill(c.broadcast)} ${esc(c.broadcast.snippet.title)} · click a message to put it on screen <span class="dim">(click it again to take it off)</span></div></div>
      <div class="bar">
        <span class="meta" id="ovStatus"></span>
        <button class="btn" id="ovTest">Send a test message</button>
        <button class="btn" id="ovClear">Clear the screen</button>
        <a class="btn ghost" href="#/overlays" title="Overlay URLs and options">Overlays</a>
      </div>
    </div>
    <div class="bar" style="justify-content:space-between;margin-top:8px">
      <div class="meta" id="chatStatus"></div>
      <div class="bar">
        ${c.mode === 'poll' ? `<label class="meta">Every <select id="ivl">${[5, 10, 20, 30, 60].map(s => `<option value="${s}" ${s === c.interval ? 'selected' : ''}>${s}s</option>`).join('')}</select></label>` : '<span class="pill ok">Streaming</span>'}
        <span class="meta" id="rate" title="Each chat ${c.mode === 'poll' ? 'update' : 'stream connection (about every ' + STREAM_SECONDS + ' seconds)'} costs about ${CHAT_COST} units; your Google Cloud project gets 10,000 a day">${rateText(c.mode === 'poll' ? c.interval : STREAM_SECONDS)}</span>
        ${c.running ? '<button class="btn sm" id="stop" title="Stops reading chat here. The broadcast keeps going.">Stop chat monitoring</button>' : '<button class="btn sm" id="resume">Resume</button>'}
        <button class="btn sm" id="clr">Clear the board</button>
        <button class="btn sm ghost" id="chg">Change broadcast</button>
      </div>
    </div>
    <div class="board">
      ${[['all', 'Chat', 'tall'], ['q', 'Questions', 'tall'], ['new', 'New viewers', ''], ['sup', 'Super Chats &amp; members', '']].map(([id, label, cls]) =>
        `<div class="col ${cls}"><h3>${label}<span id="n-${id}"></span></h3><div class="msgs" id="c-${id}"></div>
          <button class="jump" id="j-${id}" hidden>↓ Latest</button></div>`).join('')}
    </div></div>`;
  for (const id of ['all', 'q', 'new', 'sup']) {
    const el = $('#c-' + id);
    el.addEventListener('scroll', () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      if (near !== c.follow[id]) { c.follow[id] = near; if (near) c.unseen[id] = 0; updateJump(id); }
    }, { passive: true });
    $('#j-' + id).onclick = () => { c.follow[id] = true; c.unseen[id] = 0; el.scrollTop = el.scrollHeight; updateJump(id); };
  }
  const iv = $('#ivl'); if (iv) iv.onchange = e => { c.interval = +e.target.value; store.set('ytx.chatInterval5', c.interval);
    $('#rate').innerHTML = rateText(c.interval); };
  const st = $('#stop'); if (st) st.onclick = () => { stopChat(); chatBoard(); };
  const rs = $('#resume'); if (rs) rs.onclick = () => { c.running = true; c.error = null; c.ended = false; c.statusAt = 0; runChat(); chatBoard(); };
  $('#clr').onclick = () => { c.all = []; c.questions = []; c.newViewers = []; c.supers = [];
    c.clicked = new Set(); store.sset('ytx.clicked.' + c.liveChatId, null);
    c.lastN = {}; c.unseen = {}; c.follow = { all: true, q: true, new: true, sup: true }; renderChatBoard(); };
  $('#chg').onclick = () => { stopChat(); c.broadcast = null; c.liveChatId = null; location.hash = '#/broadcasts'; };
  $('.board').onclick = e => { const el = e.target.closest('.msg'); if (el) onMessageClick(el.dataset.id); };
  $('#ovTest').onclick = () => sendTestMessage();
  $('#ovClear').onclick = () => clearScreen();
  renderChatBoard();
  refreshOverlayStatus();
};

// =====================================================================
//  On-screen overlay (relay at /overlay/api, overlay page at /overlay/)
// =====================================================================
// Your control-room sign-in is what allows changing the overlay (no separate key).
const OV = { viewers: null, onScreen: null, error: null };

async function ovCall(path, method = 'GET', payload) {
  if (!S.me) throw new Error('Sign in to control the on-screen overlay.');
  const { res, body } = await request('/overlay/api' + path, method, payload);
  if (res.status === 403) throw new Error('The overlay server didn\'t accept your sign-in. Reload the page and sign in again.');
  if (!res.ok) throw new Error('Overlay server error: ' + (body.error || res.status));
  if (body.viewers != null) OV.viewers = body.viewers;
  return body;
}
async function overlayInfo() {
  const r = await ovCall('/info');
  OV.onScreen = r.message?.id || null; OV.error = null; OV.roles = r.roles || null; OV.pages = r.pages || null;
  return r;
}
// Draws the overlay status pill and the ON SCREEN marker from what we already know.
function drawOverlayStatus() {
  const s = $('#ovStatus');
  if (s) s.innerHTML = OV.error ? `<span class="err">${esc(OV.error)}</span>`
    : OV.viewers == null ? 'Overlay: checking…'
    : `<span class="pill ${OV.viewers ? 'ok' : 'warn'}">${OV.viewers ? OV.viewers + ' overlay' + (OV.viewers === 1 ? '' : 's') + ' connected' : 'No overlay open'}</span>`;
  markOnScreen();
}
// Asks the relay for the current state, then draws.
function refreshOverlayStatus() {
  OV.checkedAt = Date.now();
  drawOverlayStatus();
  if (S.me) overlayInfo().catch(e => { OV.error = e.message; }).finally(drawOverlayStatus);
}
function markOnScreen() {
  document.querySelectorAll('.msg.onair').forEach(m => m.classList.remove('onair'));
  if (OV.onScreen) document.querySelectorAll(`.msg[data-id="${CSS.escape(OV.onScreen)}"]`).forEach(m => m.classList.add('onair'));
}
function findMsg(id) {
  const c = S.chat;
  return c.all.find(m => m.id === id) || c.supers.find(m => m.id === id) || c.newViewers.find(m => m.id === id) || c.questions.find(m => m.id === id);
}
function markClicked(id) {
  const c = S.chat; c.clicked.add(id);
  if (c.clicked.size > 2500) c.clicked = new Set([...c.clicked].slice(-2000));
  document.querySelectorAll(`.msg[data-id="${CSS.escape(id)}"]`).forEach(m => m.classList.add('clicked'));
  store.sset('ytx.clicked.' + c.liveChatId, [...c.clicked].slice(-2000));
}
async function onMessageClick(id) {
  if (OV.onScreen === id) { await clearScreen(); return; }        // second click takes it off screen
  markClicked(id);
  const m = findMsg(id); if (!m) return;
  const x = msgExtras(m), a = m.authorDetails;
  try {
    await ovCall('/show', 'POST', { id, author: a.displayName.replace(/^@/, ''), avatar: a.profileImageUrl, text: msgText(m),
      amount: x.amount, tag: x.tag, member: !!a.isChatSponsor, moderator: !!a.isChatModerator });
    OV.onScreen = id; OV.error = null;
    if (OV.viewers === 0) toast('Sent — but no overlay page is open right now. Get the overlay URL from the Overlays page.');
  } catch (e) { OV.error = e.message; toast(e.message); }
  drawOverlayStatus();
}
async function clearScreen() {
  try { await ovCall('/clear', 'POST'); OV.onScreen = null; OV.error = null; } catch (e) { OV.error = e.message; toast(e.message); }
  drawOverlayStatus();
}
// =====================================================================
//  Overlays — every on-screen page in one place: URLs, options, status, how to set them up
// =====================================================================
// A URL line with Copy / Open preview buttons
const urlRow = (url, extra = '') => `<div class="urlrow"><span class="mono">${esc(url)}</span>
  <div class="bar" style="margin-top:6px"><button class="btn sm" data-copy="${esc(url)}">Copy</button>
  <a class="btn sm" href="${esc(url)}" target="_blank" rel="noopener">Open preview</a>${extra}</div></div>`;
const optRow = (opt, what) => `<tr><td class="path">${opt}</td><td class="val">${what}</td></tr>`;

views.overlays = async () => {
  const here = pageGuard();
  loading('Overlays');
  let pages = null, err = null;
  try { [pages] = await Promise.all([overlayInfo().then(r => r.pages), lookCall('').catch(() => null)]); } catch (e) { err = e.message; }
  if (!here()) return;
  if (err) { V().innerHTML = `<div class="page"><h1>Overlays</h1><div class="card"><div class="err">${esc(err)}</div></div></div>`; return; }
  const host = `https://${location.host}`;
  const chat = `${host}/overlay/`, music = `${host}/overlay/music/`, rundown = `${host}/overlay/rundown/`, chapters = `${host}/overlay/chapters/`;
  const open = OV.viewers, np = pages?.total || 0, rp = OV.roles?.rundown || 0, cp = OV.roles?.chapters || 0, chatPages = Math.max(0, open - np - rp - cp);
  V().innerHTML = `<div class="page" style="max-width:900px">
    <h1>Overlays</h1>
    <p class="sub">The on-screen graphics are web pages. Add each one to your keyer (or OBS, vMix, TriCaster) as a browser source and the control room drives it.</p>

    <div class="card">
      <div class="bar"><span class="pill ${open ? 'ok' : 'warn'}">${open ? open + ' page' + (open === 1 ? '' : 's') + ' connected' : 'No overlay page open'}</span>
        <span class="meta">${open ? `${chatPages} chat · ${np} Now Playing · ${rp} Rundown · ${cp} Chapters${pages && np && !pages.sound ? ' <span style="color:var(--amber)">(all graphic-only, so no music will be heard)</span>' : ''}` : 'Nothing is showing the overlays right now.'}</span>
        <button class="btn sm ghost" id="ovRefresh" style="margin-left:auto">Refresh</button></div>
      <dl class="kv" style="margin-top:12px">
        <dt>Size</dt><dd>1920 × 1080 with a transparent background. Both overlays can share one browser source or have one each.</dd>
        <dt>HTTPS</dt><dd>The keyer must trust this server's certificate, or the pages won't load.</dd>
        <dt>Your own design</dt><dd>Each overlay can use a graphic you designed in <a href="https://ograf.ebu.io" target="_blank" rel="noopener">OGraf</a> instead of its card: press <b>Change look</b> under the overlay, choose or upload the graphic, and link its fields to what the overlay shows. The overlay keeps its address, so the keyer needs no change. Position and size options in the URL then don't apply — the graphic places itself.</dd>
        <dt>After an update</dt><dd>If an overlay looks old or blank after a change here, <b>refresh the browser source</b> on the keyer — it caches the page.</dd>
        <dt>Security</dt><dd>These URLs need no key, so anyone who can reach this server can <i>watch</i> the overlays and download the songs. Changing what's on screen needs a control-room sign-in.</dd>
      </dl>
    </div>

    <h2>Chapters overlay</h2>
    <div class="card">
      <p class="note" style="margin-top:0">A lower third with the current chapter's title, like Now Playing. It stays up until you hide it. Write the chapters on the <a href="#/chapters">Chapters</a> page; show, hide and change them there or with <a href="#/api">API calls</a>.</p>
      <dl class="kv">
        <dt>URL</dt><dd>${urlRow(chapters)}</dd>
        <dt>Look</dt><dd id="look-chapters"><span class="meta">Loading…</span></dd>
        <dt>Position</dt><dd>Bottom-left, 45 px from the edges, as wide as the title needs (up to 1500 px). Long titles end in “…”.</dd>
      </dl>
      <h3 class="h3">Options <span class="meta">— add to the end of the URL</span></h3>
      <table>${[
        ['?pos=bottom-right', 'Where it appears: <b>bottom-left</b> (default), bottom-center, bottom-right, top-left, top-center, top-right'],
        ['?scale=0.8', 'Make it smaller or larger: 0.8 = 80%, 1.25 = 125%'],
        ['?label=Chapter', 'A small label above the title (none by default)'],
      ].map(r => optRow(...r)).join('')}</table>
    </div>

    <h2>Chat overlay</h2>
    <div class="card">
      <p class="note" style="margin-top:0">Shows a chat message on screen. On the chat board (<a href="#/broadcasts">Live broadcasts</a> → Monitor chat), click a message to put it on screen and click it again to take it off. It's a dark card with a red edge; Super Chats get a gold edge and new members a green one.</p>
      <dl class="kv">
        <dt>URL</dt><dd>${urlRow(chat, '<button class="btn sm" id="ovTest">Send a test message</button><button class="btn sm" id="ovClear">Clear the screen</button>')}</dd>
        <dt>Look</dt><dd id="look-chat"><span class="meta">Loading…</span></dd>
        <dt>Position</dt><dd>Bottom-left, 45 px from the edges. The card is as wide as the message needs, up to the full screen width, and shows up to 4 lines.</dd>
      </dl>
      <h3 class="h3">Options <span class="meta">— add to the end of the URL</span></h3>
      <table>${[
        ['?pos=bottom-center', 'Where it appears: <b>bottom-left</b> (default), bottom-center, bottom-right, top-left, top-right'],
        ['?hide=15', 'Take the message off screen by itself after 15 seconds (any number). Default: stays until you clear it or click another'],
        ['?scale=0.8', 'Make it smaller or larger: 0.8 = 80%, 1.25 = 125%'],
      ].map(r => optRow(...r)).join('')}</table>
    </div>

    <h2>Now Playing overlay</h2>
    <div class="card">
      <p class="note" style="margin-top:0">Plays the music from the <a href="#/music">Music</a> page and shows the song on screen while it plays. The graphic hides when the music is paused or stopped.</p>
      <dl class="kv">
        <dt>URL</dt><dd>${urlRow(music)}</dd>
        <dt>Look</dt><dd id="look-music"><span class="meta">Loading…</span></dd>
        <dt>Position</dt><dd>Bottom-left — the same corner as the chat overlay. If a song can be playing while a chat message is on screen, move one of them with <span class="mono">?pos=</span>.</dd>
        <dt>Size</dt><dd>A fixed 875 × 196 card. Long song names shrink to fit on one line.</dd>
        <dt>Sound</dt><dd><b>This page plays the audio</b>, so turn on audio for its browser source in the keyer — or open the page on any computer whose sound goes to your mixer.
          If the browser blocks sound, the page shows a red “click here” note: click it once, or start the browser with <span class="mono">--autoplay-policy=no-user-gesture-required</span>.<br>
          If several Now Playing pages are open, only <b>one</b> plays the sound (the others show the graphic only), so the music is never doubled.</dd>
      </dl>
      <h3 class="h3">Options <span class="meta">— add to the end of the URL</span></h3>
      <table>${[
        ['?pos=top-left', 'Where it appears: <b>bottom-left</b> (default), bottom-center, bottom-right, top-left, top-right'],
        ['?scale=0.8', 'Make it smaller or larger: 0.8 = 80%, 1.25 = 125%'],
        ['?audio=0', 'Graphic only, no sound — for a second copy of the page, or when another machine plays the audio'],
        ['?graphic=0', 'Sound only, nothing on screen — for a page that only feeds the mixer'],
      ].map(r => optRow(...r)).join('')}</table>
      <p class="note">Options can be combined, e.g. <span class="mono">…?pos=top-left&amp;scale=0.9</span> (the first option starts with <span class="mono">?</span>, the rest with <span class="mono">&amp;</span>).</p>
    </div>

    <h2>Rundown overlay</h2>
    <div class="card">
      <p class="note" style="margin-top:0">The show's topics in order, with the live one highlighted. Write the list on the <a href="#/rundown">Rundown</a> page; move through it there or with <a href="#/api">API calls</a>.</p>
      <dl class="kv">
        <dt>URL</dt><dd>${urlRow(rundown)}</dd>
        <dt>Look</dt><dd id="look-rundown"><span class="meta">Loading…</span></dd>
        <dt>Position</dt><dd>Top-left, 45 px from the edges. The card is 720 px wide and shows up to 8 topics.</dd>
      </dl>
      <h3 class="h3">Options <span class="meta">— add to the end of the URL</span></h3>
      <table>${[
        ['?pos=top-right', 'Where it appears: <b>top-left</b> (default), top-center, top-right, bottom-left, bottom-center, bottom-right'],
        ['?scale=0.8', 'Make it smaller or larger: 0.8 = 80%, 1.25 = 125%'],
        ['?max=5', 'Most topics shown at once (default 8). A longer list scrolls to keep the live topic in view'],
      ].map(r => optRow(...r)).join('')}</table>
    </div>
  </div>`;
  V().querySelectorAll('[data-copy]').forEach(b => b.onclick = () => copyText(b, b.dataset.copy, 'Copy failed — select the URL and copy it by hand.'));
  $('#ovTest').onclick = () => sendTestMessage();
  $('#ovClear').onclick = async () => { await clearScreen(); toast('Screen cleared.'); };
  $('#ovRefresh').onclick = () => views.overlays();
  Object.keys(LOOK_GUESS).forEach(drawLook);
};

// =====================================================================
//  Overlay looks — a built-in overlay can use an OGraf graphic instead of its classic card. The overlay's own values
//  (the message, the song, the chapter…) are linked to the graphic's fields; the overlay page then runs the graphic.
// =====================================================================
const LK = { overlays: null, graphics: [] };
async function lookCall(path, method = 'GET', payload) {
  const b = await ogCall('/looks' + path, method, payload);
  if (b.overlays) LK.overlays = b.overlays;
  if (b.graphics) LK.graphics = b.graphics;
  return b;
}
// field names that usually mean one of the overlay's values, for a first guess at the links
const LOOK_GUESS = {
  chat: { author: ['author', 'name', 'username', 'user', 'displayname', 'viewer', 'who', 'title', 'heading', 'line1'], text: ['text', 'message', 'msg', 'body', 'comment', 'content', 'subtitle', 'line2'],
    avatar: ['avatar', 'picture', 'image', 'photo', 'profile', 'img', 'thumbnail', 'icon'], amount: ['amount', 'price', 'superchat', 'donation'], tag: ['tag', 'event', 'badge'],
    kind: ['kind', 'type'], member: ['member', 'ismember'], moderator: ['moderator', 'mod', 'ismoderator'] },
  music: { title: ['title', 'song', 'track', 'songtitle', 'name', 'heading'], artist: ['artist', 'band', 'performer', 'by', 'subtitle'], album: ['album'],
    art: ['art', 'artwork', 'cover', 'albumart', 'image', 'picture', 'img', 'thumbnail'], duration: ['duration', 'length'], percent: ['percent', 'progresspercent'], position: ['position', 'elapsed'] },
  rundown: { title: ['title', 'heading', 'header'], currentText: ['currenttext', 'current', 'now', 'live', 'topic', 'currenttopic', 'name'], nextText: ['nexttext', 'next', 'nexttopic', 'upnext'],
    current: ['number', 'currentnumber', 'index'], count: ['count', 'total'], finished: ['finished', 'done'], topics: ['topics', 'list', 'rows', 'lines'], items: ['items', 'entries'] },
  chapters: { title: ['title', 'chapter', 'name', 'heading', 'text', 'line1'], number: ['number', 'num', 'index'], count: ['count', 'total'], nextText: ['nexttext', 'next', 'upnext'],
    label: ['label', 'kicker', 'category', 'eyebrow', 'line2', 'subtitle'] },
};
const lkType = p => Array.isArray(p.enum) ? 'string' : p.type || 'string';
// which of the overlay's values make sense for a field: lists for list fields, the rest for the others
const lkFits = (src, p) => (lkType(p) === 'array') === (src.type === 'list');
function lookGuess(key, o, k, p) {
  const norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const names = [norm(k), norm(p.title)].filter(Boolean), fits = o.sources.filter(src => lkFits(src, p));
  if (lkType(p) === 'array' && key === 'rundown') return p.items?.type === 'object' ? 'items' : 'topics';
  for (const n of names) { const hit = fits.find(src => norm(src.id) === n); if (hit) return hit.id; }
  for (const n of names) for (const src of fits) if ((LOOK_GUESS[key][src.id] || []).includes(n)) return src.id;
  return '';
}
function drawLook(key) {
  const box = $('#look-' + key); if (!box) return;
  const o = LK.overlays?.[key];
  if (!o) { box.innerHTML = '<span class="meta">Sign in to choose a look.</span>'; return; }
  const linked = o.look ? Object.keys(o.look.fields).length : 0, total = o.look ? Object.keys(o.look.types).length : 0;
  box.innerHTML = (o.look ? `<span class="pill ok">OGraf: ${esc(o.look.name)}</span> <span class="meta">${linked} of ${total} field${total === 1 ? '' : 's'} linked</span>`
    : o.missing ? `<span class="pill warn">Classic card</span> <span class="meta">the graphic “${esc(o.missing)}” isn't in the library any more</span>`
    : 'The classic card') + ` <button class="btn sm" style="margin-left:8px">Change look</button>`;
  box.querySelector('button').onclick = () => lookDialog(key);
}
function lookDialog(key) {
  const o = LK.overlays[key];
  let chosen = o.graphic && LK.graphics.some(g => g.id === o.graphic) ? o.graphic : '';
  const drafts = {};   // graphic id -> links being edited, so switching graphics back and forth keeps them
  return openModal(`<form class="dlg wide" role="dialog" aria-modal="true" style="max-width:720px">
      <h3>Look of the ${esc(o.name)} overlay</h3>
      <p>Keep the classic card, or use a graphic you designed in OGraf. Then link each of the graphic's fields to one of the overlay's values. Fields left on “graphic's own” keep what the designer put in.</p>
      <label class="meta" for="lk-g">Graphic</label>
      <div class="bar" style="margin:6px 0 4px"><select id="lk-g" style="flex:1;margin:0"></select>
        <button type="button" class="btn" id="lk-up">Upload a package…</button><input type="file" id="lk-file" accept=".zip,application/zip" hidden></div>
      <div class="meta" id="lk-upmsg" style="min-height:18px"></div>
      <div id="lk-body"></div>
      <div class="err" id="lk-err" style="margin-bottom:10px"></div>
      <div class="bar" style="justify-content:flex-end"><button type="button" class="btn" data-a="no">Cancel</button>
        <button type="submit" class="btn primary">Save</button></div></form>`, false, (dlg, done) => {
    const $o = q => dlg.querySelector(q);
    const fillSelect = () => {
      $o('#lk-g').innerHTML = '<option value="">The classic card</option>' + LK.graphics.map(g => `<option value="${esc(g.id)}"${g.id === chosen ? ' selected' : ''}>${esc(g.name)} (${esc(g.id)})</option>`).join('');
    };
    // remember what is typed or picked for the graphic on show
    const keep = () => {
      if (!chosen) return;
      const d = drafts[chosen] = { fields: {}, change: $o('[name=lk-change]:checked')?.value || 'update' };
      dlg.querySelectorAll('[data-k]').forEach(sel => {
        const k = sel.dataset.k;
        if (sel.value === '__text') d.fields[k] = { text: dlg.querySelector(`[data-t="${CSS.escape(k)}"]`).value };
        else if (sel.value) d.fields[k] = { source: sel.value };
      });
    };
    const draw = () => {
      const body = $o('#lk-body'), g = LK.graphics.find(x => x.id === chosen);
      if (!g) { body.innerHTML = '<p class="note">The overlay shows its classic card. Its position, size and other URL options apply.</p>'; return; }
      const props = ogProps(g);
      const d = drafts[chosen] || (o.graphic === chosen ? { fields: o.fields, change: o.change } : { fields: Object.fromEntries(props.map(([k, p]) => [k, lookGuess(key, o, k, p)]).filter(([, v]) => v).map(([k, v]) => [k, { source: v }])), change: key === 'chat' ? 'replay' : 'update' });
      const row = ([k, p]) => {
        const link = d.fields[k] || {}, isText = typeof link.text === 'string', def = p.default === undefined ? '' : typeof p.default === 'object' ? JSON.stringify(p.default) : String(p.default);
        return `<div class="lkname">${esc(p.title || k)}<span class="meta">${esc(k)} · ${esc(lkType(p))}</span></div>
          <div><select data-k="${esc(k)}"><option value="">Graphic's own${def ? ': ' + esc(def.length > 40 ? def.slice(0, 40) + '…' : def) : ''}</option>
            ${o.sources.filter(src => lkFits(src, p)).map(src => `<option value="${src.id}"${link.source === src.id ? ' selected' : ''}${src.hint ? ` title="${esc(src.hint)}"` : ''}>${esc(src.label)}</option>`).join('')}
            <option value="__text"${isText ? ' selected' : ''}>Text I type…</option></select>
            <input data-t="${esc(k)}" maxlength="500" value="${esc(isText ? link.text : '')}" placeholder="Fixed text. {${esc(o.sources[0].id)}} puts in a value"${isText ? '' : ' hidden'}></div>`;
      };
      body.innerHTML = props.length ? `<label class="meta">Fields</label><div class="lkrows">${props.map(row).join('')}</div>
        <p class="hint" style="margin-top:-6px">In typed text, these put in a value: ${o.sources.filter(src => src.type !== 'list').map(src => `<span class="mono">{${src.id}}</span> ${esc(src.label.toLowerCase())}`).join(' · ')}</p>`
        : '<p class="note">This graphic has no fields, so it always shows the same thing. It still comes on and goes off with the overlay.</p>';
      body.insertAdjacentHTML('beforeend', `<label class="meta">When what's on screen changes</label>
        <div class="radios"><label><input type="radio" name="lk-change" value="update"${d.change !== 'replay' ? ' checked' : ''}> Change it in place</label>
          <label><input type="radio" name="lk-change" value="replay"${d.change === 'replay' ? ' checked' : ''}> Take it off and bring it on again</label></div>`);
      body.querySelectorAll('[data-k]').forEach(sel => sel.onchange = () => {
        const t = body.querySelector(`[data-t="${CSS.escape(sel.dataset.k)}"]`);
        t.hidden = sel.value !== '__text'; if (!t.hidden) t.focus();
      });
    };
    fillSelect(); draw();
    $o('#lk-g').onchange = () => { keep(); chosen = $o('#lk-g').value; draw(); };
    $o('#lk-up').onclick = () => $o('#lk-file').click();
    $o('#lk-file').onchange = async () => {
      const f = $o('#lk-file').files[0]; $o('#lk-file').value = ''; if (!f) return;
      const msg = $o('#lk-upmsg');
      try {
        if (!/\.zip$/i.test(f.name)) throw new Error('Choose the .ograf.zip package.');
        const r = await xhrUpload('/overlay/api/ograf/upload', 'POST', f, 'application/zip', p => { msg.textContent = `Uploading ${f.name} — ${Math.round(p * 100)}%`; });
        await lookCall('');
        keep(); chosen = r.graphic.id; delete drafts[chosen]; fillSelect(); draw();
        msg.innerHTML = `<span style="color:var(--green)">Added “${esc(r.graphic.name)}”.</span> Check the links below, then save.`;
      } catch (e) { msg.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
    };
    $o('form').onsubmit = async e => {
      e.preventDefault(); keep();
      const btn = $o('[type=submit]'); btn.disabled = true; $o('#lk-err').textContent = '';
      try {
        if (chosen || o.graphic) {   // the answer holds the overlay's new look
          const r = chosen ? await lookCall('/' + key, 'PUT', { graphic: chosen, ...drafts[chosen] }) : await lookCall('/' + key, 'DELETE');
          LK.overlays[key] = r.overlay;
        }
        drawLook(key);
        toast(chosen ? `The ${o.name} overlay now uses “${LK.graphics.find(g => g.id === chosen)?.name || chosen}”.` : `The ${o.name} overlay is back to its classic card.`);
        done(true);
      } catch (err) { $o('#lk-err').textContent = err.message; btn.disabled = false; }
    };
  });
}

async function sendTestMessage() {
  try {
    await ovCall('/show', 'POST', { id: 'test-' + Date.now(), author: 'Test Viewer', avatar: S.channel?.snippet?.thumbnails?.default?.url || '',
      // Long on purpose, so you can check wrapping, line count and emoji on the real output.
      text: 'This is a test message from the control room 👋 If you can read this, the overlay is working! ' +
        'It is deliberately long, about the length of a detailed viewer question, so you can check how the text wraps, ' +
        'how many lines fit on screen and whether emoji like 🎉 ⚽ 🌧️ show up properly. Thanks for watching! 🙌', member: true });
    OV.onScreen = null; OV.error = null;
    toast(OV.viewers ? `Test message sent to ${OV.viewers} overlay${OV.viewers === 1 ? '' : 's'}.` : 'Test sent, but no overlay page is open right now.');
  } catch (e) { OV.error = e.message; toast(e.message); }
  drawOverlayStatus();
}

function msgExtras(m) {
  const s = m.snippet;
  if (s.type === 'superChatEvent') return { amount: s.superChatDetails?.amountDisplayString || '', tag: '' };
  if (s.type === 'superStickerEvent') return { amount: (s.superStickerDetails?.amountDisplayString || '') + ' sticker', tag: '' };
  if (s.type === 'newSponsorEvent') return { amount: '', tag: 'New member' + (s.newSponsorDetails?.memberLevelName ? ' · ' + s.newSponsorDetails.memberLevelName : '') };
  if (s.type === 'memberMilestoneChatEvent') return { amount: '', tag: `Member for ${s.memberMilestoneChatDetails?.memberMonth} months` };
  if (s.type === 'membershipGiftingEvent') return { amount: '', tag: `Gifted ${s.membershipGiftingDetails?.giftMembershipsCount} memberships` };
  if (s.type === 'giftMembershipReceivedEvent') return { amount: '', tag: 'Received a gift membership' };
  return { amount: '', tag: '' };
}

function msgHtml(m, kind) {
  const a = m.authorDetails;
  const x = msgExtras(m);
  const amt = x.amount ? `<span class="amt">${esc(x.amount)}</span>` : x.tag ? `<span class="amt member">${esc(x.tag)}</span>` : '';
  const cls = a.isChatOwner ? 'owner' : a.isChatModerator ? 'mod' : '';
  const text = msgText(m);
  return `<div class="msg ${S.chat.clicked.has(m.id) ? 'clicked' : ''} ${OV.onScreen === m.id ? 'onair' : ''}" data-id="${esc(m.id)}">
    <img src="${esc(a.profileImageUrl)}" alt="" loading="lazy">
    <div><span class="a ${cls}">@${esc(a.displayName.replace(/^@/, ''))}</span>${a.isChatSponsor ? '<span class="badge" title="Member">M</span>' : ''}
      ${kind === 'sup' ? amt : ''}${esc(text)}</div></div>`;
}
// "~3,600 units/hr · ~2.8 hrs/day" — amber when a day's quota would last under 6 hours of chat
function rateText(sec) {
  const perHr = Math.round(3600 / sec) * CHAT_COST, hrs = 10000 / perHr;
  return `<span style="${hrs < 6 ? 'color:var(--amber)' : ''}">~${num(perHr)} units/hr · ~${hrs < 10 ? hrs.toFixed(1) : Math.round(hrs)} hrs of chat/day</span>`;
}
const MAX_SHOWN = 400;
const STREAM_SECONDS = 10.5;   // YouTube closes each chat stream connection after about this long
// Appends only new messages, so a reader's scroll position never moves under them.
function fillCol(id, list, kind) {
  const el = $('#c-' + id); if (!el) return;
  const c = S.chat;
  // compare running numbers (m._n), not list lengths: lists are trimmed from the front, so their length stops growing
  const last = c.lastN[id] || 0, newest = list.length ? list[list.length - 1]._n : 0;
  let added = 0;
  if (!el.dataset.ready || !list.length || newest < last) {
    // fresh column (page opened, or board cleared): draw it all
    el.innerHTML = list.length ? list.slice(-MAX_SHOWN).map(m => msgHtml(m, kind)).join('') : '<div class="empty" style="padding:20px">Nothing yet.</div>';
    el.dataset.ready = '1';
  } else if (newest > last) {
    let i = list.length; while (i > 0 && list[i - 1]._n > last) i--;
    const fresh = list.slice(i); added = fresh.length;
    el.querySelector('.empty')?.remove();
    el.insertAdjacentHTML('beforeend', fresh.slice(-MAX_SHOWN).map(m => msgHtml(m, kind)).join(''));
    const cap = c.follow[id] ? MAX_SHOWN : MAX_SHOWN * 3;   // a reader scrolled up gets a longer history, but not an endless one
    while (el.children.length > cap) el.firstElementChild.remove();
  }
  c.lastN[id] = newest;
  if (c.follow[id]) { el.scrollTop = el.scrollHeight; c.unseen[id] = 0; }   // stick to the newest message
  else if (added > 0) c.unseen[id] = (c.unseen[id] || 0) + added;          // reading older messages: count what arrived
  updateJump(id);
  $('#n-' + id).textContent = list.length;
}
function updateJump(id) {
  const j = $('#j-' + id); if (!j) return;
  const n = S.chat.unseen[id] || 0;
  j.hidden = S.chat.follow[id];
  j.textContent = n ? `↓ ${n} new message${n === 1 ? '' : 's'}` : '↓ Back to latest';
}
function renderChatBoard() {
  const c = S.chat; if (!$('#c-all')) return;
  fillCol('all', c.all.filter(m => m.snippet.type === 'textMessageEvent'), 'all');
  fillCol('q', c.questions, 'q');
  fillCol('new', c.newViewers, 'new');
  fillCol('sup', c.supers, 'sup');
  $('#chatStatus').innerHTML = c.error ? `<span class="err">${esc(c.error)}</span>`
    : c.ended ? 'The livestream is over. Chat monitoring stopped automatically.'
    : c.running ? `${c.mode === 'poll' ? 'Polling' : 'Live'} · last update ${fmtTime(c.lastPoll)}. New viewers = people this browser hasn't seen chat on this channel before.`
    : 'Stopped.';
}

// =====================================================================
//  Pre-show check
// =====================================================================
views.preshow = async id => {
  const here = pageGuard();
  loading('Pre-show check');
  const bcs = await getBroadcasts(true);
  if (!here()) return;
  const cands = bcs.filter(b => isLive(b) || isUpcoming(b));
  if (!cands.length) {
    V().innerHTML = `<div class="page"><h1>Pre-show check</h1><p class="sub">Checks the next broadcast before you go live.</p>
      <div class="card muted">No upcoming or live broadcast. Schedule one in YouTube Studio first.</div></div>`; return;
  }
  const b = cands.find(x => x.id === id) || cands[0];
  const sn = b.snippet, cd = b.contentDetails || {};
  const checks = [];
  const add = (lvl, title, detail) => checks.push({ lvl, title, detail });

  const sched = new Date(sn.scheduledStartTime);
  if (isLive(b)) add('ok', 'Broadcast is live', `Started ${fmtDate(sn.actualStartTime)}`);
  else if (sched < Date.now()) add('warn', 'Scheduled start time has passed', `Was scheduled for ${fmtDate(sched)} and isn't live yet.`);
  else add('ok', 'Broadcast is scheduled', `${fmtDate(sched)} (in ${Math.round((sched - Date.now()) / 60e3)} min)`);

  add(b.status?.privacyStatus === 'public' ? 'ok' : 'warn', `Privacy: ${b.status?.privacyStatus}`,
    b.status?.privacyStatus === 'public' ? 'Anyone can watch.' : 'Only people with the link or access can watch. Change it in Studio if this should be public.');

  let stream = null;
  if (!cd.boundStreamId) add('bad', 'No stream bound', 'Bind a stream key to this broadcast in YouTube Studio, or your encoder\'s video won\'t reach it.');
  else {
    stream = (await api('liveStreams', { part: 'snippet,cdn,status', id: cd.boundStreamId })).items?.[0];
    if (!stream) add('bad', 'Bound stream not found', cd.boundStreamId);
    else {
      add('ok', `Stream bound: ${stream.snippet.title}`, `${stream.cdn?.resolution || '?'} · ${stream.cdn?.frameRate || '?'} · ${stream.cdn?.ingestionType || ''}`);
      const ss = stream.status?.streamStatus, hs = stream.status?.healthStatus?.status;
      if (ss === 'active') add(hs === 'good' || hs === 'ok' ? 'ok' : hs === 'bad' ? 'bad' : 'warn', `Encoder connected · health: ${hs || 'unknown'}`,
        hs === 'good' ? 'YouTube is receiving video.' : 'YouTube is receiving video but reports issues below.');
      else add('bad', `Encoder not sending (stream status: ${ss})`, 'Start streaming from your encoder (OBS, vMix, TriCaster…) to this stream key.');
      for (const ci of stream.status?.healthStatus?.configurationIssues || [])
        add(ci.severity === 'error' ? 'bad' : ci.severity === 'warning' ? 'warn' : 'info', ci.description || ci.type, ci.reason || '');
    }
  }
  add(sn.liveChatId ? 'ok' : 'warn', sn.liveChatId ? 'Live chat is on' : 'Live chat is off', sn.liveChatId ? '' : 'Chat monitoring won\'t be available.');
  add('info', `Auto start ${cd.enableAutoStart ? 'on' : 'off'} · auto stop ${cd.enableAutoStop ? 'on' : 'off'}`,
    cd.enableAutoStart ? 'Goes live as soon as the encoder connects.' : 'Start it with ▶ Go live once the encoder is sending.');
  add('info', `Latency: ${cd.latencyPreference || '—'} · DVR ${cd.enableDvr ? 'on' : 'off'}`, '');
  if (b.status?.selfDeclaredMadeForKids) add('info', 'Marked as made for kids', 'Chat and some features are disabled for made-for-kids content.');

  if (!here()) return;
  const icon = { ok: '✓', warn: '!', bad: '✗', info: '·' };
  const worst = checks.some(c => c.lvl === 'bad') ? 'bad' : checks.some(c => c.lvl === 'warn') ? 'warn' : 'ok';
  V().innerHTML = `<div class="page">
    <h1>Pre-show check</h1><p class="sub">Checks the broadcast, stream key and encoder before you go live.</p>
    ${cands.length > 1 ? `<div class="card bar"><label class="meta">Broadcast</label><select id="pick">${cands.map(x =>
      `<option value="${esc(x.id)}" ${x.id === b.id ? 'selected' : ''}>${esc(x.snippet.title)} — ${fmtDate(x.snippet.scheduledStartTime)}</option>`).join('')}</select></div>` : ''}
    ${bcCard(b)}
    <div class="card">
      <div class="bar" style="justify-content:space-between;margin-bottom:6px">
        <b>${worst === 'ok' ? 'Ready to go' : worst === 'warn' ? 'Ready, with warnings' : 'Not ready'}</b>
        <span class="pill ${worst === 'ok' ? 'ok' : worst === 'warn' ? 'warn' : 'live'}">${checks.filter(c => c.lvl === 'ok').length}/${checks.filter(c => c.lvl !== 'info').length} passed</span>
      </div>
      ${checks.map(c => `<div class="check"><div class="ic ${c.lvl}">${icon[c.lvl]}</div><div>${esc(c.title)}${c.detail ? `<div class="d">${esc(c.detail)}</div>` : ''}</div></div>`).join('')}
    </div>
    <button class="btn primary" data-do="preshow" data-id="${esc(b.id)}">Run check again</button>
  </div>`;
  const p = $('#pick'); if (p) p.onchange = () => views.preshow(p.value).catch(showError);
};

// =====================================================================
//  Streams & keys
// =====================================================================
// `fresh` = id of a key just created: its card is highlighted and its key shown.
views.streams = async (_, fresh) => {
  const here = pageGuard();
  loading('Streams & keys');
  const [r, bcs] = await Promise.all([
    api('liveStreams', { part: 'snippet,cdn,status,contentDetails', mine: 'true', maxResults: 50 }),
    getBroadcasts(true).catch(() => []),
  ]);
  if (!here()) return;
  const items = r.items || [];
  const usedBy = id => boundTo(bcs, id);
  V().innerHTML = `<div class="page">
    <div class="bar" style="justify-content:space-between"><h1>Streams &amp; keys</h1>
      <button class="btn primary" data-do="createStreamKey">New stream key</button></div>
    <p class="sub">Your stream keys, whether an encoder is connected to each, and which broadcasts use them.</p>
    ${items.length ? items.map(s => {
      const ii = s.cdn?.ingestionInfo || {}, ss = s.status?.streamStatus, hs = s.status?.healthStatus?.status;
      const isNew = s.id === fresh, ub = usedBy(s.id), key = ii.streamName || '';
      return `<div class="card" ${isNew ? 'style="border-color:var(--green)"' : ''}>
        <div class="bar" style="justify-content:space-between"><b>${esc(s.snippet.title)}${isNew ? ' <span class="pill ok">New</span>' : ''}</b>
          <span><span class="pill ${ss === 'active' ? 'ok' : ''}">${esc(ss)}</span> ${hs && ss === 'active' ? `<span class="pill ${hs === 'good' || hs === 'ok' ? 'ok' : 'warn'}">${esc(hs)}</span>` : ''}</span></div>
        ${s.snippet.description ? `<div class="meta" style="margin-top:4px">${esc(s.snippet.description)}</div>` : ''}
        <dl class="kv" style="margin-top:10px">
          <dt>Format</dt><dd>${esc(s.cdn?.resolution)} · ${esc(s.cdn?.frameRate)} · ${esc(s.cdn?.ingestionType)}</dd>
          <dt>Server</dt><dd class="mono">${esc(ii.ingestionAddress)}</dd>
          ${ii.rtmpsIngestionAddress ? `<dt>Server (RTMPS)</dt><dd class="mono">${esc(ii.rtmpsIngestionAddress)}</dd>` : ''}
          ${ii.backupIngestionAddress ? `<dt>Backup server</dt><dd class="mono">${esc(ii.backupIngestionAddress)}</dd>` : ''}
          <dt>Stream key</dt><dd><span class="mono key" data-k="${esc(key)}">${isNew ? esc(key) : '•••• ' + esc(key.slice(-4))}</span>
            <button class="btn sm reveal" style="margin-left:8px">${isNew ? 'Hide' : 'Show'}</button> <button class="btn sm copy">Copy</button></dd>
          <dt>Used by</dt><dd>${ub.length ? ub.map(b => `<a href="#/broadcast/${esc(b.id)}">${esc(b.snippet.title)}</a> ${statusPill(b)}`).join('<br>') : '<span class="muted">No live or upcoming broadcast</span>'}</dd>
          <dt>Stream ID</dt><dd class="mono">${esc(s.id)}</dd>
        </dl>
        <div class="actions" style="margin-top:12px;display:flex;gap:8px">
          <button class="btn danger sm" data-do="deleteStreamKey" data-id="${esc(s.id)}">Delete key</button></div></div>`; }).join('')
      : '<div class="empty">No stream keys on this channel. Click <b>New stream key</b> to make one.</div>'}
  </div>`;
  V().querySelectorAll('.reveal').forEach(b => b.onclick = () => { const k = b.parentElement.querySelector('.key');
    const shown = b.textContent === 'Hide'; k.textContent = shown ? '•••• ' + k.dataset.k.slice(-4) : k.dataset.k; b.textContent = shown ? 'Show' : 'Hide'; });
  V().querySelectorAll('.copy').forEach(b => b.onclick = () => copyText(b, b.parentElement.querySelector('.key').dataset.k, 'Copy failed — use Show and copy by hand.'));
  if (fresh) document.querySelector('.card[style*="green"]')?.scrollIntoView({ block: 'center' });
};

const STREAM_FORMATS = [
  ['variable|variable', 'Variable — detected from your encoder (recommended)'],
  ['1080p|30fps', '1080p · 30 fps'], ['1080p|60fps', '1080p · 60 fps'],
  ['720p|30fps', '720p · 30 fps'], ['720p|60fps', '720p · 60 fps'],
  ['1440p|30fps', '1440p · 30 fps'], ['1440p|60fps', '1440p · 60 fps'],
  ['2160p|30fps', '2160p (4K) · 30 fps'], ['2160p|60fps', '2160p (4K) · 60 fps'],
];
function streamFormModal() {
  return openModal(`<form class="dlg" role="dialog" aria-modal="true">
      <h3>New stream key</h3>
      <p>Creates a reusable key you can put in your encoder and bind to any broadcast.</p>
      <label class="meta" for="sk-t">Name</label><input id="sk-t" maxlength="128" placeholder="e.g. Studio A TriCaster" required>
      <label class="meta" for="sk-d">Description (optional)</label><input id="sk-d" maxlength="10000" placeholder="Where it's used">
      <label class="meta" for="sk-f">Format</label>
      <select id="sk-f" style="width:100%;margin:6px 0 14px">${STREAM_FORMATS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select>
      <label class="meta" for="sk-p">Protocol</label>
      <select id="sk-p" style="width:100%;margin:6px 0 14px">
        <option value="rtmp">RTMP / RTMPS — most encoders (OBS, vMix, TriCaster)</option>
        <option value="hls">HLS</option><option value="dash">DASH</option></select>
      <div class="bar" style="justify-content:flex-end"><button type="button" class="btn" data-a="no">Cancel</button>
        <button type="submit" class="btn primary" disabled>Create key</button></div></form>`, null, (o, done) => {
    const f = o.querySelector('form'), t = o.querySelector('#sk-t'), go = o.querySelector('[type=submit]');
    t.oninput = () => go.disabled = !t.value.trim();
    f.onsubmit = e => { e.preventDefault(); if (!t.value.trim()) return;
      const [resolution, frameRate] = o.querySelector('#sk-f').value.split('|');
      done({ title: t.value.trim(), description: o.querySelector('#sk-d').value.trim(), resolution, frameRate, ingestionType: o.querySelector('#sk-p').value }); };
    t.focus();
  });
}

async function createStreamKey() {
  const v = await streamFormModal();
  if (!v) return;
  try {
    const s = await api('liveStreams', { part: 'snippet,cdn,contentDetails,status' }, 1, 'POST', {
      snippet: { title: v.title, description: v.description },
      cdn: { ingestionType: v.ingestionType, resolution: v.resolution, frameRate: v.frameRate },
      contentDetails: { isReusable: true },
    });
    toast(`Created "${s.snippet.title}". Its key is shown below — copy it into your encoder.`);
    await views.streams(null, s.id);
  } catch (e) {
    if (e instanceof AuthError) { showError(e); return; }
    toast('Could not create the stream key: ' + e.message);
  }
}

async function deleteStreamKey(id) {
  try {
    const s = (await api('liveStreams', { part: 'snippet,status', id })).items?.[0];
    if (!s) { toast('Stream key not found — it may already be deleted.'); return; }
    const bcs = await getBroadcasts(true).catch(() => []);
    const bound = boundTo(bcs, id);
    const liveB = bound.find(isLive);
    if (liveB) { toast(`"${s.snippet.title}" is feeding the live broadcast "${liveB.snippet.title}". End that broadcast before deleting this key.`); return; }
    if (s.status?.streamStatus === 'active') { toast(`An encoder is sending to "${s.snippet.title}" right now. Stop the encoder before deleting this key.`); return; }
    const ok = await confirmModal({
      title: 'Delete this stream key?',
      body: `<b>${esc(s.snippet.title)}</b> stops working immediately. Any encoder or saved preset that uses this key won't be able to connect.
        ${bound.length ? `<br><br>It's bound to ${bound.map(b => `<b>${esc(b.snippet.title)}</b>`).join(', ')}, which will need a different key before going live.` : ''}
        <br><br>This can't be undone.`,
      confirmText: 'Delete stream key',
      typeToConfirm: 'DELETE',
    });
    if (!ok) return;
    await api('liveStreams', { id }, 1, 'DELETE');
    toast(`Deleted stream key "${s.snippet.title}".`);
    await views.streams();
  } catch (e) {
    if (e instanceof AuthError) { showError(e); return; }
    toast('Delete failed: ' + e.message);
  }
}

// =====================================================================
//  Library
// =====================================================================
const lib = { items: [], next: null, filter: '' };
views.library = async (_, more) => {
  const here = pageGuard();
  if (!more) { loading('Library'); lib.items = []; lib.next = null; }
  const ch = await getChannel();
  const pl = await api('playlistItems', { part: 'contentDetails', playlistId: ch.contentDetails.relatedPlaylists.uploads, maxResults: 50, pageToken: more ? lib.next : null });
  if (!here()) return;
  lib.next = pl.nextPageToken;
  const ids = (pl.items || []).map(i => i.contentDetails.videoId);
  if (ids.length) {
    const v = await api('videos', { part: 'snippet,contentDetails,statistics,status,liveStreamingDetails', id: ids.join(',') });
    if (!here()) return;
    lib.items.push(...(v.items || []));
  }
  renderLibrary();
};
const libRows = () => { const f = lib.filter.toLowerCase(); return lib.items.filter(v => !f || v.snippet.title.toLowerCase().includes(f)); };
function renderLibrary() {
  V().innerHTML = `<div class="page" style="max-width:1000px">
    <h1>Library</h1><p class="sub">Your uploads and past streams, newest first.</p>
    <div class="card bar"><input id="lf" placeholder="Filter by title" value="${esc(lib.filter)}" style="flex:1;min-width:180px">
      <span class="meta" id="lc"></span></div>
    <div class="card" style="padding:4px 8px;overflow:auto"><table>
      <thead><tr><th></th><th>Title</th><th>Published</th><th class="n">Length</th><th class="n">Views</th><th class="n">Likes</th><th class="n">Comments</th><th>Privacy</th></tr></thead>
      <tbody id="lrows"></tbody></table><div class="empty" id="lnone" hidden>No videos.</div></div>
    ${lib.next ? '<button class="btn" id="more">Load 50 more</button>' : ''}</div>`;
  $('#lf').oninput = e => { lib.filter = e.target.value; drawRows(); };
  drawRows();
  const m = $('#more'); if (m) m.onclick = () => { m.disabled = true; m.textContent = 'Loading…'; views.library(null, true).catch(showError); };
}

function drawRows() {
  const rows = libRows();
  $('#lc').textContent = `${rows.length} of ${lib.items.length}${lib.next ? '+' : ''} videos`;
  $('#lnone').hidden = !!rows.length;
  $('#lrows').innerHTML = rows.map(v => `<tr>
        <td style="width:96px"><a href="https://www.youtube.com/watch?v=${esc(v.id)}" target="_blank" rel="noopener"><img src="${esc(v.snippet.thumbnails?.default?.url)}" alt="" loading="lazy" style="width:88px;border-radius:4px;display:block"></a></td>
        <td><a href="https://www.youtube.com/watch?v=${esc(v.id)}" target="_blank" rel="noopener" style="color:inherit;font-weight:600">${esc(v.snippet.title)}</a>
          ${v.liveStreamingDetails ? ' <span class="pill">Stream</span>' : ''}</td>
        <td class="meta" style="white-space:nowrap">${fmtDate(v.snippet.publishedAt)}</td>
        <td class="n">${isoDur(v.contentDetails?.duration)}</td>
        <td class="n">${num(v.statistics?.viewCount)}</td><td class="n">${num(v.statistics?.likeCount)}</td><td class="n">${num(v.statistics?.commentCount)}</td>
        <td><span class="pill ${v.status?.privacyStatus === 'public' ? '' : 'warn'}">${esc(v.status?.privacyStatus)}</span></td></tr>`).join('');
}

// =====================================================================
//  Comments
// =====================================================================
views.comments = async () => {
  const here = pageGuard();
  loading('Comments');
  const ch = await getChannel();
  const r = await api('commentThreads', { part: 'snippet,replies', allThreadsRelatedToChannelId: ch.id, maxResults: 50, order: 'time' });
  if (!here()) return;
  V().innerHTML = `<div class="page">
    <h1>Comments</h1><p class="sub">The latest comments across all your videos.</p>
    ${(r.items || []).map(t => { const c = t.snippet.topLevelComment.snippet;
      return `<div class="card" style="display:grid;grid-template-columns:32px 1fr;gap:12px">
        <img src="${esc(c.authorProfileImageUrl)}" alt="" style="width:32px;height:32px;border-radius:50%">
        <div><div><b>${esc(c.authorDisplayName)}</b> <span class="meta">· ${fmtDate(c.publishedAt)}</span></div>
          <div style="margin:4px 0 6px;white-space:pre-wrap">${esc(c.textOriginal)}</div>
          <div class="meta">👍 ${num(c.likeCount)} · ${num(t.snippet.totalReplyCount)} replies ·
            <a href="https://www.youtube.com/watch?v=${esc(t.snippet.videoId)}&lc=${esc(t.id)}" target="_blank" rel="noopener">View on YouTube</a></div></div></div>`; }).join('')
      || '<div class="empty">No comments.</div>'}
  </div>`;
};

// =====================================================================
//  Music — upload songs and play them out through the Now Playing overlay.
//  The server holds the player; every overlay page plays the audio and shows the graphic.
// =====================================================================
const MU = { tracks: null, player: null, offset: 0, es: null, uploads: [], tick: null };
const fmtSec = s => { if (!isFinite(s) || s < 0) s = 0; s = Math.floor(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const muTrack = id => MU.tracks?.find(t => t.id === id);
const muPos = () => { const p = MU.player; if (!p) return 0;
  const t = muTrack(p.trackId), s = p.playing ? p.position + (Date.now() + MU.offset - p.refAt) / 1000 : p.position;
  return t?.duration ? Math.min(s, t.duration) : s; };
const artUrl = t => `/overlay/api/music/art/${encodeURIComponent(t.id)}?v=${t.art}`;
const artTag = (t, cls = 'art') => t?.art ? `<img class="${cls}" src="${esc(artUrl(t))}" alt="">` : `<div class="${cls}">♪</div>`;

async function muCall(path, method = 'GET', payload) {
  if (!S.me) throw new AuthError('Sign in first.');
  const { res, body } = await request('/overlay/api/music' + path, method, payload);
  if (res.status === 403) throw new Error(body.reason === 'ownerOnly' ? body.error : 'The server didn\'t accept your sign-in. Reload the page and sign in again.');
  if (!res.ok) throw new Error(body.error || 'Music server error ' + res.status);
  if (body.serverNow) MU.offset = body.serverNow - Date.now();
  if (body.player) MU.player = body.player;
  if (body.tracks) MU.tracks = body.tracks;
  if (body.pages) MU.pages = body.pages;
  if (body.viewers != null) OV.viewers = body.viewers;
  return body;
}
const control = (action, extra = {}) => muCall('/control', 'POST', { action, ...extra }).then(drawPlayer).catch(e => toast(e.message));

// Live player updates (song changes, the playlist advancing, other operators).
function muListen() {
  if (MU.es) return;
  MU.es = new EventSource('/overlay/api/events?role=control');   // role=control: not counted as an overlay page
  MU.es.addEventListener('music', e => {
    const d = JSON.parse(e.data);
    MU.player = d.player; MU.offset = d.serverNow - Date.now(); if (d.pages) MU.pages = d.pages;
    if (d.track && MU.tracks) { const i = MU.tracks.findIndex(t => t.id === d.track.id); if (i >= 0) MU.tracks[i] = d.track; }
    drawPlayer();
  });
  MU.es.onerror = () => { if (MU.es?.readyState === EventSource.CLOSED) { MU.es = null; setTimeout(() => S.me && location.hash.startsWith('#/music') && muListen(), 5000); } };
}
function muStopListening() { MU.es?.close(); MU.es = null; clearInterval(MU.tick); }

// ---- reading tags from MP3s (ID3v2.3/2.4: title, artist, album, cover picture)
async function readTags(file) {
  const out = {};
  try {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (String.fromCharCode(...head.slice(0, 3)) !== 'ID3' || head[3] < 3) return out;
    const size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9], v4 = head[3] === 4;
    const b = new Uint8Array(await file.slice(10, 10 + Math.min(size, 12 * 1024 * 1024)).arrayBuffer());
    let i = head[5] & 0x40 ? (v4 ? (b[0] << 21 | b[1] << 14 | b[2] << 7 | b[3]) : (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) + 4) : 0;   // skip extended header
    const dec = (enc, bytes) => {
      if (enc === 0) return new TextDecoder('latin1').decode(bytes);
      if (enc === 1) return new TextDecoder(bytes[0] === 0xfe ? 'utf-16be' : 'utf-16le').decode(bytes[0] === 0xff || bytes[0] === 0xfe ? bytes.slice(2) : bytes);
      if (enc === 2) return new TextDecoder('utf-16be').decode(bytes);
      return new TextDecoder('utf-8').decode(bytes);
    };
    const clean = s => s.replace(/\0+$/g, '').split('\0')[0].trim();
    while (i + 10 <= b.length) {
      const id = String.fromCharCode(...b.slice(i, i + 4));
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const fs = v4 ? (b[i + 4] << 21 | b[i + 5] << 14 | b[i + 6] << 7 | b[i + 7]) : ((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) >>> 0;
      const f = b.slice(i + 10, i + 10 + fs); i += 10 + fs;
      if (!fs || fs > b.length) break;
      if (id === 'TIT2') out.title = clean(dec(f[0], f.slice(1)));
      else if (id === 'TPE1') out.artist = clean(dec(f[0], f.slice(1)));
      else if (id === 'TALB') out.album = clean(dec(f[0], f.slice(1)));
      else if (id === 'APIC' && !out.pic) {
        const enc = f[0]; let j = 1; while (j < f.length && f[j]) j++;
        let mime = new TextDecoder('latin1').decode(f.slice(1, j)).toLowerCase(); j += 2;   // past the null and the picture type
        if (enc === 1 || enc === 2) { while (j + 1 < f.length && (f[j] || f[j + 1])) j += 2; j += 2; } else { while (j < f.length && f[j]) j++; j++; }
        const data = f.slice(j);
        if (!mime.includes('/')) mime = data[0] === 0x89 ? 'image/png' : 'image/jpeg';
        if (mime === 'image/jpg') mime = 'image/jpeg';
        if (data.length > 100) out.pic = new Blob([data], { type: mime });
      }
    }
  } catch {}
  return out;
}
function songDuration(file) {
  return new Promise(resolve => {
    const a = new Audio(), u = URL.createObjectURL(file);
    const done = d => { clearTimeout(timer); a.onloadedmetadata = a.onerror = null; a.removeAttribute('src'); URL.revokeObjectURL(u); resolve(isFinite(d) ? d : 0); };
    const timer = setTimeout(() => done(0), 10000);   // give up after 10 s
    a.preload = 'metadata'; a.onloadedmetadata = () => done(a.duration); a.onerror = () => done(0);
    a.src = u;
  });
}
const AUDIO_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', flac: 'audio/flac', webm: 'audio/webm' };
function xhrUpload(url, method, blob, type, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); x.open(method, url); x.setRequestHeader('Content-Type', type);
    x.upload.onprogress = e => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => { let b = {}; try { b = JSON.parse(x.responseText); } catch {} x.status < 300 ? resolve(b) : reject(new Error(b.error || 'Upload failed (' + x.status + ')')); };
    x.onerror = () => reject(new Error('Upload failed — connection lost.'));
    x.send(blob);
  });
}
async function uploadSongs(files) {
  MU.uploads = MU.uploads.filter(u => !u.error);   // failures stay listed until the next upload
  for (const file of files) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const type = AUDIO_EXT[ext] || (file.type.startsWith('audio/') ? file.type : '');
    const u = { name: file.name, pct: 0, error: null };
    MU.uploads.push(u); drawUploads();
    if (!type) { u.error = 'not an audio file'; drawUploads(); continue; }
    try {
      const [tags, duration] = await Promise.all([readTags(file), songDuration(file)]);
      // no tags? use "Artist - Title.mp3"
      const base = file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' '), dash = base.split(/\s+-\s+/);
      const meta = { title: tags.title || (dash.length > 1 ? dash.slice(1).join(' - ') : base), artist: tags.artist || (dash.length > 1 ? dash[0] : ''),
                     album: tags.album || '', duration: duration ? duration.toFixed(2) : '' };
      const r = await xhrUpload('/overlay/api/music/upload?' + new URLSearchParams(meta), 'POST', file, type, p => { u.pct = p; drawUploads(); });
      if (tags.pic) await xhrUpload(`/overlay/api/music/track/${r.track.id}/art`, 'PUT', tags.pic, tags.pic.type).catch(() => {});
      u.done = true;
    } catch (e) { u.error = e.message; }
    drawUploads();
    await muCall('/library').catch(() => {});
    drawLibrary(); drawPlayer();
  }
  setTimeout(() => { MU.uploads = MU.uploads.filter(u => !u.done); drawUploads(); }, 4000);
}
function drawUploads() {
  const box = $('#uploads'); if (!box) return;
  box.innerHTML = MU.uploads.map(u => `<div class="upl">${esc(u.name)} — ${u.error ? `<span class="err">${esc(u.error)}</span>` : u.done ? '<span style="color:var(--green)">added</span>' : Math.round(u.pct * 100) + '%'}
    ${!u.error && !u.done ? `<div class="bar2"><div style="width:${u.pct * 100}%"></div></div>` : ''}</div>`).join('');
}

function drawPlayer() {
  const box = $('#np'); if (!box || !MU.player) return;
  const p = MU.player, t = muTrack(p.trackId), sound = soundStatus();
  document.querySelectorAll('.trk').forEach(r => r.classList.toggle('cur', r.dataset.id === p.trackId));
  const shown = JSON.stringify([p.trackId, p.playing, p.position > 0, p.volume, p.mode, p.graphic, p.introSecs, t?.title, t?.artist, t?.art, t?.duration, sound]);
  if (box.dataset.shown === shown || box.querySelector('#mVol:active')) { tickPlayer(); return; }
  box.dataset.shown = shown;
  box.innerHTML = `<div class="np">${artTag(t)}
    <div style="min-width:0">
      <div class="meta">${t ? (p.playing ? '<span class="pill live">On air</span> Now playing' : p.position > 0 ? '<span class="pill warn">Paused</span>' : '<span class="pill">Stopped</span>') : 'Nothing selected'}</div>
      <div class="t">${t ? esc(t.title) : 'Pick a song below, or press Play to start the list'}</div>
      <div class="a">${t ? esc(t.artist || '') : ''}</div>
      <div class="seek" id="seek" title="Click to jump"><div id="seekBar"></div></div>
      <div class="times"><span id="tNow">0:00</span><span>${t?.duration ? fmtSec(t.duration) : '–:––'}</span></div>
      <div class="transport">
        <button class="btn" id="mPrev" title="Previous song (or back to the start)">⏮</button>
        ${p.playing ? '<button class="btn" id="mPause">⏸ Pause</button>' : `<button class="btn go" id="mPlay">▶ ${t && p.position > 0 ? 'Resume' : 'Play'}</button>`}
        <button class="btn" id="mStop" title="Stop and take the graphic off screen">⏹ Stop</button>
        <button class="btn" id="mNext" title="Next song">⏭</button>
        <label class="meta" style="display:flex;align-items:center;gap:8px;margin-left:10px">Volume
          <input type="range" id="mVol" min="0" max="100" value="${Math.round(p.volume * 100)}" style="width:130px"><span id="mVolN">${Math.round(p.volume * 100)}%</span></label>
      </div>
    </div></div>
    <div class="bar" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">
      <label class="meta">After each song <select id="mMode">${[['next', 'Play the next one'], ['loop', 'Play the next one, loop the list'], ['repeat', 'Repeat the same song'], ['stop', 'Stop']]
        .map(([v, l]) => `<option value="${v}" ${p.mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="meta">Now Playing graphic <select id="mGfx">${[['always', 'While the song plays'], ['intro', 'At the start of each song'], ['off', 'Off (music only)']]
        .map(([v, l]) => `<option value="${v}" ${p.graphic === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="meta" ${p.graphic === 'intro' ? '' : 'hidden'}>for <select id="mIntro">${[5, 10, 15, 20, 30, 60].map(s => `<option value="${s}" ${p.introSecs === s ? 'selected' : ''}>${s} seconds</option>`).join('')}</select></label>
    </div>
    ${soundPicker()}${sound ? `<div class="note" style="margin-top:10px">${sound}</div>` : ''}`;
  const snd = $('#mSnd'); if (snd) snd.onchange = e => control('sound', { address: e.target.value });
  $('#mPrev').onclick = () => control('prev');
  $('#mNext').onclick = () => control('next');
  $('#mStop').onclick = () => control('stop');
  const pl = $('#mPlay'); if (pl) pl.onclick = () => control(t && p.position > 0 ? 'resume' : 'play');
  const pa = $('#mPause'); if (pa) pa.onclick = () => control('pause');
  $('#mVol').oninput = e => { $('#mVolN').textContent = e.target.value + '%'; };
  $('#mVol').onchange = e => control('settings', { volume: e.target.value / 100 });
  $('#mMode').onchange = e => control('settings', { mode: e.target.value });
  $('#mGfx').onchange = e => control('settings', { graphic: e.target.value });
  $('#mIntro').onchange = e => control('settings', { introSecs: +e.target.value });
  $('#seek').onclick = e => { if (!t?.duration) return; const r = e.currentTarget.getBoundingClientRect();
    control('seek', { position: (e.clientX - r.left) / r.width * t.duration }); };
  tickPlayer();
}
// Ties the sound to one machine (the keyer), so no other Now Playing page can take it.
function soundPicker() {
  const g = MU.pages; if (!g?.addresses || (!g.addresses.length && !g.from)) return '';
  const all = [...new Set([...g.addresses, ...(g.from ? [g.from] : [])])];
  return `<label class="meta" style="display:block;margin-top:10px">Play the sound on <select id="mSnd"><option value="">Automatic (the page open longest)</option>${all.map(a =>
    `<option value="${esc(a)}"${a === g.from ? ' selected' : ''}>${esc(a)}${a === g.playing ? ' (playing now)' : g.addresses.includes(a) ? '' : ' (not connected)'}</option>`).join('')}</select></label>`;
}
// Where the music is heard from: the server lets only one Now Playing page play the sound.
function soundStatus() {
  const g = MU.pages; if (!g) return '';
  if (!g.total) return '<span style="color:var(--amber)">🔇 No Now Playing page is open, so nothing will be heard. Add the Now Playing URL to your keyer.</span>';
  if (!g.sound) return `<span style="color:var(--amber)">🔇 ${g.total} Now Playing page${g.total === 1 ? ' is' : 's are'} open, but all are set to graphic only (<span class="mono">audio=0</span>), so nothing will be heard.</span>`;
  return '';   // all good: say nothing (only warn when nothing would be heard)
}
function tickPlayer() {
  const p = MU.player, t = muTrack(p?.trackId), now = $('#tNow'); if (!now) return;
  const s = muPos(); now.textContent = fmtSec(s);
  $('#seekBar').style.width = t?.duration ? Math.min(100, s / t.duration * 100) + '%' : '0';
}

function drawLibrary() {
  const box = $('#lib'); if (!box) return;
  const ts = MU.tracks || [];
  $('#libN').textContent = ts.length ? `${ts.length} song${ts.length === 1 ? '' : 's'} · ${fmtSec(ts.reduce((a, t) => a + (t.duration || 0), 0))}` : '';
  box.innerHTML = !ts.length ? '<div class="empty">No songs yet. Drop some files above.</div>' : `<table>
    <tr><th></th><th>Title</th><th class="hide-sm">Album</th><th class="n">Length</th><th></th></tr>
    ${ts.map((t, i) => `<tr class="trk ${t.id === MU.player?.trackId ? 'cur' : ''}" data-id="${esc(t.id)}">
      <td style="width:52px">${artTag(t)}</td>
      <td><div class="tt">${esc(t.title)}</div><div class="meta">${esc(t.artist || '')}</div></td>
      <td class="hide-sm meta">${esc(t.album || '')}</td>
      <td class="n">${t.duration ? fmtSec(t.duration) : '–'}</td>
      <td class="acts"><button class="btn sm go" data-a="play">▶ Play</button>
        <button class="btn sm ghost" data-a="up" ${i ? '' : 'disabled'} title="Move up">↑</button>
        <button class="btn sm ghost" data-a="down" ${i < ts.length - 1 ? '' : 'disabled'} title="Move down">↓</button>
        <button class="btn sm" data-a="edit">Edit</button>
        ${S.me?.admin ? '<button class="btn sm danger" data-a="del">Delete</button>' : ''}</td></tr>`).join('')}</table>`;
  box.onclick = async e => {
    const b = e.target.closest('button[data-a]'); if (!b) return;
    const id = b.closest('.trk').dataset.id, t = muTrack(id), a = b.dataset.a;
    if (a === 'play') return control('play', { id });
    if (a === 'up' || a === 'down') {
      const ids = MU.tracks.map(x => x.id), i = ids.indexOf(id), j = a === 'up' ? i - 1 : i + 1;
      [ids[i], ids[j]] = [ids[j], ids[i]];
      try { await muCall('/order', 'POST', ids); drawLibrary(); } catch (err) { toast(err.message); }
      return;
    }
    if (a === 'edit') return editSong(t);
    if (a === 'del') {
      const ok = await confirmModal({ title: 'Delete this song?', body: `<b>${esc(t.title)}</b> is removed from the server.${MU.player?.trackId === id && MU.player.playing ? ' It\'s playing right now, so the music stops.' : ''}`, confirmText: 'Delete' });
      if (!ok) return;
      try { await muCall('/track/' + id, 'DELETE'); await muCall('/library'); drawLibrary(); drawPlayer(); } catch (err) { toast(err.message); }
    }
  };
}
function editSong(t) {
  openModal(`<div class="dlg" role="dialog" aria-modal="true"><h3>Edit song</h3>
    <div style="display:flex;gap:14px;align-items:center;margin-bottom:12px"><div class="trk" style="display:contents">${artTag(t)}</div>
      <div class="bar"><button class="btn sm" id="eArt">Change image…</button>${t.art ? '<button class="btn sm danger" id="eNoArt">Remove image</button>' : ''}</div></div>
    <input type="file" id="eFile" accept="image/jpeg,image/png,image/webp,image/gif" hidden>
    <label class="meta">Title</label><input id="eT" value="${esc(t.title)}">
    <label class="meta">Artist</label><input id="eA" value="${esc(t.artist || '')}">
    <label class="meta">Album</label><input id="eL" value="${esc(t.album || '')}">
    <div class="bar" style="justify-content:flex-end"><button class="btn ghost" data-a="no">Cancel</button><button class="btn primary" id="eOk">Save</button></div></div>`, null, (m, done) => {
    const refresh = async () => { await muCall('/library'); drawLibrary(); drawPlayer(); };
    // run a change, then redraw and close; say so if it fails
    const save = async (change, message) => { try { await change(); await refresh(); done(); if (message) toast(message); } catch (err) { toast(err.message); } };
    $('#eArt', m).onclick = () => $('#eFile', m).click();
    $('#eFile', m).onchange = e => { const f = e.target.files[0]; if (f) save(() => xhrUpload(`/overlay/api/music/track/${t.id}/art`, 'PUT', f, f.type), 'Image updated.'); };
    const na = $('#eNoArt', m); if (na) na.onclick = () => save(() => muCall(`/track/${t.id}/art`, 'DELETE'));
    $('#eOk', m).onclick = () => save(() => muCall('/track/' + t.id, 'POST', { title: $('#eT', m).value, artist: $('#eA', m).value, album: $('#eL', m).value }));
    $('#eT', m).focus();
  });
}

views.music = async () => {
  const here = pageGuard();
  loading('Music');
  await muCall('/library');
  if (!here()) return;
  try { await overlayInfo(); } catch {}
  if (!here()) return;
  muListen();
  V().innerHTML = `<div class="page" style="max-width:980px">
    <div class="bar" style="justify-content:space-between"><h1>Music</h1><span class="meta" id="ovStatus"></span></div>
    <p class="sub">Songs play through the <b>Now Playing</b> overlay page, which plays the audio and shows the song on screen.</p>
    <div class="card" id="np"></div>
    <h2>Songs <span class="meta" id="libN"></span></h2>
    <div class="drop" id="drop">Drop music files here, or <b>click to choose</b> · MP3, M4A, WAV, OGG, FLAC · up to 200 MB each
      <input type="file" id="mFiles" accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac" multiple hidden></div>
    <div id="uploads"></div>
    <div class="card" style="padding:6px 8px" id="lib"></div>
    <p class="note">The songs are heard and shown through the <b>Now Playing</b> overlay — its URL and options are on the <a href="#/overlays">Overlays</a> page.
      Only play music you have the rights to: YouTube can mute or block a stream that plays copyrighted songs.</p>
  </div>`;
  drawPlayer(); drawLibrary(); drawUploads(); drawOverlayStatus();
  const drop = $('#drop'), input = $('#mFiles');
  drop.onclick = e => { if (e.target !== input) input.click(); };
  input.onchange = () => { uploadSongs([...input.files]); input.value = ''; };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); uploadSongs([...e.dataTransfer.files]); };
  clearInterval(MU.tick);
  MU.tick = setInterval(tickPlayer, 500);   // stopped by muStopListening() when leaving the page
};

// =====================================================================
//  Graphics — OGraf packages (https://ograf.ebu.io): upload them here, then pick one as an overlay's look
//  (Overlays page → Change look). They are shown by the overlay itself, in a sandboxed frame.
// =====================================================================
const OG = { graphics: null, uploads: [] };
async function ogCall(path, method = 'GET', payload) {
  if (!S.me) throw new AuthError('Sign in first.');
  const { res, body } = await request('/overlay/api/ograf' + path, method, payload);
  if (res.status === 403) throw new Error(body.reason === 'ownerOnly' ? body.error : 'The server didn\'t accept your sign-in. Reload the page and sign in again.');
  if (!res.ok) throw new Error(body.error || 'Graphics server error ' + res.status);
  if (body.graphics) OG.graphics = body.graphics;
  return body;
}
const ogProps = g => Object.entries(g.schema?.properties || {}).filter(([, p]) => p && typeof p === 'object');
function ogCard(g) {
  const n = ogProps(g).length;
  return `<div class="card og" data-id="${esc(g.id)}">
    <div class="ogh">${g.thumbnail ? `<img src="${esc(g.thumbnail)}" alt="">` : '<div class="ogt">▭</div>'}
      <div style="min-width:0;flex:1"><b>${esc(g.name)}</b> <span class="meta">${esc(g.id)}${g.version ? ' · v' + esc(g.version) : ''} · ${n} field${n === 1 ? '' : 's'}</span>
        ${g.description ? `<div class="meta" style="margin-top:3px">${esc(g.description)}</div>` : ''}</div>
      ${S.me?.admin ? '<button class="btn sm ghost danger ogdel" title="Remove this graphic from the library">Delete</button>' : ''}</div></div>`;
}
async function uploadGraphics(files) {
  OG.uploads = OG.uploads.filter(u => !u.error);
  for (const file of files) {
    const u = { name: file.name, pct: 0 }; OG.uploads.push(u); drawGraphicUploads();
    try {
      if (!/\.zip$/i.test(file.name)) throw new Error('Choose the .ograf.zip package.');
      await xhrUpload('/overlay/api/ograf/upload', 'POST', file, 'application/zip', p => { u.pct = p; drawGraphicUploads(); });
      u.done = true;
    } catch (e) { u.error = e.message; }
    drawGraphicUploads();
  }
  await ogCall('/library'); drawGraphics();
  setTimeout(() => { OG.uploads = OG.uploads.filter(u => !u.done); drawGraphicUploads(); }, 4000);
}
function drawGraphicUploads() {
  const box = $('#ogUploads'); if (!box) return;
  box.innerHTML = OG.uploads.map(u => `<div class="upl">${esc(u.name)} — ${u.error ? `<span class="err">${esc(u.error)}</span>` : u.done ? '<span style="color:var(--green)">added</span>' : Math.round(u.pct * 100) + '%'}</div>`).join('');
}
function drawGraphics() {
  const box = $('#ogList'); if (!box) return;
  box.innerHTML = OG.graphics.length ? OG.graphics.map(ogCard).join('') : '<p class="note">No graphics yet. Upload an OGraf package (a <span class="mono">.ograf.zip</span> file) above.</p>';
  box.querySelectorAll('.card.og').forEach(c => {
    const id = c.dataset.id;
    c.querySelector('.ogdel').onclick = async () => {
      const g = OG.graphics.find(x => x.id === id);
      if (!await confirmModal({ title: 'Delete this graphic?', body: `“${esc(g.name)}” will be removed from the library, and any overlay using it goes back to its classic card. Upload the package again to bring it back.`, confirmText: 'Delete' })) return;
      try { await ogCall('/graphic/' + encodeURIComponent(id), 'DELETE'); await ogCall('/library'); drawGraphics(); } catch (e) { toast(e.message); }
    };
  });
}
views.graphics = async () => {
  const here = pageGuard();
  loading('Graphics');
  await ogCall('/library');
  if (!here()) return;
  V().innerHTML = `<div class="page" style="max-width:980px">
    <h1>Graphics</h1>
    <p class="sub">Graphics made in the <a href="https://ograf.ebu.io" target="_blank" rel="noopener">OGraf</a> format. Upload a package here, then use it as the look of an overlay: press <b>Change look</b> under the overlay on the <a href="#/overlays">Overlays</a> page and link its fields to what the overlay shows.</p>
    <div class="drop" id="ogDrop">Drop OGraf packages here, or <b>click to choose</b> · .ograf.zip · up to 50 MB
      <input type="file" id="ogFiles" accept=".zip,application/zip" multiple hidden></div>
    <div id="ogUploads"></div>
    <div id="ogList"></div>
    <p class="note">A graphic runs in a locked-down frame on the overlay page: it can't reach the control room, but it can load things from the internet, so only upload graphics you trust.</p>
  </div>`;
  drawGraphics(); drawGraphicUploads();
  const drop = $('#ogDrop'), input = $('#ogFiles');
  drop.onclick = e => { if (e.target !== input) input.click(); };
  input.onchange = () => { uploadGraphics([...input.files]); input.value = ''; };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); uploadGraphics([...e.dataTransfer.files]); };
};

// =====================================================================
//  Rundown and Chapters: two editable lists run from the control room or the API.
//  The rundown overlay shows the whole list; the chapters overlay is a lower third with the current title.
// =====================================================================
const LIST_PAGES = {
  rundown: {
    path: '/rundown', title: 'Rundown', noun: 'topic', overlay: '/overlay/rundown/',
    sub: 'The show\'s topics, in order. The <b>Rundown</b> overlay shows them with the live one highlighted. Change the order or move to the next topic here, or with API calls from a Stream Deck, switcher or script.',
    state: v => !v.topics.length ? '<span class="pill">No topics</span>' : v.finished ? '<span class="pill ok">Finished</span>'
      : v.current ? `<span class="pill live">Live: ${v.current} of ${v.topics.length}</span>` : '<span class="pill warn">Not started</span>',
    onScreenLabel: v => v.visible ? 'Hide on screen' : 'Show on screen',
    rowAction: { action: 'goto', label: '▶ Live', title: 'Make this the live topic' },
    prevOff: v => v.current === 0 && !v.finished, nextOff: v => !v.topics.length || v.finished,
    api: (curl, call) => [
      [curl('/next'), 'Move to the next topic. After the last one the show is finished; the topics all show as done'],
      [curl('/prev'), 'Back one topic'],
      [curl('/goto', ` -d '{"topic": 3}'`), 'Make topic 3 live (<span class="mono">"topic": 0</span> goes back to the start)'],
      [curl('/move', ` -d '{"topic": 4, "to": 2}'`), 'Move topic 4 to place 2. The live topic stays live'],
      [curl('/add', ` -d '{"text": "Weather", "at": 2}'`), 'Add a topic (at the end if <span class="mono">at</span> is left out)'],
      [curl('/remove', ` -d '{"topic": 2}'`), 'Remove topic 2'],
      [curl('/hide') + '   (or /show)', 'Take the rundown off screen, or put it back'],
      [curl('/reset') + '   (or /clear)', 'Nothing live yet, or remove every topic'],
      [call('PUT', `-d '{"title": "Tonight", "topics": ["Top story", "Weather", "Sports"]}'`), 'Replace the whole list, and optionally the title. The live topic stays live if it is still in the list'],
      [call('GET', ''), 'Read the rundown: title, topics with their numbers, ids and status (done, current, upcoming), and which is live'],
    ],
  },
  chapters: {
    path: '/chapters', title: 'Chapters', noun: 'chapter', overlay: '/overlay/chapters/', times: true,
    sub: 'Lower-third titles for the parts of the show. Pick a chapter to put its title on screen; it stays up until you hide it. Change chapters here, or with API calls from a Stream Deck, switcher or script.',
    state: v => v.visible && v.current ? `<span class="pill live">On screen: ${esc(v.topics[v.current - 1].text)}</span>` : v.current ? '<span class="pill warn">Hidden</span>' : '<span class="pill">Nothing chosen</span>',
    onScreenLabel: v => v.visible ? 'Hide lower third' : 'Show lower third',
    rowAction: { action: 'show', label: '▶ Show', title: 'Put this chapter\'s title on screen' },
    prevOff: v => v.current <= 1, nextOff: v => !v.topics.length || v.current === v.topics.length, noReset: true,
    api: (curl, call, get) => [
      [curl('/show', ` -d '{"topic": 3}'`), 'Put chapter 3\'s title on screen. Without a topic it shows the current chapter (the first, if none is chosen)'],
      [curl('/hide'), 'Take the lower third off screen'],
      [curl('/next'), 'Choose the next chapter. If the lower third is up its title changes; if not, nothing appears. Add <span class="mono">?show=true</span> to bring it up too'],
      [curl('/prev'), 'Back one chapter (also takes <span class="mono">?show=true</span>)'],
      [curl('/goto', ` -d '{"topic": 3, "show": true}'`), 'Choose chapter 3, and with <span class="mono">show</span> put it on screen'],
      [curl('/move', ` -d '{"topic": 4, "to": 2}'`), 'Move chapter 4 to place 2. The chosen chapter stays chosen'],
      [curl('/add', ` -d '{"text": "Weather", "at": 2}'`), 'Add a chapter (at the end if <span class="mono">at</span> is left out)'],
      [curl('/remove', ` -d '{"topic": 2}'`), 'Remove chapter 2'],
      [curl('/clear'), 'Remove every chapter'],
      [call('PUT', `-d '{"topics": ["Intro", "Weather", "Sports"], "current": 1, "visible": true}'`), 'Replace the whole list, optionally choosing a chapter and showing it'],
      [call('GET', ''), 'Read the chapters: topics with their numbers and ids, which is chosen (<span class="mono">current</span>) and whether the lower third is up (<span class="mono">visible</span>)'],
      [get('/times'), 'Read the stream times: when each chapter first went on screen, and the lines for the YouTube description'],
      [curl('/times/set', ` -d '{"topic": 3, "time": "12:34"}'`), 'Set a chapter\'s time by hand'],
      [curl('/times/forget', ` -d '{"topic": 3}'`), 'Forget a chapter\'s time; it is noted again next time it goes on screen'],
      [curl('/times/shift', ` -d '{"seconds": -5}'`), 'Move every time earlier (negative) or later'],
      [curl('/times/clear'), 'Forget every time'],
      [curl('/times/clock', ` -d '{"now": "12:30"}'`), 'Start the clock by hand, for a stream YouTube doesn\'t know about (<span class="mono">{}</span> = the stream starts now)'],
      [curl('/times/auto'), 'Go back to using YouTube\'s start time'],
      [curl('/times', ` -d '{"intro": "Welcome", "adjust": -5}'`), 'Settings: the text of the 0:00 line, and seconds added to each new time'],
    ],
  },
};
// The API reference for a list overlay (rundown or chapters), shown on the API page.
function listApiHtml(key, host) {
  const cfg = LIST_PAGES[key], api = host + '/overlay/api' + cfg.path;
  const curl = (path, extra = '') => `curl -sk -X POST -H "X-Control-Key: $KEY"${extra} ${api}${path}`;
  const call = (method, body) => `curl -sk${method === 'GET' ? '' : ' -X ' + method} -H "X-Control-Key: $KEY" ${body} ${api}`.replace(/  +/g, ' ');
  const get = path => `curl -sk -H "X-Control-Key: $KEY" ${api}${path}`;
  return `<h2>${cfg.title}</h2>
    <div class="card">
    <p class="note" style="margin-top:0">A ${cfg.noun} is named by number (1 is the first) or by id. Edit it by hand on the <a href="#/${key}">${cfg.title}</a> page; the overlay is on the <a href="#/overlays">Overlays</a> page.</p>
    ${apiRows(cfg.api(curl, call, get))}</div>`;
}
views.api = async () => {
  const host = `https://${location.host}`;
  V().innerHTML = `<div class="page" style="max-width:900px">
    <h1>API</h1>
    <p class="sub">Anything that can send a web request (a Stream Deck, a switcher, a script) can run the overlays.</p>
    <div class="card">
      <dl class="kv">
        <dt>Key</dt><dd>Send the <b>control key</b> (<span class="mono">CONTROL_KEY</span> in <span class="mono">/etc/overlay-relay.env</span> on the server) in an <span class="mono">X-Control-Key</span> header. In the examples below, <span class="mono">$KEY</span> is that key.</dd>
        <dt>Details</dt><dd>Send them as JSON, or as <span class="mono">?name=value</span> on the address.</dd>
        <dt>Address</dt><dd><span class="mono">${esc(host)}/overlay/api</span></dd>
      </dl>
    </div>
    ${overlayApiHtml(host)}
    ${musicApiHtml(host)}
    ${ografApiHtml(host)}
    ${listApiHtml('rundown', host)}
    ${listApiHtml('chapters', host)}
  </div>`;
};
const apiRows = rows => `<table>${rows.map(([c, what]) => `<tr><td class="path" style="white-space:normal;word-break:break-all">${esc(c)}</td><td class="val">${what}</td></tr>`).join('')}</table>`;
const mono = t => `<span class="mono">${t}</span>`;
// The chat overlay and the calls every overlay shares.
function overlayApiHtml(host) {
  const api = host + '/overlay/api', k = '-H "X-Control-Key: $KEY"';
  return `<h2>Overlays in general</h2>
    <div class="card">
    <p class="note" style="margin-top:0">These work on every overlay. Showing a chat message is what the chat board does when you click a message. The overlay pages themselves are on the <a href="#/overlays">Overlays</a> page.</p>
    ${apiRows([
      [`curl -sk -X POST ${k} -d '{"author": "Sam", "text": "Hello!"}' ${api}/show`, `Put a chat message on screen, replacing the one showing. It takes ${mono('author')}, ${mono('text')} (up to 600 characters), ${mono('avatar')} (an https address), ${mono('amount')} for a Super Chat, ${mono('tag')}, and ${mono('member')} or ${mono('moderator')} (true or false)`],
      [`curl -sk -X POST ${k} ${api}/clear`, 'Take the chat message off screen'],
      [`curl -sk ${k} ${api}/info`, `How many overlay pages are connected (${mono('viewers')}, and ${mono('roles')}: chat, music, rundown, chapters) and the message on screen now`],
      [`curl -sk ${api}/health`, 'Answers <span class="mono">{"ok":true}</span> if the server is running. Needs no key'],
      [`curl -sk -N ${api}/events`, `The live feed the overlay pages listen to (Server-Sent Events). Needs no key. Add ${mono('?role=music')}, ${mono('rundown')} or ${mono('chapters')} to get that overlay's feed`],
    ])}
    <p class="note">Without the key, a script gets “Sign in to the control room first” (403) from every call above except health, events, and the music audio and artwork the overlay pages fetch.</p>
    </div>`;
}
// OGraf graphics.
function ografApiHtml(host) {
  const api = host + '/overlay/api/ograf', k = '-H "X-Control-Key: $KEY"';
  return `<h2>Graphics (OGraf)</h2>
    <div class="card">
    <p class="note" style="margin-top:0">Graphics are named by the id in their manifest (read the library to see them). Manage the library by hand on the <a href="#/graphics">Graphics</a> page.</p>
    ${apiRows([
      [`curl -sk ${k} ${api}/library`, 'The graphics in the library, with the fields each one takes'],
      [`curl -sk -X POST ${k} -H "Content-Type: application/zip" --data-binary @graphic.ograf.zip ${api}/upload`, 'Add a graphic to the library from its package (.ograf.zip, up to 50 MB). Uploading one with the same id replaces it'],
      [`curl -sk -X DELETE ${k} ${api}/graphic/lower-third`, 'Remove a graphic from the library'],
    ])}
    <h3 class="h3">Overlay looks</h3>
    <p class="note">Give the chat, Now Playing, rundown or chapters overlay a graphic as its look. Overlays are ${mono('chat')}, ${mono('music')}, ${mono('rundown')} and ${mono('chapters')}. A field is linked to one of the overlay's values (${mono('{"source": "author"}')}) or to typed text, where ${mono('{author}')} puts a value in (${mono('{"text": "From {author}"}')}). Fields not listed keep the graphic's own value.</p>
    ${apiRows([
      [`curl -sk ${k} ${api}/looks`, 'Every overlay: the values it can give a graphic, and its look now'],
      [`curl -sk -X PUT ${k} -d '{"graphic": "lower-third", "fields": {"title": {"source": "author"}, "subtitle": {"source": "text"}}, "change": "replay"}' ${api}/looks/chat`, `Use a graphic as the chat overlay's look. ${mono('change')}: ${mono('update')} (default) changes it in place when what's on screen changes, ${mono('replay')} takes it off and brings it on again`],
      [`curl -sk -X DELETE ${k} ${api}/looks/chat`, 'Back to the classic card'],
    ])}
    </div>`;
}
// The Now Playing overlay's music library and player.
function musicApiHtml(host) {
  const api = host + '/overlay/api/music', k = '-H "X-Control-Key: $KEY"';
  const post = body => `curl -sk -X POST ${k} -d '${body}' ${api}/control`;
  return `<h2>Music</h2>
    <div class="card">
    <p class="note" style="margin-top:0">The Now Playing overlay plays whatever the player is set to. Songs are named by id (read the library to see them). Each player call answers with the player's new state. Edit the library by hand on the <a href="#/music">Music</a> page.</p>
    <h3 class="h3">Player</h3>
    ${apiRows([
      [post('{"action": "play"}'), `Play. With ${mono('"id": "…"')} it plays that song; without, it carries on with the current one (or the first song). ${mono('"position": 30')} starts 30 seconds in`],
      [post('{"action": "pause"}'), 'Pause'],
      [post('{"action": "resume"}'), 'Carry on after a pause'],
      [post('{"action": "stop"}'), 'Stop, and go back to the start of the song'],
      [post('{"action": "next"}') + '   (or "prev")', 'Next song, wrapping to the first. “prev” goes back to the start of the song if it has played for more than 3 seconds, and to the one before otherwise'],
      [post('{"action": "seek", "position": 90}'), 'Jump to 90 seconds into the song'],
      [post('{"action": "settings", "volume": 0.8}'), `Volume, from 0 to 1. ${mono('settings')} also takes the following, alone or together`],
      [post('{"action": "settings", "mode": "next"}'), `What happens when a song ends: ${mono('stop')}, ${mono('next')} (play on through the list, then stop), ${mono('loop')} (play on, back to the first after the last), or ${mono('repeat')} (the same song again)`],
      [post('{"action": "settings", "graphic": "intro", "introSecs": 10}'), `When the song graphic is on screen: ${mono('always')} while it plays, ${mono('intro')} for ${mono('introSecs')} seconds (3 to 600) at the start, or ${mono('off')}`],
    ])}
    <h3 class="h3">Library</h3>
    ${apiRows([
      [`curl -sk ${k} ${api}/library`, `The songs (id, title, artist, album, duration, size, artwork), the player's state, and which overlay pages are connected`],
      [`curl -sk -X POST ${k} -H "Content-Type: audio/mpeg" --data-binary @song.mp3 "${api}/upload?title=Song&artist=Band"`, `Add a song. Send the file as the body with its type (${mono('audio/mpeg')}, ${mono('audio/mp4')}, ${mono('audio/wav')}, ${mono('audio/ogg')}, ${mono('audio/opus')} or ${mono('audio/flac')}); ${mono('title')}, ${mono('artist')}, ${mono('album')} and ${mono('duration')} (seconds) go on the address. Up to 200 MB, within the library's size limit. The answer holds the new song's id`],
      [`curl -sk -X POST ${k} -d '{"title": "New title", "artist": "Band"}' ${api}/track/ID`, 'Change a song\'s title, artist, album or duration'],
      [`curl -sk -X PUT ${k} -H "Content-Type: image/jpeg" --data-binary @cover.jpg ${api}/track/ID/art`, `Set a song's artwork (${mono('image/jpeg')}, ${mono('png')}, ${mono('webp')} or ${mono('gif')}, up to 5 MB)`],
      [`curl -sk -X DELETE ${k} ${api}/track/ID/art`, 'Remove a song\'s artwork'],
      [`curl -sk -X DELETE ${k} ${api}/track/ID`, 'Delete a song (and stop the player if it was playing it)'],
      [`curl -sk -X POST ${k} -d '["ID1", "ID2", "ID3"]' ${api}/order`, 'Put the songs in this order. Any left out go to the end'],
      [`curl -sk ${api}/audio/ID`, `A song's audio file, and ${mono('/art/ID')} for its artwork. These need no key: the overlay page fetches them`],
    ])}
    </div>`;
}
const LP = { rundown: { v: null, pending: false }, chapters: { v: null, pending: false }, times: { v: null, pending: false } };
let lpOpen = null, lpEs = null;   // the list page being shown; the live feed from the server
function rdStop() { lpEs?.close(); lpEs = null; lpOpen = null; }
function rdListen() {
  if (lpEs) return;
  lpEs = new EventSource('/overlay/api/events?role=control');
  for (const key of Object.keys(LIST_PAGES)) lpEs.addEventListener(key, e => {
    LP[key].v = JSON.parse(e.data);
    if (key !== lpOpen) return;
    // don't redraw under someone who is typing; it redraws when they leave the box
    if (document.activeElement?.classList.contains('rdt')) { LP[key].pending = true; return; }
    drawList(key);
  });
  lpEs.addEventListener('chapterTimes', e => {
    const old = LP.times.v?.note, v = LP.times.v = JSON.parse(e.data);
    if (lpOpen !== 'chapters') return;
    if (v.note && v.note !== old) toast(v.note);
    if (document.activeElement?.closest('#tmCard') && document.activeElement.tagName === 'INPUT') { LP.times.pending = true; return; }
    drawTimes(); drawList('chapters');
  });
  lpEs.onerror = () => { if (lpEs?.readyState === EventSource.CLOSED) { lpEs = null; setTimeout(() => S.me && /^#\/(rundown|chapters)/.test(location.hash) && rdListen(), 5000); } };
}
// one action on a list; the server answers with the new state and sends it to the overlay too
async function rd(key, action, payload) {
  try { LP[key].v = await ovCall(LIST_PAGES[key].path + (action ? '/' + action : ''), action ? 'POST' : 'PUT', payload || {}); if (key === lpOpen) drawList(key); }
  catch (e) { toast(e.message); }
}
function drawList(key) {
  const cfg = LIST_PAGES[key], P = LP[key], v = P.v, list = $('#rdList'); if (!v || !list) return;
  P.pending = false;
  const n = v.topics.length;
  $('#rdState').innerHTML = cfg.state(v);
  $('#rdShow').textContent = cfg.onScreenLabel(v);
  $('#rdPrev').disabled = cfg.prevOff(v); $('#rdNext').disabled = cfg.nextOff(v);
  if (document.activeElement?.id !== 'rdTitle') $('#rdTitle').value = v.title;
  const at = key === 'chapters' ? Object.fromEntries((LP.times.v?.marks || []).map(m => [m.id, m.time])) : null;   // the time each chapter first went on screen
  list.innerHTML = n ? v.topics.map((t, i) => `<div class="rdrow ${key === 'chapters' && t.status === 'done' ? 'upcoming' : t.status}${at ? ' withtime' : ''}" data-id="${esc(t.id)}">
      <div class="n">${t.status === 'done' && key === 'rundown' ? '✓' : t.number}</div>
      <input class="rdt" value="${esc(t.text)}" maxlength="120" aria-label="${cfg.noun} ${t.number}">${at ? `<div class="tm mono" title="Time in the stream when it first went on screen">${at[t.id] || '—'}</div>` : ''}
      <div class="acts"><button class="btn sm go" data-a="${cfg.rowAction.action}" title="${esc(cfg.rowAction.title)}">${cfg.rowAction.label}</button>
        <button class="btn sm ghost" data-a="up" ${i ? '' : 'disabled'} title="Move up">↑</button>
        <button class="btn sm ghost" data-a="down" ${i < n - 1 ? '' : 'disabled'} title="Move down">↓</button>
        <button class="btn sm danger" data-a="del" title="Remove">✕</button></div></div>`).join('')
    : `<div class="empty">No ${cfg.noun}s yet. Add the first one below, or paste a list.</div>`;
}
// The times chapters went on screen, as time into the stream, ready for the YouTube description.
function drawTimes() {
  const v = LP.times.v, card = $('#tmCard'); if (!v || !card) return;
  LP.times.pending = false;
  const stream = v.show ? `Stream <b>${esc(v.show.title)}</b>, started ${fmtDate(v.show.startedAt)} (${v.show.source === 'youtube' ? 'from YouTube' : 'clock started by hand'}).`
    : 'No stream yet. The first time a chapter goes on screen during a live broadcast, its time in the stream is noted.';
  card.innerHTML = `<div class="meta">${stream}</div>
    ${v.note ? `<div class="err" style="margin-top:6px">${esc(v.note)}</div>` : ''}
    ${v.marks.length ? `<table style="margin-top:10px"><tbody>${v.marks.map(m => `<tr data-id="${esc(m.id)}"><td style="width:110px"><input class="tmt mono" value="${esc(m.time)}" aria-label="Time of ${esc(m.text)}" style="width:100px"></td><td>${esc(m.text)}</td>
        <td style="width:40px"><button class="btn sm danger" data-a="forget" title="Forget this time; it is noted again the next time this chapter goes on screen">✕</button></td></tr>`).join('')}</tbody></table>` : '<div class="note" style="margin-top:8px">No times yet.</div>'}
    ${v.waiting.length && v.marks.length ? `<div class="note">Not on screen yet: ${v.waiting.map(w => esc(w.text)).join(', ')}</div>` : ''}
    ${v.warnings.map(w => `<div class="note" style="color:var(--amber)">${esc(w)}</div>`).join('')}
    <h3 class="h3">Copy into the description</h3>
    <textarea readonly rows="${Math.max(3, v.text.split('\n').length)}" style="width:100%;font-family:ui-monospace,Consolas,monospace">${esc(v.text)}</textarea>
    <div class="bar" style="margin-top:8px"><button class="btn primary" id="tmCopy">Copy</button>
      <span class="meta">YouTube turns lines like “2:15 Weather” into chapters. It needs a first line at 0:00, at least 3 chapters, and 10 seconds or more between them.</span></div>
    <h3 class="h3">Settings</h3>
    <div class="bar">
      <label class="meta">First line (0:00) <input id="tmIntro" value="${esc(v.intro)}" maxlength="60" style="width:160px"></label>
      <label class="meta">Adjust new times by <input id="tmAdjust" type="number" value="${v.adjust}" style="width:70px"> seconds</label></div>
    <div class="bar" style="margin-top:8px">
      <input id="tmNow" placeholder="Stream is at… (e.g. 12:30)" style="width:190px"><button class="btn" id="tmClock" title="For a stream YouTube doesn't know about: times count from here">Start the clock</button>
      ${v.show?.source === 'manual' ? '<button class="btn" data-a="auto">Use YouTube\'s start time</button>' : ''}
      <label class="meta">Move all times by <input id="tmShift" type="number" value="-5" style="width:70px"> s</label><button class="btn" id="tmShiftGo">Apply</button>
      <button class="btn danger" id="tmClear">Clear times</button></div>`;
}
async function tm(action, payload) {
  try { LP.times.v = await ovCall('/chapters/times' + (action ? '/' + action : ''), 'POST', payload || {}); }
  catch (e) { toast(e.message); }
  drawTimes(); drawList('chapters');
}
function wireTimes() {
  const card = $('#tmCard');
  card.onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.id === 'tmCopy') copyText(b, LP.times.v.text, 'Copy failed — select the text and copy it by hand.');
    else if (b.dataset.a === 'forget') tm('forget', { id: b.closest('tr').dataset.id });
    else if (b.dataset.a === 'auto') tm('auto');
    else if (b.id === 'tmClock') tm('clock', { now: $('#tmNow').value.trim() });
    else if (b.id === 'tmShiftGo') tm('shift', { seconds: $('#tmShift').value });
    else if (b.id === 'tmClear' && LP.times.v.marks.length && await confirmModal({ title: 'Clear the times?', body: 'Every chapter time is forgotten. Chapters are timed again as they go on screen.', confirmText: 'Clear times' })) tm('clear');
  };
  card.onchange = e => {
    const t = e.target;
    if (t.classList.contains('tmt')) tm('set', { id: t.closest('tr').dataset.id, time: t.value });
    else if (t.id === 'tmIntro') tm('', { intro: t.value });
    else if (t.id === 'tmAdjust') tm('', { adjust: t.value });
  };
  card.onfocusout = () => setTimeout(() => { if (LP.times.pending && !(document.activeElement?.closest('#tmCard') && document.activeElement.tagName === 'INPUT')) { drawTimes(); drawList('chapters'); } }, 0);
}
function listView(key) {
  const cfg = LIST_PAGES[key];
  return async () => {
    const here = pageGuard();
    loading(cfg.title);
    const [v, times] = await Promise.all([ovCall(cfg.path), cfg.times ? ovCall('/chapters/times') : null]);
    try { await overlayInfo(); } catch {}
    if (!here()) return;
    lpOpen = key; LP[key].v = v; if (times) LP.times.v = times;
    V().innerHTML = `<div class="page" style="max-width:900px">
    <div class="bar" style="justify-content:space-between"><h1>${cfg.title}</h1><span class="meta" id="ovStatus"></span></div>
    <p class="sub">${cfg.sub}</p>
    <div class="card">
      <div class="bar" style="justify-content:space-between">
        <div class="bar"><input id="rdTitle" maxlength="60" style="width:260px" aria-label="Title shown on screen"><span id="rdState"></span></div>
        <div class="bar">
          <button class="btn" id="rdPrev">◀ Previous</button><button class="btn go" id="rdNext">Next ${cfg.noun} ▶</button>
          ${cfg.noReset ? '' : '<button class="btn" id="rdReset" title="Back to the start: nothing live yet">Reset</button>'}
          <button class="btn" id="rdShow"></button></div></div>
      <div id="rdList" style="margin-top:12px"></div>
      <div class="bar" style="margin-top:10px">
        <input id="rdNew" maxlength="120" placeholder="Add a ${cfg.noun}" style="flex:1;min-width:200px"><button class="btn primary" id="rdAdd">Add</button>
        <button class="btn" id="rdPaste">Paste a list…</button><button class="btn danger" id="rdClear">Clear all</button></div>
    </div>
    ${cfg.times ? '<h2>Times for the YouTube description</h2><div class="card" id="tmCard"></div>' : ''}
    <p class="note">This overlay's address and options are on the <a href="#/overlays">Overlays</a> page; the API calls are on the <a href="#/api">API</a> page.</p>
  </div>`;
    if (cfg.times) { drawTimes(); wireTimes(); }
    drawList(key); drawOverlayStatus(); rdListen();
    const list = $('#rdList');
    list.onclick = e => {
      const b = e.target.closest('button[data-a]'); if (!b) return;
      const id = b.closest('.rdrow').dataset.id, a = b.dataset.a, i = LP[key].v.topics.findIndex(t => t.id === id);
      if (a === 'up') rd(key, 'move', { id, to: i });
      else if (a === 'down') rd(key, 'move', { id, to: i + 2 });
      else if (a === 'del') rd(key, 'remove', { id });
      else rd(key, a, { id });   // goto or show
    };
    // a text change is saved when you leave the box or press Enter
    list.onchange = e => { if (e.target.classList.contains('rdt')) rd(key, '', { topics: [...list.querySelectorAll('.rdrow')].map(r => ({ id: r.dataset.id, text: r.querySelector('.rdt').value })) }); };
    list.onfocusout = () => setTimeout(() => { if (LP[key].pending && !document.activeElement?.classList.contains('rdt')) drawList(key); }, 0);
    list.onkeydown = e => { if (e.key === 'Enter' && e.target.classList.contains('rdt')) e.target.blur(); };
    $('#rdTitle').onchange = e => rd(key, '', { title: e.target.value });
    $('#rdPrev').onclick = () => rd(key, 'prev'); $('#rdNext').onclick = () => rd(key, 'next');
    const reset = $('#rdReset'); if (reset) reset.onclick = () => rd(key, 'reset');
    $('#rdShow').onclick = () => rd(key, LP[key].v.visible ? 'hide' : 'show');
    const add = async () => { const t = $('#rdNew').value.trim(); if (!t) return; await rd(key, 'add', { text: t }); $('#rdNew').value = ''; $('#rdNew').focus(); };
    $('#rdAdd').onclick = add; $('#rdNew').onkeydown = e => { if (e.key === 'Enter') add(); };
    $('#rdPaste').onclick = () => openModal(`<div class="dlg" role="dialog" aria-modal="true"><h3>Paste a list</h3>
        <p>One ${cfg.noun} per line. This replaces the current list.</p><textarea id="rdText" rows="10" style="min-height:160px" placeholder="Top story&#10;Weather&#10;Sports">${esc(LP[key].v.topics.map(t => t.text).join('\n'))}</textarea>
        <div class="bar" style="justify-content:flex-end"><button class="btn" data-a="no">Cancel</button><button class="btn primary" id="rdOk">Replace the list</button></div></div>`, null, (m, done) => {
      $('#rdText', m).focus();
      $('#rdOk', m).onclick = () => { rd(key, '', { topics: $('#rdText', m).value.split('\n').map(x => x.trim()).filter(Boolean), current: 0 }); done(); };
    });
    $('#rdClear').onclick = async () => {
      if (!LP[key].v.topics.length) return;
      if (await confirmModal({ title: 'Clear the list?', body: 'Every ' + cfg.noun + ' is removed.', confirmText: 'Clear all' })) rd(key, 'clear');
    };
  };
}
views.rundown = listView('rundown');
views.chapters = listView('chapters');

// =====================================================================
//  Settings
// =====================================================================
views.settings = async () => {
  const here = pageGuard();
  await loadMe();
  if (!here() || !S.me) return;
  const c = S.channel, ch = S.me?.channel || {};
  V().innerHTML = `<div class="page">
    <h1>Settings</h1><p class="sub">Your sign-in and the YouTube channel this control room manages.</p>
    <div class="card">
      <div class="bar" style="align-items:flex-start;gap:14px">
        <img src="${esc(c?.snippet?.thumbnails?.default?.url || ch.thumb)}" alt="" style="width:48px;height:48px;border-radius:50%">
        <div style="flex:1"><b style="font-size:15px">${esc(c?.snippet?.title || ch.title)}</b>
          <div class="meta">${esc(c?.snippet?.customUrl || '')} · <span class="mono">${esc(ch.id)}</span></div>
          <dl class="kv" style="margin-top:10px">
            <dt>You're signed in as</dt><dd>${esc(S.me.email)} · until ${fmtDate(S.me.expires)}</dd>
            <dt>YouTube connection</dt><dd>${ch.broken ? '<span class="pill live">Needs reconnecting</span>' : '<span class="pill ok">Working</span>'}
              <span class="meta">· connected by ${esc(ch.connectedBy)} on ${fmtDate(ch.connectedAt)} · last token refresh ${fmtTime(ch.lastRefresh)}</span></dd>
            <dt>Access</dt><dd>Read and manage: go live, stop, stream keys, chat. ${S.me.admin ? 'You\'re the owner, so you can also delete and disconnect.' : 'Only the control room owner can delete or disconnect.'}</dd>
          </dl>
          <div class="bar" style="margin-top:12px">
            <button class="btn" data-do="reconnect">Reconnect YouTube</button>
            <button class="btn" data-do="signOut">Sign out</button>
            ${S.me.admin ? '<button class="btn" id="outAll">Sign out everyone</button><button class="btn danger" id="disc">Disconnect channel</button>' : ''}
          </div>
          <p class="note">The server keeps the YouTube connection, so it doesn't time out. <b>Reconnect YouTube</b> is only needed if Google revokes it (for example, after a password change). <b>Sign out</b> only signs out this browser.</p>
        </div></div>
    </div>
    ${S.me.admin ? '<h2>Who is signed in</h2><div class="card" id="sess"><span class="meta">Loading…</span></div>' : ''}
    <h2>Quota</h2>
    <div class="card"><div class="bar" style="justify-content:space-between">
      <span>About <b>${num(S.quota)}</b> units used by this browser tab session, out of 10,000 per day for your whole Google Cloud project.</span>
      <button class="btn sm" id="rq">Reset counter</button></div></div>
    <h2>Google setup</h2>
    <div class="card"><div class="bar" style="justify-content:space-between">
      <span>How the Google Cloud project, the APIs and the sign-in key were set up.</span>
      <button class="btn sm" data-do="showWelcome">Show the setup guide</button></div></div>
  </div>`;
  const outAll = $('#outAll'); if (outAll) outAll.onclick = async () => {
    if (!await post('/auth/logout-all')) return;
    setSignedOut(); await loadMe(); route();
  };
  const disc = $('#disc'); if (disc) disc.onclick = async () => {
    const ok = await confirmModal({ title: 'Disconnect the YouTube channel?',
      body: 'The server forgets the channel and Google revokes its access. <b>Everyone</b> is signed out, and the next sign-in has to connect the channel again. Use this to switch channels or if you no longer want this control room to manage it.',
      confirmText: 'Disconnect channel', typeToConfirm: 'DISCONNECT' });
    if (!ok) return;
    if (!await post('/auth/disconnect')) return;
    setSignedOut(); await loadMe(); route();
  };
  $('#rq').onclick = () => { S.quota = 0; addQuota(0); views.settings(); };
  if (S.me.admin) drawSessions();
};

// The owner can end one sign-in: a manager who left the channel, or a browser left signed in somewhere.
async function drawSessions() {
  const { res, body } = await request('/auth/sessions').catch(() => ({ res: {}, body: {} })), box = $('#sess');
  if (!box) return;
  if (!res.ok) { box.innerHTML = '<span class="err">Could not load the list.</span>'; return; }
  box.innerHTML = `<table><tr><th>Account</th><th>Signed in</th><th>Last used</th><th>Ends</th><th></th></tr>${body.sessions.map(s => `<tr>
    <td>${esc(s.email)}${s.current ? ' <span class="pill ok">This browser</span>' : ''}${s.ip ? `<div class="meta">${esc(s.ip)}</div>` : ''}</td>
    <td>${fmtDate(s.created)}</td><td>${fmtDate(s.seen)}</td><td>${fmtDate(s.expires)}</td>
    <td class="acts">${s.current ? '' : `<button class="btn sm danger" data-end="${esc(s.id)}">End</button>`}</td></tr>`).join('')}</table>`;
  box.onclick = async e => {
    const b = e.target.closest('[data-end]'); if (!b) return;
    b.disabled = true;
    try {
      const r = await request('/auth/sessions/end', 'POST', { id: b.dataset.end });
      if (!r.res.ok && r.res.status !== 404) throw new Error(r.body.error || r.res.status);
      drawSessions();
    } catch (err) { b.disabled = false; toast('That didn\'t work: ' + err.message); }
  };
}

// =====================================================================
//  Welcome: how to connect the app to Google. Shown the first time this browser opens the app,
//  and again from "Google setup guide" (sign-in page and Settings).
// =====================================================================
function showWelcome() {
  const cb = `${location.origin}/auth/callback`;
  const li = t => `<li style="margin-bottom:10px">${t}</li>`;
  return openModal(`<div class="dlg wide" role="dialog" aria-modal="true" aria-labelledby="wlTitle">
      <h3 id="wlTitle" style="font-size:19px">Welcome to the control room</h3>
      <p>This app manages your YouTube channel through Google's YouTube APIs, so Google has to be set up once. It takes about 10 minutes, and you only do it on the first install.</p>
      <ol style="padding-left:20px;margin:0 0 6px;color:var(--text)">
        ${li(`<b>Make a Google Cloud project.</b> Open <span class="mono">console.cloud.google.com</span>, sign in with the Google account that manages the channel, and create a new project.`)}
        ${li(`<b>Turn on the YouTube API.</b> In <i>APIs &amp; Services → Library</i>, enable <b>YouTube Data API v3</b>.`)}
        ${li(`<b>Fill in the branding.</b> In <i>Google Auth Platform → Branding</i> (older consoles: <i>APIs &amp; Services → OAuth consent screen</i>), enter the <b>app name</b>, a <b>user support email</b> and a <b>developer contact email</b>, then <b>Save</b>. Google also asks for three <b>App domain</b> links: the <b>application home page</b>, <b>privacy policy</b> and <b>terms of service</b>. Each must be on a domain you list under <b>Authorized domains</b> (for example <span class="mono">example.com</span>). Use this server's address for the home page; for a private app the other two can be any page on that domain. Leave the logo empty. Under <i>Audience</i> choose <b>External</b>.`)}
        ${li(`<b>Publish the app.</b> Google will not let you publish until the branding is saved. Then, under <i>Audience</i>, find <b>Publishing status: Testing</b> and press <b>Publish app → Confirm</b>; it should read “In production”.
          <br><span class="meta">Do not skip this: a testing app's Google connection expires after 7 days, which would sign the server out between shows. Google will warn that the app is unverified when you sign in; for an app only you use, that's expected: choose Advanced → continue.</span>`)}
        ${li(`<b>Make the sign-in key.</b> In <i>APIs &amp; Services → Credentials</i>, choose <i>Create credentials → OAuth client ID → Web application</i>. Under <b>Authorized redirect URIs</b> add:
          <div class="bar" style="margin:6px 0 2px"><span class="mono" style="word-break:break-all">${esc(cb)}</span><button class="btn sm" id="wlCopy">Copy</button></div>
          <span class="meta">Google only accepts a public domain here (or localhost). If this server is on a private name like <span class="mono">.lan</span>, use a public name that points to it and set <span class="mono">CALLBACK_URL</span> to it on the server.</span>`)}
        ${li(`<b>Give the server the key.</b> Copy the <b>Client ID</b> and <b>Client secret</b> into <span class="mono">/etc/overlay-relay.env</span> as <span class="mono">GOOGLE_CLIENT_ID=</span> and <span class="mono">GOOGLE_CLIENT_SECRET=</span>, then run <span class="mono">systemctl restart overlay-relay</span>.`)}
        ${li(`<b>Sign in and connect the channel.</b> Press <b>Sign in with Google</b>, pick the account (or Brand Account) that owns the channel, and leave every permission box ticked. The sign-in page then shows the <b>channel ID</b>: put it in the env file as <span class="mono">ALLOWED_CHANNEL_ID=</span>, restart again, and sign in once more. After that the server keeps the connection by itself.`)}
      </ol>
      <p class="meta" style="margin:0 0 14px">Good to know: Google gives the whole project <b>10,000 quota units a day</b>; the quota line on the Dashboard counts what this browser used. You can open this guide again from the sign-in page or Settings.</p>
      <div class="bar" style="justify-content:flex-end"><button class="btn primary" id="wlOk">Got it</button></div>
    </div>`, null, (m, done) => {
    $('#wlCopy', m).onclick = e => copyText(e.target, cb, 'Copy failed — select the address and copy it by hand.');
    $('#wlOk', m).onclick = () => done(); $('#wlOk', m).focus();
  });
}

// =====================================================================
//  Boot
// =====================================================================
// Buttons say what they do with data-do (and data-id). No code in the HTML, so the browser can be told to refuse any
// (script-src 'self' in nginx), and an id is only ever text.
const CLICKS = { signIn: () => signIn(), reconnect: () => signIn(true), signOut, showWelcome, newLivestream: () => newLivestream(), createStreamKey: () => createStreamKey(),
  startChatFor, endBroadcast, deleteBroadcast, goLive, startPreview, deleteStreamKey, preshow: id => views.preshow(id).catch(showError) };
document.addEventListener('click', e => {
  const b = e.target.closest('[data-do]');
  if (b && Object.hasOwn(CLICKS, b.dataset.do)) CLICKS[b.dataset.do](b.dataset.id);
});
addQuota(0); renderChan();
(async () => {
  await loadMe();
  renderBanner();
  if (S.me) { try { await getChannel(); } catch (e) { showError(e); return; } }
  route();
  if (!store.get('ytx.welcomed')) { store.set('ytx.welcomed', '1'); showWelcome(); }   // first open in this browser only
})();
