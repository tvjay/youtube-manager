// Security tests for the control-room server: node --test test/
// Starts the real server with a temporary state folder; Google is faked, nothing leaves the machine.
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONTROL = 'control-test-key-0000';
const dirs = [], procs = [];
after(() => { procs.forEach(p => p.kill()); dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })); });

// Replaces fetch inside the server: the sign-in "code" is the channel ID that Google reports ("ID~2" is a second code for it)
const FAKE = `
const real = fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url), reply = (s, b) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
  if (u.startsWith('https://oauth2.googleapis.com/token')) {
    const form = new URLSearchParams(String(opts.body)), code = form.get('code');
    if (form.get('grant_type') === 'refresh_token') {
      require('fs').appendFileSync(process.env.STATE_DIRECTORY + '/refreshes', 'x');
      await new Promise(r => setTimeout(r, 150));
    }
    return reply(200, { access_token: code, refresh_token: 'r-' + code, scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
      id_token: 'x.' + Buffer.from(JSON.stringify({ email: code + '@example.test' })).toString('base64url') + '.x' });
  }
  if (u.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
    const id = opts.headers.Authorization.slice(7).split('~')[0]; return reply(200, { items: [{ id, snippet: { title: id } }] });
  }
  if (u.startsWith('https://www.googleapis.com/youtube/v3/liveChat/messages/stream')) {
    const q = new URL(u).searchParams, id = q.get('liveChatId'), page = q.get('pageToken') || '';
    require('fs').appendFileSync(process.env.STATE_DIRECTORY + '/streams', id + ':' + page + '\\n');
    if (id === 'broken') return reply(500, { error: { code: 500, message: 'boom' } });
    if (id === 'spent') return reply(403, [{ error: { code: 403, message: 'no quota', errors: [{ reason: 'quotaExceeded' }] } }]);
    const msg = n => ({ id: 'm' + n, snippet: { type: 'textMessageEvent', displayMessage: 'héllo ' + n }, authorDetails: { channelId: 'c' + n } });
    const n = +page.slice(1) || 0;
    const body = { nextPageToken: 'p' + (n + 1), items: id === 'quiet' ? [] : [msg(n), msg(n + 1)] };   // n repeats the last message
    if (id === 'show' && n >= 2) body.offlineAt = 'now';
    const bytes = Buffer.from('[' + JSON.stringify(body) + ']');
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.subarray(i, i + 7)); c.close(); } }), { status: 200 });
  }
  if (u.startsWith('https://www.googleapis.com/youtube/v3/liveBroadcasts?')) {
    let live = null; try { live = JSON.parse(require('fs').readFileSync(process.env.STATE_DIRECTORY + '/fake-live.json', 'utf8')); } catch {}
    return reply(200, { items: live ? [{ id: live.id, snippet: { title: live.title, actualStartTime: new Date(live.startedAt).toISOString() }, status: { lifeCycleStatus: 'live' } }] : [] });
  }
  if (u.startsWith('https://')) throw new Error('secret-internal-detail');
  return real(url, opts);
};`;

// a port nothing else is using right now (fixed numbers collided with servers from earlier runs)
const freePort = () => new Promise(resolve => { const s = require('net').createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
async function start({ state, env = {}, stdio = 'ignore' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycr-test-')); dirs.push(dir);
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(dir, 'fake.js'), FAKE);
  const p = await freePort(), base = `http://127.0.0.1:${p}`;
  const child = spawn(process.execPath, ['--require', path.join(dir, 'fake.js'), path.join(__dirname, '..', 'overlay-relay', 'server.js')], {
    env: { ...process.env, PORT: p, STATE_DIRECTORY: dir, CONTROL_KEY: CONTROL, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret',
      PUBLIC_URL: base, CALLBACK_URL: base, ALLOWED_CHANNEL_ID: '', MAX_LIBRARY_MB: '', ...env }, stdio });
  procs.push(child);
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/overlay/api/health'); break; } catch { await new Promise(r => setTimeout(r, 50)); } }
  const get = (u, opts = {}) => fetch(base + u, { redirect: 'manual', ...opts });
  const signIn = async channel => {
    const login = await get('/auth/login');
    const st = new URL(login.headers.get('location')).searchParams.get('state');
    const bind = login.headers.getSetCookie()[0].split(';')[0];
    let r = await get(`/auth/callback?state=${st}&code=${channel}`);
    if (r.status === 302) {
      const next = new URL(r.headers.get('location'));
      if (next.pathname === '/auth/finish') r = await get(next.pathname + next.search, { headers: { Cookie: bind } });
    }
    const sid = /sid=([^;]+)/.exec((r.headers.getSetCookie() || []).find(c => c.startsWith('sid=')) || '')?.[1];
    return { status: r.status, body: await r.text(), cookie: sid ? { Cookie: 'sid=' + sid } : null };
  };
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  return { get, signIn, saved, dir, base, child };
}
const connected = (broken = false) => ({ channel: { id: 'UCowner', title: 'Owner', refreshToken: 'r', broken }, sessions: {} });

test('new install refuses every channel until one is approved, and shows its ID', async () => {
  const s = await start();
  const r = await s.signIn('UCstranger');
  assert.strictEqual(r.status, 403); assert.strictEqual(r.cookie, null);
  assert.match(r.body, /ALLOWED_CHANNEL_ID=UCstranger/);
});
test('approved channel connects on a new install; others cannot', async () => {
  const s = await start({ env: { ALLOWED_CHANNEL_ID: 'UCowner' } });
  assert.strictEqual((await s.signIn('UCstranger')).status, 403);
  const ok = await s.signIn('UCowner');
  assert.strictEqual(ok.status, 302); assert.ok(ok.cookie);
  assert.strictEqual(s.saved().channel.id, 'UCowner');
});
test('a broken token cannot be taken over by another channel', async () => {
  const s = await start({ state: connected(true) });
  assert.strictEqual((await s.signIn('UCstranger')).status, 403);
  assert.strictEqual(s.saved().channel.id, 'UCowner');
  assert.strictEqual((await s.signIn('UCowner')).status, 302);
  assert.strictEqual(s.saved().channel.broken, false);
});
test('after Disconnect only the same channel can reconnect', async () => {
  const s = await start({ state: connected() });
  const me = await s.signIn('UCowner');
  assert.strictEqual((await s.get('/auth/disconnect', { method: 'POST', headers: me.cookie })).status, 200);
  assert.strictEqual(s.saved().channel, null);                      // written to disk, not just forgotten in memory
  assert.deepStrictEqual(s.saved().sessions, {});
  assert.strictEqual((await s.signIn('UCstranger')).status, 403);
  assert.strictEqual((await s.signIn('UCowner')).status, 302);
});
test('changing ALLOWED_CHANNEL_ID switches channels', async () => {
  const s = await start({ state: connected(), env: { ALLOWED_CHANNEL_ID: 'UCnew' } });
  assert.strictEqual((await s.signIn('UCowner')).status, 403);
  assert.strictEqual((await s.signIn('UCnew')).status, 302);
  assert.strictEqual(s.saved().channel.id, 'UCnew');
});
test('overlays can be watched without a key, but not changed', async () => {
  const s = await start();
  const watch = await s.get('/overlay/api/events');
  assert.strictEqual(watch.status, 200); await watch.body.cancel();
  assert.strictEqual((await s.get('/overlay/api/music/audio/nosuchsong')).status, 404);
  for (const u of ['/overlay/api/show', '/overlay/api/clear', '/overlay/api/music/control', '/overlay/api/music/upload'])
    assert.strictEqual((await s.get(u, { method: 'POST', body: '{}' })).status, 403, u);
  for (const u of ['/overlay/api/info', '/overlay/api/music/library']) assert.strictEqual((await s.get(u)).status, 403, u);
});
test('control key works only as a header', async () => {
  const s = await start();
  assert.strictEqual((await s.get('/overlay/api/info?key=' + CONTROL)).status, 403);
  assert.strictEqual((await s.get('/overlay/api/info', { headers: { 'X-Control-Key': CONTROL } })).status, 200);
});
test('errors do not leak internal detail', async () => {
  const s = await start({ state: connected() });
  const bad = await s.get('/auth/me', { headers: { Cookie: 'sid=%' } });
  assert.strictEqual(bad.status, 401);
  const crash = await s.get('/overlay/api/show', { method: 'POST', headers: { 'X-Control-Key': CONTROL }, body: '{nope' });
  assert.strictEqual(crash.status, 400); assert.doesNotMatch(await crash.text(), /nope|position|Unexpected/);
  const me = await s.signIn('UCowner');
  const up = await s.get('/api/yt/videos', { headers: me.cookie });
  assert.ok([200, 502].includes(up.status)); assert.doesNotMatch(await up.text(), /secret-internal-detail/);
});
test('uploads are checked by content and library size', async () => {
  const s = await start({ env: { MAX_LIBRARY_MB: '1' } });
  const send = (u, type, body, method = 'POST') => s.get('/overlay/api/music' + u, { method, headers: { 'X-Control-Key': CONTROL, 'Content-Type': type }, body });
  assert.strictEqual((await send('/upload?title=a', 'audio/mpeg', '<script>alert(1)</script>')).status, 415);
  const song = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(1000)]);
  const ok = await send('/upload?title=a', 'audio/mpeg', song);
  assert.strictEqual(ok.status, 200);
  const { id } = (await ok.json()).track;
  assert.strictEqual((await send(`/track/${id}/art`, 'image/png', 'not a picture', 'PUT')).status, 415);
  assert.strictEqual((await send(`/track/${id}/art`, 'image/png', Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG'), Buffer.alloc(20)]), 'PUT')).status, 200);
  assert.strictEqual((await send('/upload?title=big', 'audio/mpeg', Buffer.concat([song, Buffer.alloc(1100000)]))).status, 413);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.dir, 'music')).filter(f => f.endsWith('.tmp')), []);
});
test('anything too large is refused with an answer, not a dropped connection', async () => {
  const s = await start({ state: connected() }), key = { 'X-Control-Key': CONTROL }, me = await s.signIn('UCowner');
  const song = await s.get('/overlay/api/music/upload?title=a', { method: 'POST', headers: { ...key, 'Content-Type': 'audio/mpeg' }, body: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(1000)]) });
  const { id } = (await song.json()).track;
  const art = await s.get(`/overlay/api/music/track/${id}/art`, { method: 'PUT', headers: { ...key, 'Content-Type': 'image/png' }, body: Buffer.alloc(8 * 1048576) });
  assert.strictEqual(art.status, 413); assert.match((await art.json()).error, /5 MB/);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.dir, 'music')).filter(f => f.endsWith('.tmp')), []);
  const show = await s.get('/overlay/api/show', { method: 'POST', headers: key, body: JSON.stringify({ text: 'x'.repeat(5000000) }) });
  assert.strictEqual(show.status, 413); assert.strictEqual(typeof (await show.json()).error, 'string');
  const look = await s.get('/overlay/api/ograf/looks/chat', { method: 'PUT', headers: key, body: 'x'.repeat(200000) });
  assert.strictEqual(look.status, 413);
  const thumb = await s.get('/api/ytu/thumbnails/set', { method: 'POST', headers: { ...me.cookie, 'Content-Type': 'image/png' }, body: Buffer.alloc(3 * 1048576) });
  assert.strictEqual(thumb.status, 413); assert.ok((await thumb.json()).error.message);
  const pack = await s.get('/overlay/api/ograf/upload', { method: 'POST', headers: key, body: Buffer.alloc(51 * 1048576) });
  assert.strictEqual(pack.status, 413); assert.match((await pack.json()).error, /50 MB/);
});
test('waiting sign-ins are capped', async () => {
  const s = await start({ env: { ALLOWED_CHANNEL_ID: 'UCowner' } });
  const first = new URL((await s.get('/auth/login')).headers.get('location')).searchParams.get('state');
  for (let i = 0; i < 500; i++) await s.get('/auth/login');
  assert.strictEqual((await s.get(`/auth/callback?state=${first}&code=UCowner`)).status, 400);
});

