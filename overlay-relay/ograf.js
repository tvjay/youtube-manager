// OGraf graphics (https://ograf.ebu.io): a library of uploaded graphic packages and the list of those on air.
//
// A package is a .zip holding a manifest (<name>.ograf.json) and the files it names (main.js, images, fonts…).
// Packages are unpacked into <dir>/<id>/files with their details in <dir>/<id>/meta.json. The overlay page
// (/overlay/ograf/) runs each graphic in a sandboxed frame; this module only stores them and tracks what is on air.
//
//   makeOgraf({ dir, write, onChange }) -> { list, add, remove, file, view, apply }
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAX_FILES = 2000, MAX_UNPACKED = 200 * 1048576, MAX_ON_AIR = 20, MAX_DATA = 60000;
const ID_RE = /^[A-Za-z0-9][\w.-]{0,63}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', txt: 'text/plain',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  wasm: 'application/wasm', map: 'application/json' };
const typeOf = f => TYPES[path.extname(f).slice(1).toLowerCase()] || 'application/octet-stream';

// A file name inside a package: no way out of the folder, nothing odd
const safeName = n => typeof n === 'string' && n.length > 0 && n.length < 300 && !/[\\\0:]/.test(n) && !n.startsWith('/')
  && n.split('/').every(s => s !== '..' && s !== '.' && s !== '');

// ---- a small zip reader (stored and deflated entries; no encryption, no zip64)
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw fail(415, 'That isn\'t a zip file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw fail(413, 'The package holds too many files.');
  const files = new Map();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw fail(415, 'The zip file is damaged.');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (name.endsWith('/') || name.startsWith('__MACOSX/') || path.posix.basename(name) === '.DS_Store') continue;
    if (flags & 1) throw fail(415, 'Encrypted zip files aren\'t supported.');
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) throw fail(415, 'Zip64 files aren\'t supported.');
    if (!safeName(name)) throw fail(415, 'The package holds a file with an unsafe name.');
    if ((total += usize) > MAX_UNPACKED) throw fail(413, 'The package is too big when unpacked.');
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) throw fail(415, 'The zip file is damaged.');
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    if (start + csize > buf.length) throw fail(415, 'The zip file is damaged.');
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) { try { data = zlib.inflateRawSync(raw, { maxOutputLength: usize + 1 }); } catch { throw fail(415, 'The zip file is damaged.'); } }
    else throw fail(415, 'The zip file uses a compression that isn\'t supported.');
    if (data.length !== usize) throw fail(415, 'The zip file is damaged.');
    files.set(name, data);
  }
  return files;
}

