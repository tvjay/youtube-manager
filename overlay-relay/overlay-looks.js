// Which look each built-in overlay uses: its classic card, or an OGraf graphic from the library with the overlay's
// own data linked to the graphic's fields. The overlay page (same address as before) then runs the graphic instead
// of the card, so nothing changes in the keyer.
//
// A link for one field is { source: '<name of a value the overlay has>' } or { text: 'fixed text, {name} puts a value in' }.
// Fields with no link keep the graphic's own default.
//
//   makeLooks({ file, write, graphic: id => meta|null, onChange: overlay => … })
//     -> { view(overlay), all(), set(overlay, input), clear(overlay), libraryChanged(id) }
'use strict';
const fs = require('fs');

const fail = (status, message) => Object.assign(new Error(message), { status });

// The values each overlay can give a graphic. type is what the value is; the page turns it into what the field wants.
const OVERLAYS = {
  chat: { name: 'Chat', sources: {
    author: ['Name', 'string', 'Who wrote the message'],
    text: ['Message', 'string', 'What they wrote'],
    avatar: ['Picture', 'image', 'Address of their profile picture'],
    amount: ['Super Chat amount', 'string', 'e.g. “$5.00”; empty for normal messages'],
    tag: ['Event', 'string', 'e.g. “New member”; empty for normal messages'],
    kind: ['Kind', 'string', '“chat”, “superchat” or “member”'],
    member: ['Is a member', 'boolean', ''],
    moderator: ['Is a moderator', 'boolean', ''],
  } },
  music: { name: 'Now Playing', sources: {
    title: ['Song', 'string', ''],
    artist: ['Artist', 'string', ''],
    album: ['Album', 'string', ''],
    art: ['Artwork', 'image', 'Address of the song\'s picture; empty if it has none'],
    duration: ['Length (seconds)', 'number', ''],
    position: ['Time played (seconds)', 'number', 'Changes every second'],
    percent: ['Time played (0–100)', 'number', 'Changes every second'],
  } },
  rundown: { name: 'Rundown', sources: {
    title: ['Heading', 'string', 'The rundown\'s title'],
    currentText: ['Live topic', 'string', 'Empty before the show starts'],
    nextText: ['Next topic', 'string', ''],
    current: ['Live topic number', 'number', '0 before the show starts'],
    count: ['Number of topics', 'number', ''],
    finished: ['Finished', 'boolean', 'True after the last topic'],
    topics: ['Topics (list of text)', 'list', 'Every topic, in order'],
    items: ['Topics (list with status)', 'list', 'Every topic as { number, text, status: done | current | upcoming }'],
  } },
  chapters: { name: 'Chapters', sources: {
    title: ['Chapter title', 'string', ''],
    number: ['Chapter number', 'number', ''],
    count: ['Number of chapters', 'number', ''],
    nextText: ['Next chapter', 'string', ''],
    label: ['Label', 'string', 'The overlay\'s ?label= option'],
  } },
};
const MAX_FIELDS = 60, MAX_TEXT = 500;

module.exports = function makeLooks({ file, write, graphic, onChange }) {
  let looks = {};
  try { looks = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none yet */ }
  for (const k of Object.keys(looks)) if (!OVERLAYS[k]) delete looks[k];
  const save = () => write(file, JSON.stringify(looks));

  const props = m => Object.entries(m?.schema?.properties || {}).filter(([, p]) => p && typeof p === 'object');
  const typeOf = p => Array.isArray(p.enum) ? 'string' : ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(p.type) ? p.type : 'string';

  // what an overlay page needs to run its look; look: null means the classic card
  function view(overlay) {
    const l = looks[overlay], m = l && graphic(l.graphic);
    if (!m) return { overlay, look: null, missing: l ? l.graphic : '' };
    const fields = {}, types = {};
    for (const [k, p] of props(m)) { if (l.fields[k]) fields[k] = l.fields[k]; types[k] = typeOf(p); }
    return { overlay, look: { id: m.id, name: m.name, url: `/overlay/api/ograf/files/${encodeURIComponent(m.id)}/${m.main.split('/').map(encodeURIComponent).join('/')}?v=${m.addedAt}`,
      layer: m.layer, rev: `${m.id}:${m.addedAt}:${l.saved}`, fields, types, change: l.change } };
  }
  // for the control room: every overlay with its values and its look
  const all = () => Object.fromEntries(Object.entries(OVERLAYS).map(([k, o]) => [k, {
    name: o.name, sources: Object.entries(o.sources).map(([id, [label, type, hint]]) => ({ id, label, type, hint })),
    graphic: looks[k]?.graphic || '', fields: looks[k]?.fields || {}, change: looks[k]?.change || 'update', ...view(k) }]));

  function known(overlay) { if (!OVERLAYS[overlay]) throw fail(404, 'There is no such overlay.'); return OVERLAYS[overlay]; }

  function set(overlay, input = {}) {
    const o = known(overlay);
    const m = typeof input.graphic === 'string' && graphic(input.graphic);
    if (!m) throw fail(input.graphic ? 404 : 400, input.graphic ? 'That graphic isn\'t in the library.' : 'Say which graphic (graphic).');
    const fields = input.fields == null ? {} : input.fields;
    if (typeof fields !== 'object' || Array.isArray(fields)) throw fail(400, 'fields must be an object.');
    if (Object.keys(fields).length > MAX_FIELDS) throw fail(413, 'Too many fields.');
    const names = new Set(props(m).map(([k]) => k)), clean = {};
    for (const [k, v] of Object.entries(fields)) {
      if (!names.has(k)) throw fail(400, `The graphic has no field called “${k}”.`);
      if (v == null || v === '') continue;   // not linked: the graphic's default
      if (typeof v !== 'object' || Array.isArray(v)) throw fail(400, `The link for “${k}” must be { source } or { text }.`);
      if (typeof v.source === 'string' && v.source) {
        if (!o.sources[v.source]) throw fail(400, `The ${o.name} overlay has no value called “${v.source}”.`);
        clean[k] = { source: v.source };
      } else if (typeof v.text === 'string') {
        if (v.text.length > MAX_TEXT) throw fail(413, `The text for “${k}” is too long.`);
        clean[k] = { text: v.text };
      } else throw fail(400, `The link for “${k}” must be { source } or { text }.`);
    }
    const change = input.change === 'replay' ? 'replay' : 'update';
    looks[overlay] = { graphic: m.id, fields: clean, change, saved: Date.now() };
    save(); onChange?.(overlay);
    return all()[overlay];
  }

  function clear(overlay) {
    known(overlay);
    if (looks[overlay]) { delete looks[overlay]; save(); onChange?.(overlay); }
    return all()[overlay];
  }

  // a package was added, replaced or deleted: the overlays using it load the new version (or go back to the classic card)
  function libraryChanged(id) { for (const [k, l] of Object.entries(looks)) if (l.graphic === id) onChange?.(k); }

  return { view, all, set, clear, libraryChanged };
};
module.exports.OVERLAYS = OVERLAYS;
