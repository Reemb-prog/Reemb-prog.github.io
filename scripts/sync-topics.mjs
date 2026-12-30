// Refresh article topics from the portfolio, then print the order they rank in today.
//   node scripts/sync-topics.mjs          sync (needs GEMINI_API_KEY) and save articles/topics.json
//   node scripts/sync-topics.mjs --show   only print; no key needed, nothing is changed
import { readPosts } from './articles-lib.mjs';
import { loadTopics, planSync, rankTopics, saveTopics, subjects, syncTopics } from './topics-lib.mjs';

const today = new Date().toISOString().slice(0, 10);
const topics = loadTopics();
const posts = readPosts({ includeFuture: true });
if (process.argv.includes('--show')) {
  const { need } = planSync(topics, subjects(today));
  console.log(need.length ? `The next sync will write topics for: ${need.join(', ')}\n` : 'Topics match the portfolio.\n');
} else {
  const r = await syncTopics(topics, posts);
  saveTopics(topics);
  console.log(`changed: ${r.changed.join(', ') || 'none'} · removed: ${r.removed.join(', ') || 'none'} · topics added: ${r.added}`);
  if (r.missed.length) console.warn(`no usable topic yet for: ${r.missed.join(', ')} (retried next time)`);
}
for (const t of rankTopics(topics, posts, today)) {
  console.log(`${t.score.toFixed(2)} ${t.pin ? 'pinned   ' : t.important ? 'important' : 'minor    '} ${(t.subject ?? '-').padEnd(12)} ${t.title}`);
}
