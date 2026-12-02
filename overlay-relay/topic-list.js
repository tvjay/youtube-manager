// A numbered list of topics for the show, with one of them marked as the current one. Used twice:
//   the rundown   - the whole list is on screen; after the last topic the show is "finished"
//   the chapters  - a lower third that shows the current chapter's title; it stays up until it is hidden
// Producers edit a list in the control room; a script, Stream Deck or switcher moves through it with API calls.
'use strict';
const fs = require('fs');

const MAX_TOPICS = 30, MAX_TEXT = 120, MAX_TITLE = 60;
const fail = (status, message) => Object.assign(new Error(message), { status });
const clean = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '').replace(/\s+/g, ' ').trim().slice(0, max);

module.exports = function topicList({ file, write, id, onChange, onAir, title = 'Rundown', finish = true, lowerThird = false }) {
  // current: -1 = nothing live yet, 0..n-1 = that topic is live, n = every topic is done (rundown only)
  let r = { title, topics: [], current: -1, visible: !lowerThird, rev: 0 };
  const cap = () => finish ? r.topics.length : r.topics.length - 1;   // the highest value of current
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    r = { ...r, ...saved, topics: (saved.topics || []).filter(t => t?.id && t.text).slice(0, MAX_TOPICS) };
    r.current = Math.min(Math.max(+r.current, -1), cap()) | 0;
  } catch {}

  const view = () => ({
    title: r.title, visible: r.visible, rev: r.rev,
    // 1-based, so it matches what people say on the intercom: 0 = not started
    current: r.current >= 0 && r.current < r.topics.length ? r.current + 1 : 0,
    finished: finish && r.topics.length > 0 && r.current >= r.topics.length,
    topics: r.topics.map((t, i) => ({ id: t.id, number: i + 1, text: t.text,
      status: i < r.current ? 'done' : i === r.current ? 'current' : 'upcoming' })),
  });
  function changed() {
    r.rev++; write(file, JSON.stringify(r)); onChange?.(view());
    // onAir: told which topic is on screen after every change (the lower third, while it is up)
    if (onAir && r.visible && r.current >= 0 && r.current < r.topics.length) onAir(r.topics[r.current]);
    return view();
  }

  // A topic is named by its number (1 = first) or by its id.
  function find(input) {
    const ref = input.topic ?? input.id ?? input.number;
    if (ref === undefined || ref === '') throw fail(400, 'Say which topic: "topic": 3, or its id.');
    const asNumber = typeof ref === 'number' || /^\d+$/.test(String(ref));
    const i = asNumber ? +ref - 1 : r.topics.findIndex(t => t.id === String(ref));
    if (i < 0 || i >= r.topics.length) throw fail(404, 'There is no such topic.');
    return i;
  }
  // pool: topics already in the list. A topic given without an id takes the id of an unclaimed topic with the same
  // text, so sending the same list again changes nothing (the live topic and any times kept for it stay).
  const make = (v, pool = []) => {
    const text = clean(typeof v === 'object' && v ? v.text : v, MAX_TEXT);
    if (!text) return null;
    const given = typeof v === 'object' && v && /^[\w-]{1,20}$/.test(v.id || '') ? v.id : null;
    const same = given ? -1 : pool.findIndex(t => t.text === text);
    return { id: given || (same >= 0 ? pool.splice(same, 1)[0].id : id()), text };
  };
  const flag = v => v === true || v === 'true' || v === '1' || v === 1;
  // next, prev and goto can bring the lower third up in the same call: ?show=true
  const showWith = input => { if (lowerThird && flag(input.show) && r.current >= 0) r.visible = true; };

  const actions = {
    // replaces the title and/or the whole list; the live topic stays live if it is still in the list
    set(input) {
      if (input.title !== undefined) r.title = clean(input.title, MAX_TITLE) || title;
      if (input.topics !== undefined) {
        if (!Array.isArray(input.topics)) throw fail(400, '"topics" must be a list.');
        const liveId = r.topics[r.current]?.id, seen = new Set(), next = [];
        const asked = new Set(input.topics.map(v => (typeof v === 'object' && v ? v.id : null)).filter(Boolean));
        const pool = r.topics.filter(t => !asked.has(t.id));   // ids an explicit entry asks for are not up for reuse
        for (const v of input.topics) { const t = make(v, pool); if (t && !seen.has(t.id)) { seen.add(t.id); next.push(t); } }
        if (next.length > MAX_TOPICS) throw fail(400, `A rundown can have up to ${MAX_TOPICS} topics.`);
        const keep = next.findIndex(t => t.id === liveId);
        r.topics = next;
        r.current = keep >= 0 ? keep : Math.min(r.current, cap());
      }
      if (input.current !== undefined) r.current = input.current === null || +input.current === 0 ? -1 : Math.min(Math.max(+input.current - 1, -1), cap()) | 0;
      if (input.visible !== undefined) r.visible = flag(input.visible);
    },
    next(input) { r.current = Math.min(r.current + 1, cap()); showWith(input); },
    prev(input) { r.current = Math.max(r.current - 1, -1); showWith(input); },
    reset() { r.current = -1; },
    // topic 0 = back to the start
    goto(input) { r.current = +input.topic === 0 && /^0$/.test(String(input.topic)) ? -1 : find(input); showWith(input); },
    add(input) {
      const t = make(input.text ?? input);
      if (!t) throw fail(400, 'Say what the topic is: "text": "...".');
      if (r.topics.length >= MAX_TOPICS) throw fail(400, `A rundown can have up to ${MAX_TOPICS} topics.`);
      const at = input.at === undefined ? r.topics.length : Math.min(Math.max(+input.at - 1, 0), r.topics.length);
      if (r.current >= at) r.current++;   // the live topic keeps its place, and a finished show stays finished
      r.topics.splice(at, 0, t);
    },
    remove(input) {
      const i = find(input);
      if (i < r.current) r.current--;   // removing the live topic makes the next one live (or ends the show)
      r.topics.splice(i, 1);
      r.current = Math.min(r.current, cap());
    },
    // moves a topic to a new place in the order; the live topic stays live
    move(input) {
      const from = find(input), to = Math.min(Math.max(+input.to - 1, 0), r.topics.length - 1);
      if (!Number.isFinite(to)) throw fail(400, 'Say where it goes: "to": 2.');
      const liveId = r.topics[r.current]?.id;
      r.topics.splice(to, 0, ...r.topics.splice(from, 1));
      if (liveId) r.current = r.topics.findIndex(t => t.id === liveId);
    },
    // the lower third: "show" can pick the chapter at the same time, or brings up the first one if none is chosen
    show(input) {
      if (lowerThird) {
        if (input.topic !== undefined || input.id !== undefined || input.number !== undefined) r.current = find(input);
        else if (r.current < 0 && r.topics.length) r.current = 0;
      }
      r.visible = true;
    },
    hide() { r.visible = false; },
    clear() { r.topics = []; r.current = -1; },
  };

  return {
    view,
    actions: Object.keys(actions),
    apply(action, input = {}) {
      if (!Object.hasOwn(actions, action)) throw fail(404, 'There is no such rundown action.');
      actions[action](input);
      return changed();
    },
  };
};