test('a callback the browser asks for twice still signs in', async () => {
  const s = await start({ state: connected() });
  const login = await s.get('/auth/login');
  const st = new URL(login.headers.get('location')).searchParams.get('state'), bind = login.headers.getSetCookie()[0].split(';')[0];
  const callback = (code = 'UCowner') => s.get(`/auth/callback?state=${st}&code=${code}`);
  const finish = async (r, cookie = bind) => { const u = new URL(r.headers.get('location')); return s.get(u.pathname + u.search, { headers: cookie ? { Cookie: cookie } : {} }); };
  const [a, b] = await Promise.all([callback(), callback()]);   // at the same moment
  assert.deepStrictEqual([a.status, b.status], [302, 302]);
  const first = await finish(a);
  assert.strictEqual(first.status, 302);
  // the browser keeps its binding cookie, so a repeat that arrives after the first one finished works too
  const kept = first.headers.getSetCookie().find(c => c.startsWith('oauth_'));
  assert.strictEqual(kept.split(';')[0], bind); assert.match(kept, /Max-Age=60/);
  const again = await finish(await callback());
  assert.strictEqual(again.status, 302);
  const sid = again.headers.getSetCookie().find(c => c.startsWith('sid=')).split(';')[0];
  assert.strictEqual((await s.get('/auth/me', { headers: { Cookie: sid } })).status, 200);
  assert.strictEqual((await finish(b, '')).status, 400);         // another browser gets nothing from a repeat
  const second = await finish(await callback('UCowner~2'));      // Google sent a new code for the same sign-in
  assert.strictEqual(second.status, 302); assert.ok(second.headers.getSetCookie().some(c => c.startsWith('sid=')));
  assert.strictEqual((await callback('UCother')).status, 403);   // a code for another channel is still refused
  assert.strictEqual((await callback('UCowner~4')).status, 400); // and only a few codes are tried
});

test('a sign-in can only be finished by the browser that started it, and PKCE is used', async () => {
  const s = await start({ state: connected() });
  const login = await s.get('/auth/login');
  const g = new URL(login.headers.get('location'));
  assert.strictEqual(g.searchParams.get('code_challenge_method'), 'S256');
  const back = await s.get(`/auth/callback?state=${g.searchParams.get('state')}&code=UCowner`);
  assert.strictEqual((back.headers.getSetCookie() || []).some(c => c.startsWith('sid=')), false);
  const next = new URL(back.headers.get('location'));
  const other = await s.get(next.pathname + next.search);
  assert.strictEqual(other.status, 400); assert.strictEqual(other.headers.getSetCookie().length, 0);
});
test('only the owner can delete, disconnect or sign everyone out', async () => {
  const state = connected(); state.channel.connectedBy = 'UCowner@example.test';
  const s = await start({ state, env: { ADMIN_EMAILS: 'boss@example.test' } });
  const me = await s.signIn('UCowner');
  for (const u of ['/auth/disconnect', '/auth/logout-all']) assert.strictEqual((await s.get(u, { method: 'POST', headers: me.cookie })).status, 403);
  assert.strictEqual((await s.get('/api/yt/liveStreams?id=x', { method: 'DELETE', headers: me.cookie })).status, 403);
  assert.strictEqual((await (await s.get('/auth/me', { headers: me.cookie })).json()).admin, false);
});
test('the first connector is the owner and can sign everyone out', async () => {
  const s = await start({ env: { ALLOWED_CHANNEL_ID: 'UCowner' } });
  const a = await s.signIn('UCowner'), b = await s.signIn('UCowner');
  assert.strictEqual((await s.get('/auth/logout-all', { method: 'POST', headers: a.cookie })).status, 200);
  assert.strictEqual((await s.get('/auth/me', { headers: b.cookie })).status, 401);
});
test('YouTube calls the pages do not use are refused', async () => {
  const s = await start({ state: connected() });
  const me = await s.signIn('UCowner');
  for (const [method, u] of [['DELETE', '/api/yt/videos?id=x'], ['PUT', '/api/yt/channels'], ['GET', '/api/yt/captions'], ['GET', '/api/yt/search'], ['GET', '/api/yt/subscriptions']])
    assert.strictEqual((await s.get(u, { method, headers: me.cookie })).status, 403, method + ' ' + u);
});
test('older state is upgraded: sessions hashed and still valid, idle ones end', async () => {
  const state = connected(), later = Date.now() + 20 * 864e5;
  state.sessions = { oldsid: { email: 'a@example.test', channelId: 'UCowner', expires: later } };
  const s = await start({ state });
  assert.strictEqual((await s.get('/auth/me', { headers: { Cookie: 'sid=oldsid' } })).status, 200);
  assert.strictEqual(JSON.stringify(s.saved()).includes('oldsid'), false);
  assert.ok(Object.values(s.saved().sessions)[0].expires <= Date.now() + 7 * 864e5);
  const idle = connected(); idle.v = 2;
  idle.sessions = { [require('crypto').createHash('sha256').update('idlesid').digest('base64url')]:
    { email: 'a@example.test', channelId: 'UCowner', expires: later, seen: Date.now() - 100 * 3600e3 } };
  const t = await start({ state: idle });
  assert.strictEqual((await t.get('/auth/me', { headers: { Cookie: 'sid=idlesid' } })).status, 401);
});
test('the refresh token is encrypted when a key is provided', async () => {
  const cred = fs.mkdtempSync(path.join(os.tmpdir(), 'ycr-cred-')); dirs.push(cred);
  fs.writeFileSync(path.join(cred, 'token-key'), 'k'.repeat(64));
  const state = connected(); state.channel.refreshToken = 'plain-old-token';
  const s = await start({ state, env: { CREDENTIALS_DIRECTORY: cred } });
  assert.strictEqual(JSON.stringify(s.saved()).includes('plain-old-token'), false);
  assert.ok(s.saved().channel.sealed);
  const me = await s.signIn('UCowner');
  assert.ok(me.cookie); assert.strictEqual(JSON.stringify(s.saved()).includes('r-UCowner'), false);
});

