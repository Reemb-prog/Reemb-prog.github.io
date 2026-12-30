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
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CATEGORIES, POSTS_DIR, TOPICS_FILE, readPosts, serializePost, slugify } from './articles-lib.mjs';

const MODEL = process.env.ARTICLE_MODEL || 'gemini-3.8-flash';
const THINKING = process.env.ARTICLE_THINKING || 'high';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
// Covers thinking plus the article (~1500 words is ~3000 tokens), with room to spare.
const MAX_TOKENS = 32768;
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

const SYSTEM = `You write articles for "Field notes", the blog of Reem Basho, a Computer Science senior at Rafic Hariri University in Saida, Lebanon. She is a software developer and team lead, and an early-career AI researcher.

Voice: first person, curious, warm, practical and plain. Short paragraphs. Concrete examples over abstractions. Questions are welcome; slogans and hype are not. No corporate tone, no "in today's fast-paced world", no "delve", no "unlock", no "game-changer", no emojis.

Honesty rules (strict):
- Do not invent personal experiences, anecdotes, clients, employers, results, numbers, quotes or statistics.
- You may mention only these true facts about Reem, and only when genuinely relevant: she led a four-developer team (an internship that ended in December 2026) where each developer used an AI coding agent on one shared codebase (Next.js, TypeScript, Zod, Vitest, Playwright); she ran an adaptive ControlNet stopping experiment on Stable Diffusion 1.5; she tried LoRA fine-tuning of Qwen2.5-VL-3B on a Tesla T4; she self-studied Stanford CS229 and CS230 and took Stanford and Harvard CS197 (research methods); she built an Arabic-first Quran course app with 228 Vitest tests.
- Opinions and suggested approaches are fine in first person ("I prefer", "I would start by"). Otherwise, explain the topic itself.
- When something is uncertain or depends on context, say so.
- Do not cite papers, authors or URLs from memory. Only link to official documentation home pages if truly useful.

Content: genuinely useful to developers or students reading it. Explain the idea, show how to apply it (code where it helps, in fenced blocks with a language), cover pitfalls or limits, and end with a short section titled with an open question Reem still has.`;

function formatSpec(words = '1100 to 1500') {
  return `Reply in exactly this format and nothing else:

TITLE: <article title, 30 to 70 characters, specific, no clickbait, no colon-subtitle unless needed>
DESCRIPTION: <meta description, 120 to 158 characters, plain sentence that says what the reader will learn>
TAGS: <3 to 5 comma-separated tags>
---
<article body in Markdown: ${words} words; open with a 2 to 3 sentence introduction (no heading); then 4 to 7 sections with "## " headings; "### " allowed inside sections; no "# " heading; no title repeated at the top>`;
}

function pickTopic(topics, posts) {
  if (topics.queue.length) return { ...topics.queue[0], fromQueue: true };
  const last = posts[0]?.category;
  const next = ROTATION[(ROTATION.indexOf(last) + 1) % ROTATION.length] || 'development';
  return { title: null, category: next, angle: null, fromQueue: false };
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Rate-limited, overloaded or server errors: wait and send the same request again.
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504]);

/** Seconds Google asks us to wait, from the error's RetryInfo ("37s"), if given. */
function retryDelay(json) {
  const info = json.error?.details?.find((d) => d['@type']?.endsWith('RetryInfo'));
  const sec = parseFloat(info?.retryDelay);
  return Number.isFinite(sec) ? sec * 1000 : null;
}

/** One generateContent call. Returns the reply text and the model turn; throws with a clear reason otherwise. */
async function callModel(system, contents) {
  if (process.env.ARTICLE_MOCK_FILE) return readFileSync(process.env.ARTICLE_MOCK_FILE, 'utf8');
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is not set (add it as a repository secret)');
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: {
      maxOutputTokens: MAX_TOKENS,
      thinkingConfig: { thinkingLevel: THINKING },
    },
  });

  for (let attempt = 1; ; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body,
    });
    const raw = await res.text();
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`HTTP ${res.status} ${res.headers.get('content-type') || ''}: reply is not JSON: ${JSON.stringify(raw.slice(0, 200))}`);
    }
    if (!res.ok) {
      const msg = `HTTP ${res.status} ${json.error?.status || ''}: ${json.error?.message || raw.slice(0, 300)}`;
      if (TRANSIENT.has(res.status) && attempt < 4) {
        const wait = Math.min(retryDelay(json) ?? 20000 * attempt, 90000);
        console.warn(`  ${msg.slice(0, 200)}; retrying in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      throw new Error(msg);
    }
    if (json.promptFeedback?.blockReason) throw new Error(`prompt blocked (${json.promptFeedback.blockReason})`);
    const cand = json.candidates?.[0];
    if (!cand) throw new Error(`no candidates in reply: ${raw.slice(0, 300)}`);
    if (cand.finishReason === 'MAX_TOKENS') throw new Error(`reply hit maxOutputTokens (${MAX_TOKENS}) before finishing`);
    if (cand.finishReason && cand.finishReason !== 'STOP') throw new Error(`reply stopped early (finishReason ${cand.finishReason})`);
    // Thought parts (if any) are skipped; the article is in the plain text parts.
    const text = (cand.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    if (!text.trim()) throw new Error('empty reply');
    return { text, turn: cand.content };
  }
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
    const reply = await callModel(SYSTEM, contents); // API errors end the run here
    const text = typeof reply === 'string' ? reply : reply.text;
    try {
      return { ...parseReply(text), model: MODEL };
    } catch (e) {
      lastErr = e;
      console.warn(`[${MODEL}] round ${round} rejected: ${e.message}`);
      // The model's turn goes back unchanged (thought signatures included), then the fix request.
      contents.push(typeof reply === 'string' ? { role: 'model', parts: [{ text: reply }] } : { role: 'model', ...reply.turn });
      contents.push({ role: 'user', parts: [{ text: `That reply has problems: ${e.message}. Rewrite the whole article fixing them.\n\n${formatSpec()}` }] });
    }
  }
  throw new Error(`no article passed the checks after ${ROUNDS} rounds: ${lastErr?.message}`);
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

/* ---------- Run ---------- */
const topics = JSON.parse(readFileSync(TOPICS_FILE, 'utf8'));
const posts = readPosts({ includeFuture: true });
const today = new Date().toISOString().slice(0, 10);

if (posts.some((p) => p.date === today && p.generated)) {
  console.log(`an article was already generated today (${today}); nothing to do`);
  output('published', 'false');
  process.exit(0);
}

const topic = pickTopic(topics, posts);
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
  if (topic.fromQueue) {
    const [done] = topics.queue.splice(0, 1);
    topics.used.unshift({ ...done, slug, date: today });
    writeFileSync(TOPICS_FILE, `${JSON.stringify(topics, null, 2)}\n`);
  }
  console.log(`wrote ${file}`);
}
output('published', process.env.DRY_RUN ? 'false' : 'true');
output('slug', slug);
output('title', art.title.replace(/[\r\n]/g, ' '));
