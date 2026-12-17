// Stream times for the chapters. The first time a chapter goes on screen, this notes how far into the stream it was
// (not the time of day), so the list can be pasted into the YouTube description when the stream is over.
//
// The stream's start comes from YouTube (the live broadcast's start time), or from a clock started by hand when
// there is no broadcast to read it from.
'use strict';
const fs = require('fs');

const fail = (status, message) => Object.assign(new Error(message), { status });
const pad = n => String(n).padStart(2, '0');
// 75 -> 1:15, 3725 -> 1:02:05 (the form YouTube reads in descriptions)
const fmt = seconds => {
  const s = Math.max(0, Math.round(seconds)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};
// "2:15", "1:02:15" or a number of seconds
function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.round(v));
  const text = String(v ?? '').trim();
  if (/^\d+$/.test(text)) return +text;
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) throw fail(400, 'Give a time like 2:15 or 1:02:15, or a number of seconds.');
  return (+(m[1] || 0)) * 3600 + +m[2] * 60 + +m[3];
}
const number = (v, what) => { const n = Number(v); if (v === undefined || v === '' || !Number.isFinite(n)) throw fail(400, `"${what}" must be a number of seconds.`); return Math.round(n); };

module.exports = function chapterTimes({ file, write, topics, lookup, onChange, now = Date.now, cacheMs = 20e3 }) {
  // show: where the stream started {source: 'youtube' | 'manual', broadcastId, title, startedAt}
  // marks: chapter id -> {seconds, at}
  let s = { show: null, adjust: 0, intro: 'Intro', marks: {}, rev: 0 };
  try { s = { ...s, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  let note = '';                 // why the last call-up got no time
  const busy = new Set();        // chapters being timed right now
  let found = null;              // the last answer from YouTube, kept a few seconds so a burst of call-ups asks once

  function view() {
    const list = topics();
    const marks = list.filter(t => s.marks[t.id]).map(t => ({ id: t.id, number: t.number, text: t.text,
      seconds: s.marks[t.id].seconds, time: fmt(s.marks[t.id].seconds), at: s.marks[t.id].at }))
      .sort((a, b) => a.seconds - b.seconds || a.number - b.number);
    const lines = marks.map(m => `${m.time} ${m.text}`);
    const needsIntro = marks.length && marks[0].seconds > 0 && s.intro;
    if (needsIntro) lines.unshift(`0:00 ${s.intro}`);
    const warnings = [];
    if (marks.length && marks[0].seconds > 0 && !s.intro) warnings.push('YouTube needs the first chapter to be at 0:00. Add a first line below.');
    if (marks.length && lines.length < 3) warnings.push('YouTube only shows chapters when there are at least 3.');
    marks.forEach((m, i) => { if (i && m.seconds - marks[i - 1].seconds < 10) warnings.push(`"${m.text}" is under 10 seconds after "${marks[i - 1].text}"; YouTube needs 10 seconds or more per chapter.`); });
    const waiting = list.filter(t => !s.marks[t.id]);
    return {
      rev: s.rev, adjust: s.adjust, intro: s.intro, note,
      show: s.show && { source: s.show.source, title: s.show.title, broadcastId: s.show.broadcastId, startedAt: new Date(s.show.startedAt).toISOString() },
      marks, waiting: waiting.map(t => ({ id: t.id, number: t.number, text: t.text })),
      text: lines.join('\n'), warnings,
    };
  }
  function changed() {
    const live = new Set(topics().map(t => t.id));   // times of chapters that have been removed are forgotten
    for (const id of Object.keys(s.marks)) if (!live.has(id)) delete s.marks[id];
    s.rev++; write(file, JSON.stringify(s));
    const v = view();
    onChange?.(v);
    return v;
  }

  async function clock() {
    if (s.show?.source === 'manual') return s.show;
    if (!found || found.until < now()) found = { until: now() + cacheMs, result: lookup().catch(e => ({ error: e.message })) };
    const r = await found.result;
    if (r?.error) { note = `Could not ask YouTube when the stream started (${r.error}).`; return null; }
    if (!r) { note = 'No live broadcast was found, so no stream time was noted. Start the clock by hand if you are streaming elsewhere.'; return null; }
    // a different broadcast than last time: a new show, so start a new list of times
    if (s.show?.broadcastId && s.show.broadcastId !== r.broadcastId) s.marks = {};
    s.show = { source: 'youtube', ...r };
    return s.show;
  }

  // Called when a chapter has gone on screen. Only the first time counts.
  async function called(topic) {
    if (!topic || s.marks[topic.id] || busy.has(topic.id)) return;
    const at = now(); busy.add(topic.id);
    try {
      const c = await clock();
      if (!c) return void changed();
      s.marks[topic.id] = { seconds: Math.max(0, Math.round((at - c.startedAt) / 1000 + s.adjust)), at: new Date(at).toISOString() };
      note = '';
      changed();
    } finally { busy.delete(topic.id); }
  }

  const find = input => {
    const list = topics(), ref = input.topic ?? input.id ?? input.number;
    if (ref === undefined || ref === '') throw fail(400, 'Say which chapter: "topic": 3, or its id.');
    const t = list.find((x, i) => (typeof ref === 'number' || /^\d+$/.test(String(ref))) ? i + 1 === +ref : x.id === String(ref));
    if (!t) throw fail(404, 'There is no such chapter.');
    return t;
  };
  const actions = {
    // set a time by hand, for a chapter that was missed or timed wrongly
    set(input) { s.marks[find(input).id] = { seconds: parseTime(input.time ?? input.seconds), at: new Date(now()).toISOString() }; },
    // forget one chapter's time; it is timed again the next time it goes on screen
    forget(input) { delete s.marks[find(input).id]; },
    clear() { s.marks = {}; },
    // move every time earlier (negative) or later
    shift(input) {
      const by = number(input.seconds, 'seconds');
      for (const m of Object.values(s.marks)) m.seconds = Math.max(0, m.seconds + by);
    },
    // "the stream starts now", or "the stream is at 12:30 right now"
    clock(input) {
      const into = input.now === undefined || input.now === '' ? 0 : parseTime(input.now);
      s.show = { source: 'manual', broadcastId: null, title: 'Clock started by hand', startedAt: now() - into * 1000 };
      note = '';
    },
    // go back to reading the start from YouTube
    auto() { if (s.show?.source === 'manual') s.show = null; found = null; note = ''; },
    // adjust: seconds added to each new time (to line up with what viewers see); intro: the text of the 0:00 line
    settings(input) {
      if (input.adjust !== undefined) s.adjust = Math.min(Math.max(number(input.adjust, 'adjust'), -600), 600);
      if (input.intro !== undefined) s.intro = String(input.intro).replace(/\s+/g, ' ').trim().slice(0, 60);
    },
  };

  return {
    view, called,
    apply(action, input = {}) {
      if (!Object.hasOwn(actions, action)) throw fail(404, 'There is no such action.');
      actions[action](input);
      return changed();
    },
  };
};