test('requests arriving together share one token refresh', async () => {
  const s = await start({ state: connected() });
  const me = await s.signIn('UCowner');
  // a restart empties the cached token, which sign-in filled
  const again = await start({ state: s.saved() });
  await Promise.all([1, 2, 3, 4, 5].map(() => again.get('/api/yt/videos?id=x', { headers: me.cookie })));
  assert.strictEqual(fs.readFileSync(path.join(again.dir, 'refreshes'), 'utf8'), 'x');
});
test('each overlay stream only gets the events it uses', async () => {
  const s = await start();
  const first = async query => {
    const r = await s.get('/overlay/api/events' + query), reader = r.body.getReader();
    let text = '';
    const read = async () => { const { value } = await reader.read(); text += Buffer.from(value || []).toString(); };
    while (!text.includes('data:')) await read();
    return { text: () => text, read, close: () => reader.cancel() };
  };
  const chat = await first(''), music = await first('?role=music&pid=abc');
  assert.match(chat.text(), /event: state/); assert.doesNotMatch(chat.text(), /event: music/);
  assert.match(music.text(), /event: music/); assert.doesNotMatch(music.text(), /event: state/);
  await s.get('/overlay/api/show', { method: 'POST', headers: { 'X-Control-Key': CONTROL }, body: JSON.stringify({ id: '1', text: 'hello' }) });
  while (!chat.text().includes('hello')) await chat.read();
  await chat.close(); await music.close();
});
test('leftover temporary uploads are removed at start', async () => {
  const s = await start();
  fs.writeFileSync(path.join(s.dir, 'music', 'x.audio.abc.tmp'), 'partial');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'overlay-relay', 'server.js')],
    { env: { ...process.env, PORT: await freePort(), STATE_DIRECTORY: s.dir }, stdio: 'ignore' });
  procs.push(child);
  for (let i = 0; i < 100 && fs.existsSync(path.join(s.dir, 'music', 'x.audio.abc.tmp')); i++) await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(fs.existsSync(path.join(s.dir, 'music', 'x.audio.abc.tmp')), false);
});

// ---- live chat streaming
const fast = { CHAT_STREAM_MIN_GAP_MS: '30', CHAT_STREAM_IDLE_MS: '150', CHAT_STREAM_PING_MS: '50' };
const upstream = (s, id) => { try { return fs.readFileSync(path.join(s.dir, 'streams'), 'utf8').split('\n').filter(l => l.startsWith(id + ':')).map(l => l.slice(id.length + 1)); } catch { return []; } };
async function listen(s, cookie, id, extra = {}) {
  const r = await s.get('/api/chat/stream?liveChatId=' + id, { headers: { ...cookie, ...extra } });
  const events = [], reader = r.body?.getReader(), decoder = new TextDecoder();
  let buf = '', closed = false;
  const done = (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true })); if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) {
        const m = /^(?:id: \d+\n)?event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, i)); buf = buf.slice(i + 2);
        if (m) events.push({ name: m[1], data: JSON.parse(m[2]) });
      }
    }
    closed = true;
  })();
  return { status: r.status, events, close: () => reader.cancel(), done, isClosed: () => closed,
    messages: () => events.filter(e => e.name === 'messages').flatMap(e => e.data.items),
    state: () => events.filter(e => e.name === 'status').pop()?.data };
}
const until = async (check, ms = 3000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };
async function signedIn() { const s = await start({ state: connected(), env: fast }); return { s, me: (await s.signIn('UCowner')).cookie }; }

test('chat stream needs a sign-in', async () => {
  const s = await start({ state: connected(), env: fast });
  assert.strictEqual((await s.get('/api/chat/stream?liveChatId=show')).status, 401);
  assert.deepStrictEqual(upstream(s, 'show'), []);
});
test('chat stream resumes by page token, drops repeats, ends with the chat and replays for free', async () => {
  const { s, me } = await signedIn();
  const a = await listen(s, me, 'show');
  await until(() => a.state()?.state === 'ended');
  assert.deepStrictEqual(upstream(s, 'show'), ['', 'p1', 'p2']);
  assert.deepStrictEqual(a.messages().map(m => m.id), ['m0', 'm1', 'm2', 'm3']);
  assert.strictEqual(a.messages()[0].snippet.displayMessage, 'héllo 0');   // characters split across pieces survive
  assert.strictEqual(a.state().units, 15);
  const b = await listen(s, me, 'show');
  await until(() => b.state()?.state === 'ended');
  assert.strictEqual(b.messages().length, 4);
  assert.strictEqual(upstream(s, 'show').length, 3);
  await a.close(); await b.close();
});
test('a reconnecting viewer is sent only the messages it missed', async () => {
  const { s, me } = await signedIn();
  const a = await listen(s, me, 'show');
  await until(() => a.state()?.state === 'ended');
  const b = await listen(s, me, 'show', { 'Last-Event-ID': '3' });
  await until(() => b.state()?.state === 'ended');
  assert.deepStrictEqual(b.messages().map(m => m.id), ['m3']);
  await a.close(); await b.close();
});
test('two viewers share one chat stream, and it stops when they leave', async () => {
  const { s, me } = await signedIn();
  const a = await listen(s, me, 'quiet'), b = await listen(s, me, 'quiet');
  await until(() => upstream(s, 'quiet').length >= 4);
  const tokens = upstream(s, 'quiet');
  assert.strictEqual(new Set(tokens).size, tokens.length);                 // no token requested twice
  await a.close(); await b.close();
  await new Promise(r => setTimeout(r, 400));
  const stopped = upstream(s, 'quiet').length;
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(upstream(s, 'quiet').length, stopped);
});
test('chat stream gives up after repeated failures, and stops at once when quota is used up', async () => {
  const { s, me } = await signedIn();
  const a = await listen(s, me, 'broken');
  await until(() => a.state()?.state === 'failed');
  assert.strictEqual(upstream(s, 'broken').length, 3);
  const b = await listen(s, me, 'spent');
  await until(() => b.state()?.state === 'quota');
  assert.strictEqual(upstream(s, 'spent').length, 1);
  await a.close(); await b.close();
});
test('signing out ends that browser\'s chat stream', async () => {
  const { s, me } = await signedIn();
  const a = await listen(s, me, 'quiet');
  await s.get('/auth/logout', { method: 'POST', headers: me });
  await until(a.isClosed);
});

