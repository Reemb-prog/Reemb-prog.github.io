// One Gemini call (Google AI Studio, free tier), shared by the article writer and the topic sync.
import { readFileSync } from 'node:fs';

export const MODEL = process.env.ARTICLE_MODEL || 'gemini-3.8-flash';
const THINKING = process.env.ARTICLE_THINKING || 'high';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
// Covers thinking plus the reply (~1500 words is ~3000 tokens), with room to spare.
const MAX_TOKENS = 32768;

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
export async function callModel(system, contents, mockFile) {
  if (mockFile) return { text: readFileSync(mockFile, 'utf8') };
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
