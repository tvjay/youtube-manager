#!/usr/bin/env node
// Measures YouTube's liveChatMessages.streamList on your own channel: how long a connection stays open,
// how fast messages arrive, what the data looks like and how many calls it takes.
//
// Run on the control-room server as root, while a broadcast with chat is live or scheduled:
//   node stream-probe.js [--minutes 30] [--chat LIVE_CHAT_ID] [--max-connections 60] [--sse] [--check]
//   --check   only test the stored sign-in and look for a chat; doesn't open a stream
//
// It uses the control room's stored sign-in (it never prints tokens) and only reads. Each connection is
// assumed to cost 5 quota units; it stops after --max-connections so a fast reconnect loop can't use up the day.
'use strict';
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const flag = name => process.argv.includes('--' + name);
const API = process.env.PROBE_API || 'https://www.googleapis.com/youtube/v3';   // changed only by the tests
const MINUTES = +arg('minutes', 30), MAX_CONNECTIONS = +arg('max-connections', 60);
const MIN_GAP = +(process.env.PROBE_MIN_GAP_MS || 5000);                        // never reconnect faster than polling would
const LOG = process.env.PROBE_LOG || `stream-probe-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;

const log = (text, quiet) => {
  const line = `${new Date().toISOString()} ${text}`;
  fs.appendFileSync(LOG, line + '\n', { mode: 0o600 });
  if (!quiet) console.log(line);
};

// ---------------------------------------------------------------- the control room's sign-in
function settings() {
  const env = {};
  for (const line of fs.readFileSync(process.env.PROBE_ENV || '/etc/overlay-relay.env', 'utf8').split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim()); if (m) env[m[1]] = m[2];
  }
  return env;
}
function storedToken() {
  const state = JSON.parse(fs.readFileSync(process.env.PROBE_STATE || '/var/lib/overlay-relay/state.json', 'utf8'));
  const c = state.channel;
  if (!c) throw new Error('No YouTube channel is connected. Sign in to the control room first.');
  if (!c.sealed) return c.refreshToken;
  const key = crypto.createHash('sha256').update(fs.readFileSync(process.env.PROBE_KEY || '/etc/overlay-relay.key')).digest();
  const [iv, tag, data] = c.sealed.split('.').map(x => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }); d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}
let access = { token: process.env.PROBE_TOKEN || null, exp: process.env.PROBE_TOKEN ? Infinity : 0 };
async function accessToken() {
  if (access.exp > Date.now() + 60e3) return access.token;
  const env = settings();
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      grant_type: 'refresh_token', refresh_token: storedToken() }) });
  const b = await r.json();
  if (!r.ok) throw new Error('Google refused to refresh the sign-in: ' + (b.error_description || b.error || r.status));
  access = { token: b.access_token, exp: Date.now() + (b.expires_in || 3600) * 1000 };
  return access.token;
}

async function findChat() {
  for (const broadcastStatus of ['active', 'upcoming']) {
    const q = new URLSearchParams({ part: 'snippet,status', broadcastStatus, broadcastType: 'all', maxResults: 25 });
    const r = await fetch(`${API}/liveBroadcasts?${q}`, { headers: { Authorization: 'Bearer ' + await accessToken() }, signal: AbortSignal.timeout(20000) });
    const b = await r.json();
    if (!r.ok) throw new Error('Could not list broadcasts: ' + (b.error?.message || r.status));
    const hit = (b.items || []).find(x => x.snippet?.liveChatId);
    if (hit) { log(`using ${broadcastStatus} broadcast "${hit.snippet.title}" (${hit.status?.lifeCycleStatus})`); return hit.snippet.liveChatId; }
  }
  return null;
}

// ---------------------------------------------------------------- reading the stream
// Pulls complete JSON objects out of text arriving in pieces, whether it is a JSON array, one object after
// another, or "data:" lines.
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
        try { onObject(JSON.parse(piece)); } catch (e) { log('could not read an object: ' + e.message); }
        buf = buf.slice(i + 1); i = -1; start = -1;
      }
    }
    if (!depth) { buf = ''; i = 0; }
  };
}

const stats = { connections: [], messages: 0, repeats: 0, delays: [], fields: new Set(), types: {}, longestQuiet: 0 };
const seen = new Set();
let pageToken = null, current = null, stopping = false, offline = false;

function connect(chatId, token) {
  return new Promise(resolve => {
    const q = new URLSearchParams({ liveChatId: chatId, part: 'snippet,authorDetails' });
    if (pageToken) q.set('pageToken', pageToken);
    if (flag('sse')) q.set('alt', 'sse');
    const url = new URL(`${API}/liveChat/messages/stream?${q}`);
    const n = stats.connections.length + 1, started = Date.now();
    const c = { n, status: 0, seconds: 0, responses: 0, messages: 0, bytes: 0, ended: '', error: '', resumed: !!pageToken };
    stats.connections.push(c);
    let last = started, done = false, errorText = '';
    const finish = how => {
      if (done) return; done = true; current = null;
      c.seconds = (Date.now() - started) / 1000; c.ended = how;
      log(`connection ${n} closed after ${c.seconds.toFixed(1)} s: ${how}; ${c.responses} responses, ${c.messages} new messages, ${c.bytes} bytes${c.error ? '; ' + c.error : ''}`);
      resolve(c);
    };
    log(`connection ${n} opening${pageToken ? ' (resuming)' : ''}`);
    // the http modules, not fetch: they put no time limit on a quiet stream, which is part of what we measure
    const req = (url.protocol === 'https:' ? https : http).get(url, { headers: { Authorization: 'Bearer ' + token } }, res => {
      c.status = res.statusCode;
      log(`connection ${n} HTTP ${res.statusCode} ${res.headers['content-type'] || ''} ${res.headers['transfer-encoding'] || ''}`);
      res.setEncoding('utf8');
      const read = objectReader(o => {
        if (o.error) { c.error = `${o.error.code} ${o.error.errors?.[0]?.reason || o.error.status || ''} ${o.error.message || ''}`.trim(); return; }
        c.responses++;
        Object.keys(o).forEach(k => stats.fields.add(k));
        if (o.nextPageToken) pageToken = o.nextPageToken;
        if (o.offlineAt) offline = true;
        let fresh = 0;
        for (const m of o.items || []) {
          if (seen.has(m.id)) { stats.repeats++; continue; }
          seen.add(m.id); fresh++; stats.messages++; c.messages++;
          const type = m.snippet?.type || '?'; stats.types[type] = (stats.types[type] || 0) + 1;
          if (type === 'chatEndedEvent') offline = true;
          // the very first response is chat history, so its age says nothing about delay; after a resume it is
          // whatever arrived since the last connection, which counts
          const at = Date.parse(m.snippet?.publishedAt);
          if ((n > 1 || c.responses > 1) && at) stats.delays.push((Date.now() - at) / 1000);
        }
        log(`  response ${c.responses}: ${o.items?.length || 0} items (${fresh} new)${o.pollingIntervalMillis ? `, pollingIntervalMillis ${o.pollingIntervalMillis}` : ''}${o.offlineAt ? ', offlineAt ' + o.offlineAt : ''}`);
      });
      res.on('data', text => {
        const quiet = (Date.now() - last) / 1000; last = Date.now();
        if (c.bytes) stats.longestQuiet = Math.max(stats.longestQuiet, quiet);
        if (!c.bytes && n === 1) log('start of the raw data: ' + JSON.stringify(text.slice(0, 700)), true);
        c.bytes += Buffer.byteLength(text);
        if (res.statusCode >= 400) errorText += text;
        read(text);
      });
      res.on('end', () => { if (res.statusCode >= 400 && !c.error) c.error = errorText.replace(/\s+/g, ' ').slice(0, 300); finish('closed by YouTube'); });
      res.on('error', e => { c.error = e.message; finish('connection error'); });
      res.on('aborted', () => finish('connection cut'));
    });
    req.on('error', e => { c.error = c.error || e.message; finish(stopping ? 'stopped by the test' : 'connection error'); });
    current = () => { finish('stopped by the test'); req.destroy(); };
  });
}

function summary() {
  const conns = stats.connections, d = [...stats.delays].sort((a, b) => a - b), at = p => d.length ? d[Math.min(d.length - 1, Math.floor(p * d.length))].toFixed(1) + ' s' : 'n/a';
  const closed = conns.filter(c => c.ended === 'closed by YouTube').map(c => c.seconds);
  return ['', '================ summary ================',
    `connections opened:       ${conns.length}  (about ${conns.length * 5} units if each costs 5)`,
    `connection length:        ${conns.map(c => c.seconds.toFixed(0) + 's').join(' ') || 'none'}`,
    `closed by YouTube after:  ${closed.length ? `${Math.min(...closed).toFixed(0)}-${Math.max(...closed).toFixed(0)} s` : 'never during this test'}`,
    `new messages:             ${stats.messages}  (repeated after resuming: ${stats.repeats})`,
    `message types:            ${Object.entries(stats.types).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`,
    `delay after publishing:   median ${at(0.5)}, 95% under ${at(0.95)}  (${d.length} live messages)`,
    `longest quiet gap:        ${stats.longestQuiet.toFixed(0)} s`,
    `fields in responses:      ${[...stats.fields].join(', ') || 'none'}`,
    `errors:                   ${conns.filter(c => c.error).map(c => `#${c.n} ${c.error}`).join(' | ') || 'none'}`,
    `full log:                 ${LOG}`, ''].join('\n');
}

async function main() {
  const given = arg('chat');
  if (flag('check')) {
    await accessToken(); console.log('Stored sign-in works.');
    const id = given || await findChat();
    console.log(id ? 'A live chat is available.' : 'No live or upcoming broadcast with chat right now.');
    return;
  }
  const chatId = given || await findChat();
  if (!chatId) throw new Error('No live or upcoming broadcast with chat. Create one, then run this again.');
  const until = Date.now() + MINUTES * 60e3;
  log(`testing for up to ${MINUTES} min, at most ${MAX_CONNECTIONS} connections. Ctrl+C stops and shows the summary.`);
  const stop = () => { stopping = true; current?.(); };
  const timer = setTimeout(stop, MINUTES * 60e3);
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  let failures = 0;
  while (!stopping && !offline && Date.now() < until && stats.connections.length < MAX_CONNECTIONS) {
    const opened = Date.now();
    const c = await connect(chatId, await accessToken());
    if ([400, 401, 403, 404].includes(c.status) || /quota|liveChatEnded|liveChatDisabled/i.test(c.error)) { log('stopping: YouTube refused the request'); break; }
    failures = c.responses ? 0 : failures + 1;
    if (failures >= 5) { log('stopping: five connections in a row returned nothing'); break; }
    if (stopping || offline) break;
    const wait = Math.max(MIN_GAP - (Date.now() - opened), failures * MIN_GAP, 0);
    if (wait) await new Promise(r => setTimeout(r, wait));
  }
  clearTimeout(timer);
  if (offline) log('the chat ended');
  log(summary());
}

main().catch(e => { console.error('Test failed: ' + e.message); process.exitCode = 1; });
