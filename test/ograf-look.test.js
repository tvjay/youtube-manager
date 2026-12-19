// Tests for youtube-explorer/overlay/ograf-look.js with a pretend page: frames answer as slowly as a test asks.
// Time runs 100 times faster than real (1 s = 10 ms).
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'youtube-explorer', 'overlay', 'ograf-look.js'), 'utf8');
const SPEED = 100;
// updateMs: how long the graphic takes over an update; ready: whether its frame ever starts; change: update or replay
function page({ updateMs = 0, ready = true, change = 'update' } = {}) {
  const listeners = [], s = { calls: [], frames: 0, removed: 0, timers: 0, shown: null };
  const emit = e => listeners.forEach(f => f(e));
  const ctx = vm.createContext({ URL, console: { error() {} }, innerWidth: 1920, innerHeight: 1080, location: { href: 'http://x/' },
    addEventListener: (name, f) => { if (name === 'message') listeners.push(f); }, removeEventListener() {},
    setTimeout: (f, ms) => { s.timers++; const t = { live: true }; t.id = setTimeout(() => { if (t.live) { t.live = false; s.timers--; } f(); }, ms / SPEED); return t; },
    clearTimeout: t => { if (t?.live) { t.live = false; s.timers--; clearTimeout(t.id); } },
    document: {
      body: { append(frame) { s.frames++; if (ready) setTimeout(() => emit({ source: frame.contentWindow, data: { og: 1, ready: true } }), 1); } },
      createElement() {
        const frame = { style: {}, dataset: {}, setAttribute() {}, remove() { s.removed++; } };
        frame.contentWindow = { postMessage(d) {
          s.calls.push(d.cmd);
          if (d.cmd === 'load') s.shown = d.data.position; else if (d.cmd === 'update') s.shown = d.params.data.position;
          setTimeout(() => emit({ source: frame.contentWindow, data: { og: 1, ref: d.ref } }), d.cmd === 'update' ? updateMs / SPEED : 1);
        } };
        return frame;
      },
    } });
  vm.runInContext(SOURCE + '\nthis.look = makeLook("test");', ctx);
  ctx.look.set({ look: { id: 'g', rev: '1', url: '/g.js', layer: 0, change, fields: { position: { source: 'position' } }, types: { position: 'number' } } });
  return { look: ctx.look, s };
}
const until = async (what, seconds) => { const end = Date.now() + seconds * 1000 / SPEED; while (!what() && Date.now() < end) await new Promise(r => setTimeout(r, 2)); return what(); };

test('a slow graphic skips to the newest value instead of falling behind', async () => {
  const { look, s } = page({ updateMs: 3000 });
  for (let i = 0; i < 50; i++) { look.show({ position: i }, ['position']); await new Promise(r => setTimeout(r, 1000 / SPEED)); }
  assert.ok(await until(() => s.shown === 49, 60), 'the last value is shown');
  assert.ok(s.calls.filter(c => c === 'update').length < 45, 'values in between were skipped');
  look.hide();
  assert.ok(await until(() => s.removed === 1, 60), 'it goes off screen soon after');
});
test('a frame that never starts does not hold up the overlay', async () => {
  const { look, s } = page({ ready: false });
  look.show({ position: 1 });
  look.hide();
  assert.ok(await until(() => s.removed === 1, 200), 'the dead frame is taken away');
  assert.deepStrictEqual(s.calls, []);
});
test('messages replaced while they wait are never played, and every frame but the last goes', async () => {
  const { look, s } = page({ change: 'replay' });
  for (let i = 1; i <= 5; i++) look.show({ position: i });
  assert.ok(await until(() => s.removed === 4 && s.calls.includes('play'), 200));
  assert.strictEqual(s.shown, 5);
  assert.strictEqual(s.calls.filter(c => c === 'play').length, 1);
});
test('a graphic is stopped and cleaned up, and no timers are left running', async () => {
  const { look, s } = page();
  look.show({ position: 1 });
  assert.ok(await until(() => s.calls.includes('play'), 200));
  look.hide();
  assert.ok(await until(() => s.removed === 1, 200));
  assert.deepStrictEqual(s.calls, ['load', 'play', 'stop', 'dispose']);
  assert.strictEqual(s.timers, 0);
});
