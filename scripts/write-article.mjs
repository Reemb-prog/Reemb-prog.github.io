// Writes one new article with Gemini (Google AI Studio, free tier) and saves it to articles/posts/.
// Run by .github/workflows/weekly-article.yml every Monday; can also run locally:
//
//   GEMINI_API_KEY=<key> node scripts/write-article.mjs
//
// Env:
//   GEMINI_API_KEY      key from https://aistudio.google.com/apikey (repository secret in Actions)
//   ARTICLE_MODEL       model id, default gemini-3.8-flash (free tier)
//   ARTICLE_THINKING    thinking level, default high (low | medium | high)
//   ARTICLE_MOCK_FILE   read the model's reply from this file instead (for testing)
//   DRY_RUN=1           print the article instead of saving it
//
// There is deliberately no fallback to a smaller model: if the chosen model can't
// produce an article that passes the checks, the run fails and nothing is published.
import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CATEGORIES, POSTS_DIR, readPosts, serializePost, slugify } from './articles-lib.mjs';
import { MODEL, callModel } from './gemini.mjs';
import { factSheet, loadTopics, pickTopic, saveTopics, syncTopics } from './topics-lib.mjs';

const ROTATION = ['development', 'research', 'notes'];

// Links are kept only to these sites, so the model cannot invent citations.
const LINK_ALLOW = [
  'developer.mozilla.org',
  'react.dev',
  'nodejs.org',
  'www.typescriptlang.org',
  'nextjs.org',
  'vitest.dev',
  'playwright.dev',
  'zod.dev',
  'pytorch.org',
  'huggingface.co',
  'docs.python.org',
  'web.dev',
  'www.w3.org',
];

const SYSTEM = `You write articles for "Field notes", the blog of Reem Basho, a software developer and early-career AI researcher in Saida, Lebanon. The fact sheet below says what is true about Reem today.

Voice: first person, curious, warm, practical and plain. Short paragraphs. Concrete examples over abstractions. Questions are welcome; slogans and hype are not. No corporate tone, no "in today's fast-paced world", no "delve", no "unlock", no "game-changer", no emojis.

Honesty rules (strict):
- Do not invent personal experiences, anecdotes, clients, employers, results, numbers, quotes or statistics.
- About Reem, you may mention only what the FACT SHEET says, and only when genuinely relevant to the topic.
- Respect its dates and status against today's date. Finished work is in the past tense. Work in progress is described as in progress: never give it results, users or finished parts the sheet does not state.
- Never claim Reem did, wrote or decided more than the sheet says. If it says an AI agent wrote the code, do not write as if Reem did.
- Opinions and suggested approaches are fine in first person ("I prefer", "I would start by"). Otherwise, explain the topic itself.
- When something is uncertain or depends on context, say so.
- Do not cite papers, authors or URLs from memory. Only link to official documentation home pages if truly useful.

Content: genuinely useful to developers or students reading it. Explain the idea, show how to apply it (code where it helps, in fenced blocks with a language), cover pitfalls or limits, and end with a short section titled with an open question Reem still has.

FACT SHEET (from Reem's portfolio, today is ${new Date().toISOString().slice(0, 10)}):
${factSheet()}`;

function formatSpec(words = '1100 to 1500') {
  return `Reply in exactly this format and nothing else:

TITLE: <article title, 30 to 70 characters, specific, no clickbait, no colon-subtitle unless needed>
DESCRIPTION: <meta description, 120 to 158 characters, plain sentence that says what the reader will learn>
TAGS: <3 to 5 comma-separated tags>
---
<article body in Markdown: ${words} words; open with a 2 to 3 sentence introduction (no heading); then 4 to 7 sections with "## " headings; "### " allowed inside sections; no "# " heading; no title repeated at the top>`;
}

function userPrompt(topic, posts) {
  const past = posts.map((p) => `- ${p.title}`).join('\n') || '- (none yet)';
  const subject = topic.title
    ? `Write an article titled roughly "${topic.title}".\nAngle: ${topic.angle || 'your choice, practical and specific'}`
    : `Choose a fresh, specific topic yourself in the "${CATEGORIES[topic.category]}" category (${
        {
          development: 'software engineering, web development, testing, tooling, working with AI coding agents',
          research: 'machine learning and AI research, evaluation, experiments, computer vision, multimodal models',
          notes: 'learning, research habits, studying computer science, working in small teams',
        }[topic.category]
      }). It must not overlap with the past titles below.`;
  return `${subject}
Category: ${CATEGORIES[topic.category]}

Past titles (do not repeat or closely overlap):
${past}

${formatSpec()}`;
}