// ---- Rundown
const rundownApi = s => async (path, method = 'POST', body, headers = { 'X-Control-Key': CONTROL }) => {
  const r = await s.get('/overlay/api/rundown' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const names = v => v.topics.map(t => t.text).join(',');

test('rundown needs the control key or a sign-in', async () => {
  const s = await start(); const api = rundownApi(s);
  assert.strictEqual((await api('', 'GET', undefined, {})).status, 403);
  assert.strictEqual((await api('/next', 'POST', undefined, {})).status, 403);
  assert.strictEqual((await api('', 'GET')).status, 200);
});
test('rundown: write the list, move through it, finish and go back', async () => {
  const s = await start(); const api = rundownApi(s);
  const set = (await api('', 'PUT', { title: 'Tonight', topics: ['Top story', 'Weather', { text: 'Sports' }] })).body;
  assert.deepStrictEqual([set.title, names(set), set.current, set.finished], ['Tonight', 'Top story,Weather,Sports', 0, false]);
  assert.deepStrictEqual(set.topics.map(t => [t.number, t.status]), [[1, 'upcoming'], [2, 'upcoming'], [3, 'upcoming']]);
  assert.strictEqual((await api('/prev')).body.current, 0);               // already at the start
  let v = (await api('/next')).body;
  assert.deepStrictEqual([v.current, v.topics.map(t => t.status).join()], [1, 'current,upcoming,upcoming']);
  await api('/next'); v = (await api('/next')).body;
  assert.deepStrictEqual([v.current, v.finished], [3, false]);
  v = (await api('/next')).body;
  assert.deepStrictEqual([v.current, v.finished, v.topics.map(t => t.status).join()], [0, true, 'done,done,done']);
  assert.strictEqual((await api('/next')).body.finished, true);          // stays finished
  v = (await api('/prev')).body;
  assert.deepStrictEqual([v.current, v.finished], [3, false]);
  assert.strictEqual((await api('/reset')).body.current, 0);
});
test('rundown: go to a topic by number, id or query, and reject unknown ones', async () => {
  const s = await start(); const api = rundownApi(s);
  const v = (await api('', 'PUT', { topics: ['A', 'B', 'C', 'D'] })).body;
  assert.strictEqual((await api('/goto', 'POST', { topic: 3 })).body.current, 3);
  assert.strictEqual((await api('/goto', 'POST', { id: v.topics[1].id })).body.current, 2);
  assert.strictEqual((await api('/goto?topic=4')).body.current, 4);        // no body needed
  assert.strictEqual((await api('/goto', 'POST', { topic: 0 })).body.current, 0);
  for (const bad of [{ topic: 9 }, { topic: 'nope' }, {}]) assert.ok([400, 404].includes((await api('/goto', 'POST', bad)).status));
  assert.strictEqual((await api('/nonsense')).status, 404);
});
test('rundown: the live topic stays live when the order changes', async () => {
  const s = await start(); const api = rundownApi(s);
  await api('', 'PUT', { topics: ['A', 'B', 'C', 'D'], current: 2 });      // B is live
  let v = (await api('/move', 'POST', { topic: 4, to: 1 })).body;          // D first
  assert.deepStrictEqual([names(v), v.current], ['D,A,B,C', 3]);
  v = (await api('/move', 'POST', { topic: 3, to: 4 })).body;              // the live one moves down
  assert.deepStrictEqual([names(v), v.current], ['D,A,C,B', 4]);
  v = (await api('/add', 'POST', { text: 'New', at: 1 })).body;
  assert.deepStrictEqual([names(v), v.current], ['New,D,A,C,B', 5]);
  v = (await api('/remove', 'POST', { topic: 1 })).body;
  assert.deepStrictEqual([names(v), v.current], ['D,A,C,B', 4]);
  v = (await api('/remove', 'POST', { topic: 4 })).body;                   // removing the live topic
  assert.deepStrictEqual([names(v), v.finished], ['D,A,C', true]);
  v = (await api('/add', 'POST', { text: 'Late' })).body;                  // a finished show stays finished
  assert.deepStrictEqual([names(v), v.finished], ['D,A,C,Late', true]);
});
test('rundown: replacing the list keeps the live topic, and show/hide work', async () => {
  const s = await start(); const api = rundownApi(s);
  const v = (await api('', 'PUT', { topics: ['A', 'B', 'C'], current: 2 })).body;
  const again = (await api('', 'PUT', { topics: [v.topics[2], v.topics[1], { text: 'X' }] })).body;   // ids kept for B and C
  assert.deepStrictEqual([names(again), again.current], ['C,B,X', 2]);
  assert.strictEqual((await api('/hide')).body.visible, false);
  assert.strictEqual((await api('/show')).body.visible, true);
  assert.strictEqual((await api('/clear')).body.topics.length, 0);
});
test('sending the same list again keeps ids, the live topic and the times', async () => {
  const s = await start({ state: connected(), env: { CHAPTER_START_CACHE_MS: '0' } }); const api = rundownApi(s), ch = chaptersApi(s);
  const first = (await api('', 'PUT', { topics: ['A', 'B', 'A', 'C'], current: 4 })).body;
  const again = (await api('', 'PUT', { topics: ['A', 'B', 'A', 'C'] })).body;
  assert.deepStrictEqual(again.topics.map(t => t.id), first.topics.map(t => t.id));      // two topics with the same text pair up in order
  assert.strictEqual(again.current, 4);
  const moved = (await api('', 'PUT', { topics: ['C', 'B', 'A', 'A', 'New'] })).body;       // reordered text keeps its ids
  assert.deepStrictEqual(moved.topics.slice(0, 4).map(t => t.id), [first.topics[3].id, first.topics[1].id, first.topics[0].id, first.topics[2].id]);
  assert.strictEqual(moved.current, 1);                                                       // the live topic (C) moved to place 1
  await ch('', 'PUT', { topics: ['One', 'Two'] });
  await s.get('/overlay/api/chapters/times/clock', { method: 'POST', headers: { 'X-Control-Key': CONTROL }, body: '{}' });
  await ch('/show', 'POST', { topic: 2 }); await new Promise(r => setTimeout(r, 200));
  await ch('', 'PUT', { topics: ['One', 'Two', 'Three'] });
  const times = await (await s.get('/overlay/api/chapters/times', { headers: { 'X-Control-Key': CONTROL } })).json();
  assert.deepStrictEqual(times.marks.map(m => m.text), ['Two']);                              // still timed after the list was sent again
});
test('rundown: limits and bad input', async () => {
  const s = await start(); const api = rundownApi(s);
  assert.strictEqual((await api('', 'PUT', { topics: Array.from({ length: 31 }, (_, i) => 'T' + i) })).status, 400);
  assert.strictEqual((await api('', 'PUT', { topics: 'not a list' })).status, 400);
  const v = (await api('', 'PUT', { topics: ['x'.repeat(500), '  ', '', 'spaced   out'] })).body;
  assert.deepStrictEqual([v.topics.length, v.topics[0].text.length, v.topics[1].text], [2, 120, 'spaced out']);
  const raw = await s.get('/overlay/api/rundown/next', { method: 'POST', headers: { 'X-Control-Key': CONTROL }, body: '{broken' });
  assert.strictEqual(raw.status, 400);
});
test('rundown is kept across restarts', async () => {
  const s = await start(); const api = rundownApi(s);
  await api('', 'PUT', { title: 'Kept', topics: ['A', 'B'], current: 2 });
  const p = await freePort();
  procs.push(spawn(process.execPath, [path.join(__dirname, '..', 'overlay-relay', 'server.js')],
    { env: { ...process.env, PORT: p, STATE_DIRECTORY: s.dir, CONTROL_KEY: CONTROL }, stdio: 'ignore' }));
  let v; for (let i = 0; i < 100 && !v; i++) { try { v = await (await fetch(`http://127.0.0.1:${p}/overlay/api/rundown`, { headers: { 'X-Control-Key': CONTROL } })).json(); } catch { await new Promise(r => setTimeout(r, 50)); } }
  assert.deepStrictEqual([v.title, names(v), v.current], ['Kept', 'A,B', 2]);
});
test('rundown overlay pages get the list at once and every change, other pages do not', async () => {
  const s = await start(); const api = rundownApi(s);
  await api('', 'PUT', { topics: ['A', 'B'] });
  const watch = async query => {
    const r = await s.get('/overlay/api/events' + query), reader = r.body.getReader(), dec = new TextDecoder(); let text = '';
    const read = async () => { const { value } = await reader.read(); text += dec.decode(value || new Uint8Array(), { stream: true }); };
    return { text: () => text, read, close: () => reader.cancel() };
  };
  const page = await watch('?role=rundown'), chat = await watch('');
  while (!page.text().includes('event: rundown')) await page.read();
  await api('/next');
  while (!/"current":1/.test(page.text())) await page.read();
  await new Promise(r => setTimeout(r, 100));
  assert.doesNotMatch(chat.text(), /rundown/);
  assert.strictEqual((await (await s.get('/overlay/api/info', { headers: { 'X-Control-Key': CONTROL } })).json()).roles.rundown, 1);
  await page.close(); await chat.close();
});

// ---- Chapters (a lower third with the current chapter's title)
const chaptersApi = s => async (path, method = 'POST', body, headers = { 'X-Control-Key': CONTROL }) => {
  const r = await s.get('/overlay/api/chapters' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('chapters need the control key, start hidden and are separate from the rundown', async () => {
  const s = await start(); const api = chaptersApi(s), rundown = rundownApi(s);
  assert.strictEqual((await api('', 'GET', undefined, {})).status, 403);
  const v = (await api('', 'PUT', { topics: ['Intro', 'Weather', 'Sports'] })).body;
  assert.deepStrictEqual([v.title, v.visible, v.current, v.finished], ['Chapters', false, 0, false]);
  assert.strictEqual((await rundown('', 'GET')).body.topics.length, 0);
});
test('chapters: show brings up a chapter, next and prev stay inside the list', async () => {
  const s = await start(); const api = chaptersApi(s);
  await api('', 'PUT', { topics: ['Intro', 'Weather', 'Sports'] });
  let v = (await api('/show')).body;                                      // nothing chosen: the first one
  assert.deepStrictEqual([v.visible, v.current], [true, 1]);
  v = (await api('/next')).body; assert.deepStrictEqual([v.current, v.visible], [2, true]);   // swaps while it is up
  v = (await api('/hide')).body; assert.deepStrictEqual([v.current, v.visible], [2, false]);
  v = (await api('/next')).body; assert.deepStrictEqual([v.current, v.visible], [3, false]);  // chooses without showing
  v = (await api('/next')).body; assert.deepStrictEqual([v.current, v.finished], [3, false]); // stops at the last one
  v = (await api('/prev?show=true')).body; assert.deepStrictEqual([v.current, v.visible], [2, true]);
  assert.strictEqual((await api('/prev')).body.current, 1);
  assert.strictEqual((await api('/prev')).body.current, 0);              // before the first: nothing chosen
});
test('chapters: choose and show in one call, by number, id or query', async () => {
  const s = await start(); const api = chaptersApi(s);
  const v = (await api('', 'PUT', { topics: ['A', 'B', 'C'] })).body;
  assert.deepStrictEqual(Object.values((({ current, visible }) => ({ current, visible }))((await api('/goto', 'POST', { topic: 2 })).body)), [2, false]);
  let r = (await api('/goto', 'POST', { topic: 3, show: true })).body; assert.deepStrictEqual([r.current, r.visible], [3, true]);
  await api('/hide');
  r = (await api('/show', 'POST', { id: v.topics[0].id })).body; assert.deepStrictEqual([r.current, r.visible], [1, true]);
  await api('/hide');
  r = (await api('/goto?topic=2&show=1')).body; assert.deepStrictEqual([r.current, r.visible], [2, true]);
  assert.strictEqual((await api('/show', 'POST', { topic: 9 })).status, 404);
});
test('chapters: the chosen chapter stays chosen through moves, adds and removes', async () => {
  const s = await start(); const api = chaptersApi(s);
  await api('', 'PUT', { topics: ['A', 'B', 'C', 'D'], current: 2 });
  let v = (await api('/move', 'POST', { topic: 4, to: 1 })).body; assert.deepStrictEqual([names(v), v.current], ['D,A,B,C', 3]);
  v = (await api('/add', 'POST', { text: 'New', at: 1 })).body;   assert.deepStrictEqual([names(v), v.current], ['New,D,A,B,C', 4]);
  v = (await api('/remove', 'POST', { topic: 1 })).body;          assert.deepStrictEqual([names(v), v.current], ['D,A,B,C', 3]);
  v = (await api('/goto', 'POST', { topic: 4 })).body;
  v = (await api('/remove', 'POST', { topic: 4 })).body;          assert.deepStrictEqual([names(v), v.current, v.finished], ['D,A,B', 3, false]);   // the last one removed: the new last
  v = (await api('/clear')).body;                                 assert.deepStrictEqual([v.topics.length, v.current], [0, 0]);
});
test('chapter overlay pages get chapters, and only chapters', async () => {
  const s = await start(); const api = chaptersApi(s);
  await api('', 'PUT', { topics: ['Intro', 'Weather'], current: 1, visible: true });
  const watch = async query => {
    const r = await s.get('/overlay/api/events' + query), reader = r.body.getReader(), dec = new TextDecoder(); let text = '';
    const read = async () => { const { value } = await reader.read(); text += dec.decode(value || new Uint8Array(), { stream: true }); };
    return { text: () => text, read, close: () => reader.cancel() };
  };
  const page = await watch('?role=chapters'), rundownPage = await watch('?role=rundown');
  while (!page.text().includes('event: chapters')) await page.read();
  await api('/next');
  while (!/"current":2/.test(page.text())) await page.read();
  await new Promise(r => setTimeout(r, 100));
  assert.doesNotMatch(page.text(), /event: rundown|event: state/);
  assert.doesNotMatch(rundownPage.text(), /chapters/);
  const roles = (await (await s.get('/overlay/api/info', { headers: { 'X-Control-Key': CONTROL } })).json()).roles;
  assert.deepStrictEqual([roles.chapters, roles.rundown], [1, 1]);
  await page.close(); await rundownPage.close();
});

// ---- Stream times for the chapters
const live = (s, id, secondsAgo, title = 'Show') => fs.writeFileSync(path.join(s.dir, 'fake-live.json'), JSON.stringify({ id, title, startedAt: Date.now() - secondsAgo * 1000 }));
async function timesServer(env = {}) {
  const s = await start({ state: connected(), env: { CHAPTER_START_CACHE_MS: '0', ...env } });
  const chapters = chaptersApi(s);
  const times = async (path = '', method = 'GET', body) => (await (await s.get('/overlay/api/chapters/times' + path, { method, headers: { 'X-Control-Key': CONTROL }, body: body === undefined ? undefined : JSON.stringify(body) })).json());
  await chapters('', 'PUT', { topics: ['Intro', 'Weather', 'Sports', 'Questions'] });
  return { s, chapters, times };
}
const settle = async (times, ok) => { for (let i = 0; i < 100; i++) { const v = await times(); if (ok(v)) return v; await new Promise(r => setTimeout(r, 30)); } throw new Error('timed out'); };

test('stream times: the first time a chapter goes on screen is noted, as time into the stream', async () => {
  const { s, chapters, times } = await timesServer(); live(s, 'b1', 125, 'Tonight');
  assert.strictEqual((await s.get('/overlay/api/chapters/times', { headers: {} })).status, 403);
  await chapters('/goto', 'POST', { topic: 2 });                           // chosen but not on screen: no time yet
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual((await times()).marks.length, 0);
  await chapters('/show');                                                // now it is on screen
  let v = await settle(times, v => v.marks.length === 1);
  assert.ok(Math.abs(v.marks[0].seconds - 125) <= 3, 'about 2:05, got ' + v.marks[0].time);
  assert.deepStrictEqual([v.marks[0].text, v.marks[0].number, v.show.title, v.show.source], ['Weather', 2, 'Tonight', 'youtube']);
  const first = v.marks[0].at;
  live(s, 'b1', 400);                                                     // asking again later changes nothing
  await chapters('/hide'); await chapters('/show');
  await new Promise(r => setTimeout(r, 150));
  v = await times(); assert.deepStrictEqual([v.marks.length, v.marks[0].at], [1, first]);
  assert.deepStrictEqual(v.waiting.map(w => w.text), ['Intro', 'Sports', 'Questions']);
});
test('stream times: the description text starts at 0:00 and warns about what YouTube would reject', async () => {
  const { s, chapters, times } = await timesServer(); live(s, 'b1', 300);
  await chapters('/goto', 'POST', { topic: 1, show: true }); await settle(times, v => v.marks.length === 1);
  live(s, 'b1', 305);
  await chapters('/goto', 'POST', { topic: 2, show: true }); const v = await settle(times, v => v.marks.length === 2);
  const lines = v.text.split('\n');
  assert.strictEqual(lines[0], '0:00 Intro');                              // YouTube needs a first line at 0:00
  assert.match(lines[1], /^5:0\d Intro$/); assert.match(lines[2], /^5:0[5-9] Weather$/);
  assert.strictEqual(v.warnings.length, 1); assert.match(v.warnings[0], /under 10 seconds/);   // 3 lines, but two are 5 seconds apart
  const noIntro = await times('', 'POST', { intro: '' }); assert.ok(noIntro.warnings.some(w => /0:00/.test(w)));
  assert.strictEqual((await times('', 'POST', { intro: 'Welcome', adjust: -5 })).text.split('\n')[0], '0:00 Welcome');
});
test('stream times: no live broadcast means no time, and a note says why', async () => {
  const { s, chapters, times } = await timesServer();
  await chapters('/goto', 'POST', { topic: 1, show: true });
  let v = await settle(times, v => v.note);
  assert.match(v.note, /No live broadcast/); assert.strictEqual(v.marks.length, 0);
  live(s, 'b1', 60);                                                      // the stream starts; the next call-up is timed
  await chapters('/goto', 'POST', { topic: 2, show: true });
  v = await settle(times, v => v.marks.length === 1);
  assert.deepStrictEqual([v.marks[0].text, v.note], ['Weather', '']);
  await chapters('/goto', 'POST', { topic: 1 });                          // chapter 1 is still not timed: it was on screen before the stream began
  v = await settle(times, v => v.marks.length === 2);
  assert.deepStrictEqual(v.marks.map(m => m.text).sort(), ['Intro', 'Weather']);
});
test('stream times: a new broadcast starts a new list of times', async () => {
  const { s, chapters, times } = await timesServer(); live(s, 'b1', 100);
  await chapters('/goto', 'POST', { topic: 1, show: true }); await settle(times, v => v.marks.length === 1);
  live(s, 'b2', 20, 'Next night');
  await chapters('/goto', 'POST', { topic: 3 });
  const v = await settle(times, v => v.show?.broadcastId === 'b2');
  assert.deepStrictEqual([v.marks.map(m => m.text), v.show.title], [['Sports'], 'Next night']);
});
test('stream times: a clock started by hand, and fixing times afterwards', async () => {
  const { s, chapters, times } = await timesServer();
  let v = await times('/clock', 'POST', { now: '10:00' });
  assert.strictEqual(v.show.source, 'manual');
  await chapters('/goto', 'POST', { topic: 1, show: true }); v = await settle(times, v => v.marks.length === 1);
  assert.ok(Math.abs(v.marks[0].seconds - 600) <= 3);
  v = await times('/set', 'POST', { topic: 3, time: '1:02:03' }); assert.strictEqual(v.marks.find(m => m.number === 3).time, '1:02:03');
  v = await times('/set', 'POST', { topic: 4, seconds: 4000 }); assert.strictEqual(v.marks.find(m => m.number === 4).time, '1:06:40');
  v = await times('/shift', 'POST', { seconds: -60 }); assert.strictEqual(v.marks.find(m => m.number === 3).time, '1:01:03');
  v = await times('/forget', 'POST', { topic: 3 }); assert.strictEqual(v.marks.some(m => m.number === 3), false);
  for (const bad of [{ topic: 3, time: 'soon' }, { topic: 9, time: '1:00' }, { time: '1:00' }]) assert.ok([400, 404].includes((await s.get('/overlay/api/chapters/times/set', { method: 'POST', headers: { 'X-Control-Key': CONTROL }, body: JSON.stringify(bad) })).status));
  v = await times('/clear', 'POST'); assert.strictEqual(v.marks.length, 0);
  v = await times('/auto', 'POST'); assert.strictEqual(v.show, null);   // back to reading the start from YouTube
});
test('stream times reach the control room live', async () => {
  const { s, chapters, times } = await timesServer(); live(s, 'b1', 50);
  const r = await s.get('/overlay/api/events?role=control'), reader = r.body.getReader(), dec = new TextDecoder(); let text = '';
  const read = async () => { const { value } = await reader.read(); text += dec.decode(value || new Uint8Array(), { stream: true }); };
  while (!text.includes('event: chapterTimes')) await read();
  await chapters('/goto', 'POST', { topic: 2, show: true });
  while (!/"marks":\[\{/.test(text)) await read();
  await reader.cancel();
});

// ---------------------------------------------------------------- OGraf graphics
// a zip file with the given { name: contents } (deflated), or hand-made odd entries
function makeZip(files, { raw = {} } = {}) {
  const zlib = require('zlib'), parts = [], central = [];
  let offset = 0;
  for (const [name, data0] of Object.entries(files)) {
    const data = Buffer.from(data0), packed = zlib.deflateRawSync(data), nm = Buffer.from(raw[name] ?? name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(packed.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(packed.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(offset, 42);
    parts.push(lh, nm, packed); central.push(ch, nm); offset += 30 + nm.length + packed.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
const MANIFEST = { id: 'lt', name: 'Lower third', main: 'main.js', version: '1.0.0', stepCount: 2, v_layer: 3,
  schema: { type: 'object', properties: { title: { type: 'string', default: 'Name' }, size: { type: 'number', default: 5 } } } };
const pkg = (extra = {}, folder = '') => makeZip({ [folder + 'lt.ograf.json']: JSON.stringify({ ...MANIFEST, ...extra }), [folder + 'main.js']: 'export default class extends HTMLElement {}', [folder + 'img/a.png']: 'png' });
async function og(s, p, method = 'GET', body, headers = { 'X-Control-Key': CONTROL }) {
  const r = await s.get('/overlay/api/ograf' + p, { method, headers, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})), headers: r.headers };
}
test('graphics need the control key, but their files are open to the overlay page', async () => {
  const s = await start();
  assert.strictEqual((await og(s, '/library', 'GET', undefined, {})).status, 403);
  assert.strictEqual((await og(s, '/upload', 'POST', pkg(), {})).status, 403);
  assert.strictEqual((await og(s, '/upload', 'POST', pkg())).status, 200);
  const f = await s.get('/overlay/api/ograf/files/lt/main.js');
  assert.strictEqual(f.status, 200); assert.match(f.headers.get('content-type'), /javascript/);
  assert.strictEqual(f.headers.get('access-control-allow-origin'), '*');
  assert.match(f.headers.get('content-security-policy'), /sandbox/);
  assert.strictEqual((await s.get('/overlay/api/ograf/files/lt/img/a.png')).status, 200);
  assert.strictEqual((await s.get('/overlay/api/ograf/files/lt/..%2F..%2Fstate.json')).status, 404);
  assert.strictEqual((await s.get('/overlay/api/ograf/files/lt/meta.json')).status, 404);   // the bookkeeping file is not part of the package
});
test('graphics: upload, list, replace, delete', async () => {
  const s = await start();
  const up = await og(s, '/upload', 'POST', pkg());
  assert.strictEqual(up.body.graphic.id, 'lt'); assert.strictEqual(up.body.graphic.stepCount, 2);
  assert.strictEqual((await og(s, '/upload', 'POST', pkg({ name: 'Renamed' }, 'folder/'))).status, 200);   // a package inside a folder works too
  const lib = (await og(s, '/library')).body;
  assert.strictEqual(lib.graphics.length, 1); assert.strictEqual(lib.graphics[0].name, 'Renamed');
  assert.strictEqual((await s.get('/overlay/api/ograf/files/lt/main.js')).status, 200);
  assert.strictEqual((await og(s, '/graphic/lt', 'DELETE')).status, 200);
  assert.strictEqual((await og(s, '/graphic/lt', 'DELETE')).status, 404);
  assert.strictEqual((await s.get('/overlay/api/ograf/files/lt/main.js')).status, 404);
});
test('graphics: uploads at the same time take turns, and a bad one does not hold up the rest', async () => {
  const s = await start();
  const rs = await Promise.all([og(s, '/upload', 'POST', pkg({ name: 'A' })), og(s, '/upload', 'POST', pkg({ id: '../evil' })), og(s, '/upload', 'POST', pkg({ name: 'B' })), og(s, '/upload', 'POST', pkg({ id: 'other' }))]);
  assert.deepStrictEqual(rs.map(r => r.status), [200, 415, 200, 200]);
  assert.deepStrictEqual((await og(s, '/library')).body.graphics.map(g => g.id).sort(), ['lt', 'other']);
  for (const id of ['lt', 'other']) assert.strictEqual((await s.get(`/overlay/api/ograf/files/${id}/img/a.png`)).status, 200);
  const left = () => fs.readdirSync(path.join(s.dir, 'ograf')).sort();
  for (let i = 0; i < 100 && left().length > 2; i++) await new Promise(r => setTimeout(r, 20));   // replaced files go in the background
  assert.deepStrictEqual(left(), ['lt', 'other']);
});
test('graphics: the sample package from OGraf Studio loads', async () => {
  const sample = path.join(__dirname, '..', 'ograf', 'now-playing.ograf.zip');
  if (!fs.existsSync(sample)) return;
  const s = await start();
  const r = await og(s, '/upload', 'POST', fs.readFileSync(sample));
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.graphic.id, 'now-playing-rt');
  assert.ok(r.body.graphic.thumbnail); assert.strictEqual((await s.get(r.body.graphic.thumbnail)).status, 200);
});
test('graphics: bad packages are refused', async () => {
  const s = await start();
  const bad = async (buf, status = 415) => assert.strictEqual((await og(s, '/upload', 'POST', buf)).status, status);
  await bad(Buffer.from('not a zip at all, just text'));
  await bad(makeZip({ 'main.js': 'x' }));                                                                   // no manifest
  await bad(pkg({ id: '../evil' }));                                                                          // unsafe id
  await bad(pkg({ main: 'nope.js' }));                                                                        // main file missing
  await bad(pkg({ main: '../main.js' }));
  await bad(makeZip({ 'lt.ograf.json': JSON.stringify(MANIFEST), 'main.js': 'x', 'ok.js': 'x' }, { raw: { 'ok.js': '../../escape.js' } }));   // a way out of the folder
  assert.deepStrictEqual((await og(s, '/library')).body.graphics, []);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.dir, 'ograf')), []);                                      // nothing half-installed is left
});
test('graphics: the library survives a restart', async () => {
  const s = await start();
  await og(s, '/upload', 'POST', pkg());
  s.child.kill();
  const p = await freePort();
  const again = spawn(process.execPath, [path.join(__dirname, '..', 'overlay-relay', 'server.js')], { env: { ...process.env, PORT: p, STATE_DIRECTORY: s.dir, CONTROL_KEY: CONTROL }, stdio: 'ignore' });
  procs.push(again);
  let lib; for (let i = 0; i < 100 && !lib; i++) { try { lib = await (await fetch(`http://127.0.0.1:${p}/overlay/api/ograf/library`, { headers: { 'X-Control-Key': CONTROL } })).json(); } catch { await new Promise(r => setTimeout(r, 100)); } }
  assert.deepStrictEqual(lib.graphics.map(g => g.id), ['lt']);
});

// ---------------------------------------------------------------- overlay looks (an OGraf graphic instead of the classic card)
async function firstEvents(s, query, until) {
  const r = await s.get('/overlay/api/events' + query), reader = r.body.getReader();
  let text = '';
  const read = async () => { text += Buffer.from((await reader.read()).value || []).toString(); };
  const wait = async re => { for (let i = 0; i < 50 && !re.test(text); i++) await read(); return text; };
  await wait(until);
  return { text: () => text, wait, close: () => reader.cancel() };
}
const lookOf = (text, n = -1) => JSON.parse([...text.matchAll(/event: look\ndata: (.*)\n/g)].at(n)[1]);
test('looks: need the control key, list every overlay and what it can give a graphic', async () => {
  const s = await start();
  assert.strictEqual((await og(s, '/looks', 'GET', undefined, {})).status, 403);
  assert.strictEqual((await og(s, '/looks/chat', 'PUT', { graphic: 'lt' }, {})).status, 403);
  const v = (await og(s, '/looks')).body;
  assert.deepStrictEqual(Object.keys(v.overlays), ['chat', 'music', 'rundown', 'chapters']);
  assert.ok(v.overlays.chat.sources.some(x => x.id === 'author'));
  assert.ok(v.overlays.music.sources.some(x => x.id === 'art' && x.type === 'image'));
  assert.strictEqual(v.overlays.chat.look, null);
});
test('looks: link a graphic\'s fields to an overlay, and refuse what does not fit', async () => {
  const s = await start();
  await og(s, '/upload', 'POST', pkg());
  const put = (o, body) => og(s, '/looks/' + o, 'PUT', body);
  assert.strictEqual((await put('nope', { graphic: 'lt' })).status, 404);
  assert.strictEqual((await put('chat', { graphic: 'missing' })).status, 404);
  assert.strictEqual((await put('chat', {})).status, 400);
  assert.strictEqual((await put('chat', { graphic: 'lt', fields: { other: { source: 'author' } } })).status, 400);   // not a field of the graphic
  assert.strictEqual((await put('chat', { graphic: 'lt', fields: { title: { source: 'song' } } })).status, 400);    // not a value of the chat overlay
  assert.strictEqual((await put('chat', { graphic: 'lt', fields: { title: 'author' } })).status, 400);
  assert.strictEqual((await put('chat', { graphic: 'lt', fields: { title: { text: 'x'.repeat(501) } } })).status, 413);
  const r = await put('chat', { graphic: 'lt', fields: { title: { source: 'author' }, size: { text: '7' } }, change: 'replay' });
  assert.strictEqual(r.status, 200);
  const look = r.body.overlay.look;
  assert.deepStrictEqual(look.fields, { title: { source: 'author' }, size: { text: '7' } });
  assert.deepStrictEqual(look.types, { title: 'string', size: 'number' });
  assert.strictEqual(look.change, 'replay'); assert.match(look.url, /^\/overlay\/api\/ograf\/files\/lt\/main\.js\?v=\d+$/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(s.dir, 'looks.json'), 'utf8')).chat.fields.title, { source: 'author' });   // kept on disk
  assert.strictEqual((await og(s, '/looks/chat', 'DELETE')).body.overlay.look, null);
});
test('looks: overlay pages learn their look at once and on every change; other overlays do not', async () => {
  const s = await start();
  await og(s, '/upload', 'POST', pkg());
  const chapters = await firstEvents(s, '?role=chapters', /event: chapters/), rundown = await firstEvents(s, '?role=rundown', /event: rundown/);
  assert.ok(chapters.text().indexOf('event: look') < chapters.text().indexOf('event: chapters'));   // the look comes before the content
  assert.strictEqual(lookOf(chapters.text()).look, null);
  await og(s, '/looks/chapters', 'PUT', { graphic: 'lt', fields: { title: { source: 'title' } } });
  await chapters.wait(/"look":\{/);
  const first = lookOf(chapters.text()).look;
  assert.strictEqual(first.id, 'lt');
  await og(s, '/upload', 'POST', pkg({ name: 'New version' }));                                   // a new version of the package: pages reload it
  await chapters.wait(/New version/);
  assert.notStrictEqual(lookOf(chapters.text()).look.rev, first.rev);
  await og(s, '/graphic/lt', 'DELETE');                                                           // deleted: back to the classic card
  await chapters.wait(/"missing":"lt"/);
  assert.strictEqual(lookOf(chapters.text()).look, null);
  assert.doesNotMatch(rundown.text(), /"look":\{/);
  await chapters.close(); await rundown.close();
});

// ---------------------------------------------------------------- audit fixes, 2026-12-19
test('after signing in, only a page of ours can come next', async () => {
  const s = await start({ state: connected() });
  for (const [ret, want] of [['/#/music', '/#/music'], ['//evil.test/x', '/'], ['/\\evil.test/x', '/'], ['/\t/evil.test/x', '/'], ['/.//evil.test/x', '/'], ['https://evil.test/', '/'], ['javascript:alert(1)', '/']]) {
    const login = await s.get('/auth/login?return=' + encodeURIComponent(ret)), bind = login.headers.getSetCookie()[0].split(';')[0];
    const u = new URL((await s.get('/auth/callback?code=UCowner&state=' + new URL(login.headers.get('location')).searchParams.get('state'))).headers.get('location'));
    assert.strictEqual((await s.get(u.pathname + u.search, { headers: { Cookie: bind } })).headers.get('location'), want, ret);
  }
});

test('the owner sees who is signed in and can end one sign-in; others sign in for a shorter time', async () => {
  const s = await start({ state: connected(), env: { ADMIN_EMAILS: 'ucowner@example.test', SESSION_DAYS: '30' } });
  const owner = await s.signIn('UCowner'), other = await s.signIn('UCowner~2');
  const days = async c => ((await (await s.get('/auth/me', { headers: c })).json()).expires - Date.now()) / 864e5;
  assert.ok(await days(owner.cookie) > 29); assert.ok(await days(other.cookie) < 7.01);
  assert.strictEqual((await s.get('/auth/sessions')).status, 401);
  assert.strictEqual((await s.get('/auth/sessions', { headers: other.cookie })).status, 403);
  const { sessions } = await (await s.get('/auth/sessions', { headers: owner.cookie })).json();
  assert.strictEqual(sessions.length, 2); assert.strictEqual(sessions.filter(x => x.current).length, 1);
  const id = sessions.find(x => !x.current).id;
  const end = (c, body, h = {}) => s.get('/auth/sessions/end', { method: 'POST', headers: { ...c, ...h }, body: JSON.stringify(body) });
  assert.strictEqual((await end(other.cookie, { id })).status, 403);
  assert.strictEqual((await end(owner.cookie, { id }, { Origin: 'https://evil.test' })).status, 401);
  assert.strictEqual((await end(owner.cookie, { id: '' })).status, 404);
  assert.strictEqual((await end(owner.cookie, { id })).status, 200);
  assert.strictEqual((await s.get('/auth/me', { headers: other.cookie })).status, 401);
  assert.strictEqual((await s.get('/auth/me', { headers: owner.cookie })).status, 200);
});

test('only the owner can delete songs and graphics', async () => {
  const s = await start({ state: connected(), env: { ADMIN_EMAILS: 'ucowner@example.test' } });
  const owner = (await s.signIn('UCowner')).cookie, other = (await s.signIn('UCowner~2')).cookie;
  const up = await s.get('/overlay/api/music/upload?title=x', { method: 'POST', headers: { ...other, 'Content-Type': 'audio/mpeg' }, body: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]) });
  const { track } = await up.json(), del = c => s.get('/overlay/api/music/track/' + track.id, { method: 'DELETE', headers: c });
  const no = await del(other); assert.strictEqual(no.status, 403); assert.strictEqual((await no.json()).reason, 'ownerOnly');
  assert.strictEqual((await del(owner)).status, 200);
  assert.strictEqual((await s.get('/overlay/api/ograf/graphic/none', { method: 'DELETE', headers: other })).status, 403);
  assert.strictEqual((await s.get('/overlay/api/ograf/graphic/none', { method: 'DELETE', headers: owner })).status, 404);
});

test('malformed JSON is answered with 400', async () => {
  const s = await start({ state: connected() }), H = { 'X-Control-Key': CONTROL };
  for (const [op, method] of [['/show', 'POST'], ['/music/control', 'POST'], ['/music/order', 'POST'], ['/ograf/looks/chat', 'PUT']])
    for (const body of ['{', 'null', '5']) assert.strictEqual((await s.get('/overlay/api' + op, { method, headers: H, body })).status, 400, op + ' ' + body);
});

test('names from people stay on one line of the log, and a wrong control key is logged', async () => {
  const s = await start({ state: connected(), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; for (const o of [s.child.stdout, s.child.stderr]) o.on('data', d => { log += d; });
  await s.get('/overlay/api/music/upload?title=' + encodeURIComponent('x\naudit: forged\r\u2028y'), { method: 'POST', headers: { 'X-Control-Key': CONTROL, 'Content-Type': 'audio/mpeg' }, body: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]) });
  for (let i = 0; i < 3; i++) await s.get('/overlay/api/clear', { method: 'POST', headers: { 'X-Control-Key': 'nope', 'X-Real-IP': '10.0.0.9' } });
  for (let i = 0; i < 100 && !/wrong control key/.test(log); i++) await new Promise(r => setTimeout(r, 20));
  assert.match(log, /music: added "x audit: forged y"/); assert.doesNotMatch(log, /^audit: forged/m);
  assert.strictEqual(log.match(/wrong control key from 10\.0\.0\.9/g).length, 1); assert.doesNotMatch(log, /nope/);
});

// an event stream that stays open; wait(test) gives the first music event that passes
async function musicPage(s, query, headers = {}) {
  const ac = new AbortController(), r = await fetch(s.base + '/overlay/api/events?' + query, { signal: ac.signal, headers });
  const p = { status: r.status, last: null, closed: false, close: () => ac.abort(), reader: r.body.getReader() }; let buf = '';
  (async () => { try { for (;;) { const { done, value } = await p.reader.read(); if (done) break; buf += Buffer.from(value).toString(); let i;
    while ((i = buf.indexOf('\n\n')) >= 0) { const m = /event: music\ndata: (.*)/.exec(buf.slice(0, i)); buf = buf.slice(i + 2); if (m) p.last = JSON.parse(m[1]); } } } catch {} p.closed = true; })();
  p.wait = async test => { for (let i = 0; i < 150; i++) { if (p.last && test(p.last)) return p.last; await new Promise(r => setTimeout(r, 20)); } throw new Error('never came: ' + JSON.stringify(p.last)); };
  return p;
}
test('a page\'s sound id is told to nobody else, and the sound can be tied to the keyer', async () => {
  const s = await start({ state: connected() }), from = ip => ({ 'X-Real-IP': ip });
  const visitor = await musicPage(s, 'role=music&audio=1&pid=visitor', from('10.0.0.66'));   // opened first, so it has the sound
  await visitor.wait(d => d.audioPage === 'visitor');
  const keyer = await musicPage(s, 'role=music&audio=1&pid=keyer', from('10.0.0.5'));
  const d = await keyer.wait(d => d.pages.sound === 2);
  assert.strictEqual(d.audioPage, null); assert.strictEqual(d.pages.addresses, undefined); assert.strictEqual('soundFrom' in d.player, false);
  const control = body => s.get('/overlay/api/music/control', { method: 'POST', headers: { 'X-Control-Key': CONTROL }, body: JSON.stringify({ action: 'sound', ...body }) });
  assert.strictEqual((await control({ address: 'not an address' })).status, 400); assert.strictEqual((await control({})).status, 400);
  const { pages } = await (await control({ address: '10.0.0.5' })).json();
  assert.deepStrictEqual([pages.from, pages.playing, pages.addresses.sort()], ['10.0.0.5', '10.0.0.5', ['10.0.0.5', '10.0.0.66']]);
  await keyer.wait(d => d.audioPage === 'keyer'); await visitor.wait(d => d.audioPage === null);
  const room = await musicPage(s, 'role=control', { 'X-Control-Key': CONTROL }), outsider = await musicPage(s, 'role=control');
  assert.strictEqual((await room.wait(() => true)).pages.playing, '10.0.0.5');
  assert.strictEqual((await outsider.wait(() => true)).pages.addresses, undefined);
  keyer.close(); await visitor.wait(d => d.audioPage === 'visitor');                       // the keyer is gone: better some sound than none
  const back = await musicPage(s, 'role=music&audio=1&pid=keyer2', from('10.0.0.5')); await back.wait(d => d.audioPage === 'keyer2');
  [visitor, back, room, outsider].forEach(p => p.close());
});

test('many open pages from one address cannot lock the others out', async () => {
  const s = await start({ state: connected() }), many = [];
  for (let i = 0; i < 100; i++) many.push(await musicPage(s, 'role=chat', { 'X-Real-IP': '10.0.0.66' }));
  assert.strictEqual((await s.get('/overlay/api/events', { headers: { 'X-Real-IP': '10.0.0.66' } })).status, 503);
  const keyer = await musicPage(s, 'role=music&pid=k', { 'X-Real-IP': '10.0.0.5' });
  assert.strictEqual(keyer.status, 200); await keyer.wait(d => d.audioPage === 'k');
  for (let i = 0; i < 100 && !many[99].closed; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual([many[99].closed, many[0].closed, keyer.closed], [true, false, false]);
  [...many, keyer].forEach(p => p.close());
});

test('the control room has no code in its HTML, so the content policy can refuse any', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const html = read('youtube-explorer/index.html'), app = read('youtube-explorer/app.js');
  assert.deepStrictEqual(html.match(/<script[^>]*>/g), ['<script src="/app.js">']);
  assert.doesNotMatch(html + app, /\son[a-z]+="/);
  assert.match(read('nginx/youtube.lan'), /script-src 'self';/);
  const known = /const CLICKS = \{([\s\S]*?)\};/.exec(app)[1];
  for (const [, name] of app.matchAll(/data-do="(\w+)"/g)) assert.match(known, new RegExp('\\b' + name + '\\b'));
});