module.exports = function makeOgraf({ dir, write, onChange }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f.includes('.new-')) fs.rmSync(path.join(dir, f), { recursive: true, force: true });   // an upload that never finished
  const library = new Map();    // id -> meta
  const onAir = new Map();      // id -> { id, data, step, rev, dataRev, stepRev, since }
  let seq = 0;
  for (const f of fs.readdirSync(dir)) {
    try { const m = JSON.parse(fs.readFileSync(path.join(dir, f, 'meta.json'), 'utf8')); if (m.id === f) library.set(m.id, m); }
    catch { /* not a package */ }
  }
  const changed = () => { seq++; onChange?.(view()); };

  const publicMeta = m => ({ id: m.id, name: m.name, description: m.description, version: m.version, stepCount: m.stepCount, layer: m.layer,
    schema: m.schema, customActions: m.customActions, thumbnail: m.thumbnail ? fileUrl(m, m.thumbnail) : '', main: m.main, size: m.size, addedAt: m.addedAt });
  const list = () => [...library.values()].sort((a, b) => a.name.localeCompare(b.name)).map(publicMeta);
  const fileUrl = (m, rel) => `/overlay/api/ograf/files/${encodeURIComponent(m.id)}/${rel.split('/').map(encodeURIComponent).join('/')}?v=${m.addedAt}`;

  // the values a graphic starts with: its own defaults, then what was asked for
  function withDefaults(m, data) {
    const out = {};
    for (const [k, p] of Object.entries(m.schema?.properties || {})) if (p && typeof p === 'object' && 'default' in p) out[k] = p.default;
    return { ...out, ...data };
  }
  function cleanData(data) {
    if (data == null) return {};
    if (typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'The data must be a JSON object.');
    if (JSON.stringify(data).length > MAX_DATA) throw fail(413, 'The data is too big.');
    return data;
  }

  function add(buf) {
    if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw fail(415, 'That isn\'t a zip file. Upload the .ograf.zip package.');
    const files = unzip(buf);
    const manifests = [...files.keys()].filter(n => /\.ograf\.json$/i.test(n)).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    if (!manifests.length) throw fail(415, 'The package has no .ograf.json manifest.');
    const root = path.posix.dirname(manifests[0]) === '.' ? '' : path.posix.dirname(manifests[0]) + '/';
    let man;
    try { man = JSON.parse(files.get(manifests[0]).toString('utf8')); } catch { throw fail(415, 'The manifest isn\'t valid JSON.'); }
    if (!man || typeof man.id !== 'string' || !ID_RE.test(man.id)) throw fail(415, 'The manifest needs an id of letters, numbers, dots, dashes or underscores.');
    if (typeof man.main !== 'string' || !safeName(man.main) || !files.has(root + man.main)) throw fail(415, 'The manifest\'s main file isn\'t in the package.');
    const thumb = (man.thumbnails || []).find(t => typeof t?.file === 'string' && files.has(root + t.file) && /\.(png|jpe?g|webp|gif)$/i.test(t.file))?.file || '';
    const meta = { id: man.id, name: String(man.name || man.id).slice(0, 120), description: String(man.description || '').slice(0, 600), version: String(man.version || '').slice(0, 40),
      stepCount: Number.isInteger(man.stepCount) && man.stepCount > 0 ? Math.min(man.stepCount, 100) : 1,
      layer: Number.isFinite(man.v_layer) ? man.v_layer : 0, schema: man.schema && typeof man.schema === 'object' ? man.schema : null,
      customActions: Array.isArray(man.customActions) ? man.customActions.filter(a => a && typeof a.id === 'string').slice(0, 20)
        .map(a => ({ id: a.id.slice(0, 80), name: String(a.name || a.id).slice(0, 80), schema: a.schema && typeof a.schema === 'object' ? a.schema : null })) : [],
      main: man.main, thumbnail: thumb, size: 0, addedAt: Date.now() };
    const tmp = path.join(dir, man.id + '.new-' + crypto.randomBytes(4).toString('hex'));
    try {
      for (const [name, data] of files) {
        if (!name.startsWith(root)) continue;
        const dest = path.join(tmp, 'files', name.slice(root.length));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data); meta.size += data.length;
      }
      write(path.join(tmp, 'meta.json'), JSON.stringify(meta));
      const final = path.join(dir, man.id);
      fs.rmSync(final, { recursive: true, force: true });
      fs.renameSync(tmp, final);
    } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    library.set(man.id, meta);
    const air = onAir.get(man.id);
    if (air) { air.rev++; changed(); }   // pages load the new version
    return publicMeta(meta);
  }

  function remove(id) {
    if (!library.has(id)) throw fail(404, 'That graphic isn\'t in the library.');
    library.delete(id);
    fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    if (onAir.delete(id)) changed();
  }

  // a file in a package: { path, type }, or null
  function file(id, rel) {
    if (!library.has(id) || !safeName(rel)) return null;
    const base = path.join(dir, id, 'files'), full = path.join(base, rel);
    if (!full.startsWith(base + path.sep)) return null;
    return { path: full, type: typeOf(rel) };
  }

  function view() {
    return { seq, onAir: [...onAir.values()].map(a => { const m = library.get(a.id); return { ...a, name: m.name, layer: m.layer, stepCount: m.stepCount, url: fileUrl(m, m.main) }; }) };
  }

  function apply(action, input = {}) {
    if (action === 'clear') { if (onAir.size) { onAir.clear(); changed(); } return view(); }
    const id = typeof input.id === 'string' ? input.id : '';
    const m = library.get(id);
    if (!m) throw fail(id ? 404 : 400, id ? 'That graphic isn\'t in the library.' : 'Say which graphic (id).');
    const a = onAir.get(id);
    const needAir = () => { if (!a) throw fail(409, 'That graphic isn\'t on air.'); };
    const stepNo = v => { const n = +v; if (!Number.isInteger(n) || n < 1 || n > m.stepCount) throw fail(400, `Steps are numbered 1 to ${m.stepCount}.`); return n - 1; };
    switch (action) {
      case 'play': {
        const data = cleanData(input.data);
        if (a) { a.data = { ...a.data, ...data }; a.dataRev++; }   // already up: just change what it says
        else {
          if (onAir.size >= MAX_ON_AIR) throw fail(409, 'Too many graphics are on air. Stop one first.');
          onAir.set(id, { id, data: withDefaults(m, data), step: input.step ? stepNo(input.step) : 0, rev: 1, dataRev: 0, stepRev: 0, since: Date.now() });
        }
        break;
      }
      case 'update': needAir(); a.data = { ...a.data, ...cleanData(input.data) }; a.dataRev++; break;
      case 'next': needAir();
        if (a.step + 1 >= m.stepCount) throw fail(409, 'That was the last step.');
        a.step++; a.stepRev++; break;
      case 'step': needAir(); a.step = stepNo(input.step); a.stepRev++; break;
      case 'stop': needAir(); onAir.delete(id); break;
      default: throw fail(404, 'Unknown action.');
    }
    changed();
    return view();
  }

  return { list, add, remove, file, view, apply };
};
module.exports.unzip = unzip;