/** Parse and check the model's reply. Throws with a reason the retry prompt can use. */
function parseReply(text) {
  const t = text
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/^```(?:markdown|md)?\s*\n/, '').replace(/\n```\s*$/, '').trim();
  const m = /^TITLE:\s*(.+)\nDESCRIPTION:\s*(.+)\nTAGS:\s*(.+)\n-{3,}\s*\n([\s\S]+)$/.exec(t);
  if (!m) throw new Error('reply did not follow the TITLE / DESCRIPTION / TAGS / --- format');
  const title = m[1].trim().replace(/^["']|["']$/g, '');
  const description = m[2].trim().replace(/^["']|["']$/g, '');
  const tags = m[3]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5);
  let body = m[4].trim().replace(/^#\s+.*\n+/, '');

  const problems = [];
  if (title.length < 20 || title.length > 90) problems.push(`title is ${title.length} characters (want 30 to 70)`);
  if (description.length < 90 || description.length > 170) problems.push(`description is ${description.length} characters (want 120 to 158)`);
  if (tags.length < 2) problems.push('fewer than 2 tags');
  const words = body.replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter(Boolean).length;
  if (words < 850) problems.push(`body has ${words} words (want 1100 to 1500)`);
  if (words > 2400) problems.push(`body has ${words} words (too long)`);
  const h2 = (body.match(/^## /gm) || []).length;
  if (h2 < 4) problems.push(`only ${h2} "## " sections (want 4 to 7)`);
  if (/^# /m.test(body)) problems.push('body contains a "# " heading');
  if (/\b(as an ai|language model,? i|i am an ai|i'm an ai)\b/i.test(body)) problems.push('talks about being an AI');
  if (problems.length) throw new Error(problems.join('; '));

  // Keep links only to allowed documentation sites; others become plain text.
  body = body.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (all, label, href) => {
    try {
      return LINK_ALLOW.includes(new URL(href).hostname) ? all : label;
    } catch {
      return label;
    }
  });
  return { title, description, tags, body };
}

async function write(topic, posts) {
  const contents = [{ role: 'user', parts: [{ text: userPrompt(topic, posts) }] }];
  const ROUNDS = 3; // the same model rewrites until the checks pass
  let lastErr;
  for (let round = 1; round <= ROUNDS; round++) {
    const reply = await callModel(SYSTEM, contents, process.env.ARTICLE_MOCK_FILE); // API errors end the run here
    const text = reply.text;
    try {
      return { ...parseReply(text), model: MODEL };
    } catch (e) {
      lastErr = e;
      console.warn(`[${MODEL}] round ${round} rejected: ${e.message}`);
      // The model's turn goes back unchanged (thought signatures included), then the fix request.
      contents.push({ role: 'model', parts: [{ text }], ...reply.turn });
      contents.push({ role: 'user', parts: [{ text: `That reply has problems: ${e.message}. Rewrite the whole article fixing them.\n\n${formatSpec()}` }] });
    }
  }
  throw new Error(`no article passed the checks after ${ROUNDS} rounds: ${lastErr?.message}`);
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

/* ---------- Run ---------- */
const topics = loadTopics();
const posts = readPosts({ includeFuture: true });
const today = new Date().toISOString().slice(0, 10);

if (posts.some((p) => p.date === today && p.generated)) {
  console.log(`an article was already generated today (${today}); nothing to do`);
  output('published', 'false');
  process.exit(0);
}

// Catch up with any portfolio edit first. If that fails, the topics we have still work.
try {
  await syncTopics(topics, posts);
} catch (e) {
  console.warn(`topic sync skipped: ${e.message}`);
}

const topic = pickTopic(topics, posts, today) ?? {
  title: null,
  category: ROTATION[(ROTATION.indexOf(posts[0]?.category) + 1) % ROTATION.length],
};
console.log(`topic: ${topic.title ?? `(model picks, ${topic.category})`} · model: ${MODEL}`);
const art = await write(topic, posts);

let slug = slugify(art.title);
const taken = new Set(posts.map((p) => p.slug));
for (let n = 2; taken.has(slug); n++) slug = `${slugify(art.title)}-${n}`;

const post = {
  title: art.title,
  description: art.description,
  date: today,
  category: topic.category,
  tags: art.tags,
  slug,
  generated: art.model,
  body: art.body,
};
const file = resolve(POSTS_DIR, `${today}-${slug}.md`);

if (process.env.DRY_RUN) {
  console.log(serializePost(post));
} else {
  writeFileSync(file, serializePost(post));
  if (topic.title) {
    topics.queue = topics.queue.filter((t) => t.title !== topic.title);
    const { title, subject, category, angle } = topic;
    topics.used.unshift({ title, subject, category, angle, slug, date: today });
  }
  saveTopics(topics);
  console.log(`wrote ${file}`);
}
output('published', process.env.DRY_RUN ? 'false' : 'true');
output('slug', slug);
output('title', art.title.replace(/[\r\n]/g, ' '));
