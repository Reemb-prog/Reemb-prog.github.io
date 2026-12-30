// Run with: npm run test:topics
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as content from '../src/data/content.ts';
import { factSheet, loadTopics, monthsSince, pickTopic, planSync, subjects, syncTopics } from './topics-lib.mjs';

const TODAY = '2026-12-30';
let n = 0;
/** Stands in for Gemini: three distinct topics for every subject it is asked about. */
const ask = async (_system, [{ parts }]) => {
  const ids = [...parts[0].text.matchAll(/^SUBJECT (\S+)$/gm)].map((m) => m[1]);
  const cats = ['development', 'research', 'notes'];
  const word = () => `word${++n}`;
  return { text: JSON.stringify(ids.flatMap((subject) => cats.map((category) => ({ subject, category, title: `${word()} ${word()} ${word()} ${word()}`, angle: 'A sentence that is long enough to count as an angle.' })))) };
};
const edit = (fn) => { const c = structuredClone({ now: content.now, projects: content.projects, order: content.order, learning: content.learning }); fn(c); return subjects(TODAY, c); };
const synced = async () => { const t = { queue: [], used: [], seen: {} }; await syncTopics(t, [], { today: TODAY, ask }); return t; };

test('reads the age of a date range from its last month', () => {
  assert.equal(monthsSince('Oct–Nov 2026', TODAY), 1);
  assert.equal(monthsSince('2026', TODAY), 6);
  assert.equal(monthsSince('Self-study', TODAY), null);
});

test('nothing to do when the portfolio has not changed', async () => {
  const t = await synced();
  assert.deepEqual(planSync(t, subjects(TODAY)), { changed: [], removed: [], need: [] });
});

test('an edit replaces that subject’s auto topics and leaves the rest and Reem’s own alone', async () => {
  const t = await synced();
  t.queue.push({ title: 'My own Relay idea', subject: 'relay', category: 'notes', angle: 'mine' });
  const before = structuredClone(t.queue);
  const subs = edit((c) => { c.now.items.find((i) => i.id === 'relay').status = 'Workers run jobs now.'; });
  const r = await syncTopics(t, [], { today: TODAY, subs, ask });
  assert.deepEqual(r.changed, ['relay']);
  const auto = (q, f) => q.filter((x) => x.auto && f(x)).map((x) => x.title);
  assert.equal(auto(t.queue, (x) => x.subject === 'relay').some((x) => auto(before, () => true).includes(x)), false);
  assert.deepEqual(auto(t.queue, (x) => x.subject !== 'relay'), auto(before, (x) => x.subject !== 'relay'));
  assert.ok(t.queue.some((x) => x.title === 'My own Relay idea'));
});

test('a new project gets topics, a removed one loses them', async () => {
  const t = await synced();
  const subs = edit((c) => { c.projects.push({ ...c.projects[0], id: 'brandnew' }); c.now.items = c.now.items.filter((i) => i.id !== 'fyp'); });
  await syncTopics(t, [], { today: TODAY, subs, ask });
  assert.ok(t.queue.some((x) => x.subject === 'brandnew'));
  assert.ok(!t.queue.some((x) => x.subject === 'fyp'));
});

test('a failed or useless reply changes nothing', async () => {
  const t = loadTopics();
  t.seen = {};
  const before = structuredClone(t);
  await assert.rejects(syncTopics(t, [], { today: TODAY, ask: async () => ({ text: 'sorry' }) }));
  await assert.rejects(syncTopics(t, [], { today: TODAY, ask: async () => ({ text: '[]' }) }));
  assert.deepEqual(t, before);
});

test('a pinned topic goes first', async () => {
  const t = await synced();
  t.queue.push({ title: 'Pinned', category: 'notes', angle: 'x', pin: true });
  assert.equal(pickTopic(t, [], TODAY).title, 'Pinned');
});

test('over a year: never two minor topics in a row, never one subject twice in a row, and it starts with current work', async () => {
  const t = loadTopics();
  const day = new Date(`${TODAY}T00:00:00Z`);
  const picks = [];
  for (let week = 0; week < 52; week++) {
    day.setUTCDate(day.getUTCDate() + 7);
    const today = day.toISOString().slice(0, 10);
    await syncTopics(t, [], { today, ask });
    const p = pickTopic(t, [], today);
    t.queue = t.queue.filter((x) => x.title !== p.title);
    t.used.unshift({ title: p.title, subject: p.subject, category: p.category, date: today });
    picks.push(p);
  }
  if (process.env.SHOW) console.log(picks.map((p) => `${p.important ? 'IMPORTANT' : 'minor    '} ${p.subject} (${p.category})`).join('\n'));
  assert.ok(['relay', 'fyp'].includes(picks[0].subject));
  for (let i = 1; i < picks.length; i++) {
    assert.ok(picks[i].important || picks[i - 1].important, `two minor in a row at week ${i}`);
    assert.notEqual(picks[i].subject, picks[i - 1].subject);
  }
});

test('the writer’s facts follow the portfolio', () => {
  const f = factSheet(TODAY);
  for (const i of content.now.items) assert.ok(f.includes(i.status));
  for (const p of content.projects) assert.ok(f.includes(p.title));
});
