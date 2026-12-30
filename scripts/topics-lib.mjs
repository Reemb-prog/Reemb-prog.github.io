// Keeps article topics in step with the portfolio, and decides which one is written next.
//
// SUBJECTS   Everything in src/data/content.ts that can be written about: current work (`now`),
//            each project, and the learning log.
//
// SYNC       Each subject's text is hashed. When a hash is new or changed, its old auto topics are
//            dropped and Gemini proposes new ones. Removed subjects lose theirs. An important
//            subject that has run out of topics is refilled. Topics Reem added are never touched.
//
// RANKING    score = importance × freshness × repeat × variety
//   importance  current work 1.0; a project by its place in `order` (first 0.9, then lower);
//               learning log 0.5; a topic of Reem's own with no subject 0.8
//   freshness   halves every 12 months after the subject's date, never below 0.4
//   repeat      halves for each of the last 6 articles about the same subject
//   variety     × 0.6 when the last article had the same category
//
// RULES      1. A pinned topic goes first.
//            2. After a minor article, the next one must be important (if any is available).
//            3. Not the same subject twice in a row (if there is another choice allowed by rule 2).
//   "Important" means importance × freshness is at least 0.6 of the best subject's.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import * as content from '../src/data/content.ts';
import { CATEGORIES, TOPICS_FILE } from './articles-lib.mjs';
import { callModel } from './gemini.mjs';

const IMPORTANT = 0.6;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export const loadTopics = () => JSON.parse(readFileSync(TOPICS_FILE, 'utf8'));
export const saveTopics = (t) => writeFileSync(TOPICS_FILE, `${JSON.stringify(t, null, 2)}\n`);

/** Months between the last date named in "Oct–Nov 2026" and today; null when there is no year. */
export function monthsSince(text, today) {
  const years = text.match(/\b20\d\d\b/g);
  if (!years) return null;
  const names = text.toLowerCase().match(new RegExp(`\\b(${MONTHS.join('|')})`, 'g'));
  const month = names ? MONTHS.indexOf(names.at(-1)) : 5; // a bare year counts as its middle
  const [y, m] = today.split('-').map(Number);
  return Math.max(0, (y - Number(years.at(-1))) * 12 + (m - 1 - month));
}

function freshness(date, today) {
  const age = monthsSince(date, today);
  return age === null ? 0.4 : Math.max(0.4, 0.5 ** (age / 12));
}

/** Map of subject id → { text, base }, where base is importance × freshness. */
export function subjects(today, { now, projects, order, learning } = content) {
  const out = new Map();
  const add = (id, importance, date, text) => out.set(id, { text, base: importance * freshness(date, today) });
  for (const p of projects) {
    const places = [order.build.indexOf(p.id), order.research.indexOf(p.id)].filter((i) => i >= 0);
    const place = places.length ? Math.min(...places) : 9;
    const text = [
      `${p.title} (${p.kind}, ${p.date})`,
      `Question: ${p.question}`,
      ...p.did,
      ...(p.numbers ?? []).map((n) => `${n.value} ${n.label}`),
      p.honest && `Honest limit: ${p.honest}`,
      `Built with: ${p.stack.join(', ')}`,
    ];
    add(p.id, Math.max(0.35, 0.9 - 0.06 * place), p.date, text.filter(Boolean).join('\n'));
  }
  const courses = learning.map((c) => `${c.name} (${c.when}): ${c.stuck}`);
  const dated = learning.map((c) => c.when).filter((w) => monthsSince(w, today) !== null);
  const latest = dated.sort((a, b) => monthsSince(a, today) - monthsSince(b, today))[0] ?? '';
  add('learning', 0.5, latest, `Learning log\n${courses.join('\n')}`);
  // Last, so current work wins if it shares an id with a project. It is ongoing, so always fresh.
  for (const n of now.items) {
    const text = [`${n.title} (in progress; ${n.meta})`, `Why: ${n.why}`, ...n.how, `Status: ${n.status}`, `Stack: ${n.stack.join(', ')}`];
    out.set(n.id, { text: text.join('\n'), base: 1 });
  }
  return out;
}

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** Everything the writer may say about Reem, straight from the portfolio. */
export function factSheet(today = new Date().toISOString().slice(0, 10)) {
  const { about, profile, recognition } = content;
  return [
    [...profile.facts, ...about].join('\n'),
    ...[...subjects(today).values()].map((s) => s.text),
    `Recognition\n${recognition.map((r) => `${r.what} (${r.when}): ${r.note}`).join('\n')}`,
  ].join('\n\n');
}

/* ---------- Ranking ---------- */

