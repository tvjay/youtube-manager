// The streamList test tool against a fake YouTube: node --test test/
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const message = (id, text) => ({ id, snippet: { type: 'textMessageEvent', publishedAt: new Date().toISOString(), displayMessage: text } });

async function run(handler, args = []) {
  const server = http.createServer(handler); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')), log = path.join(dir, 'p.log');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'tools', 'stream-probe.js'), '--chat', 'abc', '--minutes', '0.2', ...args],
    { env: { ...process.env, PROBE_API: `http://127.0.0.1:${server.address().port}`, PROBE_TOKEN: 'secret-token', PROBE_LOG: log, PROBE_MIN_GAP_MS: '20' } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  await new Promise(r => child.on('close', r));
  server.closeAllConnections(); server.close();
  const file = fs.readFileSync(log, 'utf8'); fs.rmSync(dir, { recursive: true, force: true });
  return { out, file };
}

test('reads a stream split into pieces, resumes with the page token and stops when the chat ends', async () => {
  const requests = [];
  const { out, file } = await run((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams; requests.push({ token: q.get('pageToken'), auth: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (requests.length === 1) {
      const text = '[' + JSON.stringify({ nextPageToken: 't1', items: [message('a', 'braces } in { "text"')] }) + ',\n'
        + JSON.stringify({ nextPageToken: 't2', items: [message('b', 'two')] }) + ']';
      res.write(text.slice(0, 40)); setTimeout(() => { res.write(text.slice(40, 130)); setTimeout(() => res.end(text.slice(130)), 20); }, 20);
    } else res.end(JSON.stringify({ nextPageToken: 't3', offlineAt: new Date().toISOString(), items: [message('b', 'two'), message('c', 'three')] }));
  });
  assert.deepStrictEqual(requests.map(r => r.token), [null, 't2']);
  assert.strictEqual(requests[0].auth, 'Bearer secret-token');
  assert.match(out, /connections opened: +2 +\(about 10 units/);
  assert.match(out, /new messages: +3 +\(repeated after resuming: 1\)/);
  assert.match(out, /the chat ended/);
  assert.match(out, /(2 live messages)/);   // history excluded; the first response after a resume counts
  assert.doesNotMatch(out + file, /secret-token/);
});
test('reads "data:" lines too', async () => {
  const { out } = await run((req, res) => res.end(`data: ${JSON.stringify({ offlineAt: 'now', items: [message('a', 'x')] })}\n\n`), ['--sse']);
  assert.match(out, /new messages: +1 /);
});
test('stops at once when YouTube refuses, and shows why', async () => {
  let calls = 0;
  const { out } = await run((req, res) => { calls++; res.writeHead(403); res.end(JSON.stringify({ error: { code: 403, errors: [{ reason: 'quotaExceeded' }], message: 'no quota' } })); });
  assert.strictEqual(calls, 1);
  assert.match(out, /quotaExceeded/);
});
test('never opens more connections than the limit', async () => {
  let calls = 0;
  const { out } = await run((req, res) => { calls++; res.end(JSON.stringify({ nextPageToken: 'n', items: [] })); }, ['--max-connections', '3']);
  assert.strictEqual(calls, 3);
  assert.match(out, /connections opened: +3 /);
});