/** Every queued topic with its score, best first, after the rules. The first one is written next. */
export function rankTopics(topics, posts, today, subs = subjects(today)) {
  const top = Math.max(...[...subs.values()].map((s) => s.base));
  const base = (t) => subs.get(t.subject)?.base ?? (t.subject ? 0.4 : 0.8);
  const important = (t) => base(t) >= IMPORTANT * top;
  const used = [...topics.used].sort((a, b) => b.date.localeCompare(a.date));
  const last = used[0];
  const lastCategory = posts[0]?.category ?? last?.category;

  const ranked = topics.queue.map((t) => {
    const repeats = t.subject ? used.slice(0, 6).filter((u) => u.subject === t.subject).length : 0;
    const score = base(t) * 0.5 ** repeats * (t.category === lastCategory ? 0.6 : 1);
    return { ...t, score, important: important(t) };
  });
  const needImportant = last && !important(last);
  const group = (t) =>
    (t.pin ? 0 : 4) + (needImportant && !t.important ? 2 : 0) + (last?.subject && t.subject === last.subject ? 1 : 0);
  return ranked.sort((a, b) => group(a) - group(b) || b.score - a.score);
}

export const pickTopic = (topics, posts, today) => rankTopics(topics, posts, today)[0] ?? null;

/* ---------- Sync ---------- */

const words = (s) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
function similar(a, b) {
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.max(1, Math.min(x.size, y.size)) >= 0.6;
}

/** What changed since the last sync, and which subjects need new topics. */
export function planSync(topics, subs) {
  const top = Math.max(...[...subs.values()].map((s) => s.base));
  const has = (id) => topics.queue.some((t) => t.subject === id);
  // On the very first run nothing has been seen; only fill gaps instead of redoing everything.
  const first = Object.keys(topics.seen).length === 0;
  const changed = first ? [] : [...subs].filter(([id, s]) => topics.seen[id] !== hash(s.text)).map(([id]) => id);
  const removed = Object.keys(topics.seen).filter((id) => !subs.has(id));
  const empty = [...subs].filter(([id, s]) => s.base >= IMPORTANT * top && !has(id)).map(([id]) => id);
  return { changed, removed, need: [...new Set([...changed, ...empty])] };
}

function parseIdeas(text, need, known) {
  const m = /\[[\s\S]*\]/.exec(text);
  if (!m) throw new Error('reply has no JSON list');
  const good = [];
  for (const { subject, title, category, angle } of JSON.parse(m[0])) {
    const ok =
      need.includes(subject) &&
      Object.hasOwn(CATEGORIES, category) &&
      typeof title === 'string' && title.length >= 20 && title.length <= 100 &&
      typeof angle === 'string' && angle.length >= 30 && angle.length <= 400 &&
      ![...known, ...good.map((g) => g.title)].some((k) => similar(k, title)) &&
      good.filter((g) => g.subject === subject).length < 3;
    if (ok) good.push({ title, subject, category, angle, auto: true });
  }
  return good;
}

/** Bring topics.queue up to date with the portfolio. Changes `topics` only if everything worked. */
export async function syncTopics(topics, posts, { today = new Date().toISOString().slice(0, 10), subs = subjects(today), ask = callModel } = {}) {
  const { changed, removed, need } = planSync(topics, subs);
  const stale = (t) => t.auto && (changed.includes(t.subject) || removed.includes(t.subject));
  const keep = topics.queue.filter((t) => !stale(t));
  let ideas = [];
  if (need.length) {
    const known = [...posts.map((p) => p.title), ...topics.used.map((t) => t.title), ...keep.map((t) => t.title)];
    const system = `You plan articles for "Field notes", the blog of Reem Basho, a software developer and early-career AI researcher. Propose topics that teach developers or students something specific and useful, growing out of the subject given. Reem's work is the reason for the topic, not an advert. Never promise results, numbers or experiences the subject text does not state; for work in progress choose topics about the idea, the problem or the design.`;
    const prompt = `Today is ${today}. Propose exactly 3 topics for each subject below, each from a different side.

${need.map((id) => `SUBJECT ${id}\n${subs.get(id).text}`).join('\n\n')}

Do not repeat or closely overlap these titles:
${known.map((k) => `- ${k}`).join('\n')}

Reply with only a JSON list: [{"subject": "<subject id>", "title": "<30 to 70 characters>", "category": "development | research | notes", "angle": "<one sentence, what the article explains>"}]`;
    const reply = await ask(system, [{ role: 'user', parts: [{ text: prompt }] }], process.env.TOPICS_MOCK_FILE);
    ideas = parseIdeas(reply.text, need, known);
    if (!ideas.length) throw new Error('no usable topics in the reply');
  }
  // A changed subject that got no topic stays unseen, so the next run tries it again.
  const missed = changed.filter((id) => !ideas.some((t) => t.subject === id));
  topics.queue = [...ideas, ...keep];
  topics.seen = Object.fromEntries([...subs].map(([id, s]) => [id, missed.includes(id) ? (topics.seen[id] ?? '') : hash(s.text)]));
  return { changed, removed, need, added: ideas.length, missed };
}
