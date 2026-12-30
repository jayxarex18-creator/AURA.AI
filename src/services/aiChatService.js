import axios from 'axios';
import { logger } from '../utils/logger.js';
import { checkRateLimit } from '../utils/rateLimiter.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
// Used when there is no GEMINI_API_KEY. Neither needs a key.
const FREE_AI_URL = 'https://text.pollinations.ai/openai';
const WIKIPEDIA_URL = 'https://en.wikipedia.org/w/api.php';
const MAX_QUESTION_LENGTH = 2000;
const MAX_REPLY_LENGTH = 2000;
const HISTORY_TURNS = 4;
const HISTORY_TTL_MS = 15 * 60 * 1000;
const MAX_HISTORIES = 1000;
const RATE_LIMIT_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

const SYSTEM_PROMPT = [
  'You are AURA.AI, a helpful assistant in a Discord server. Answer any question directly and accurately.',
  'Keep answers under 1200 characters unless the question needs more. Use Discord markdown, no tables.',
  'If you are not sure or your information may be out of date, say so.',
].join(' ');

// Short per-user, per-channel memory so follow-up questions make sense.
const histories = new Map();

function getHistory(key) {
  const entry = histories.get(key);
  if (!entry || Date.now() - entry.updatedAt > HISTORY_TTL_MS) return [];
  return entry.turns;
}

function saveHistory(key, turns) {
  histories.delete(key);
  histories.set(key, { turns: turns.slice(-HISTORY_TURNS * 2), updatedAt: Date.now() });
  if (histories.size > MAX_HISTORIES) histories.delete(histories.keys().next().value);
}

async function generate(contents, useSearch) {
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const { data } = await axios.post(
    `${API_BASE}/${model}:generateContent`,
    {
      systemInstruction: { parts: [{ text: `${SYSTEM_PROMPT} Today is ${new Date().toDateString()}.` }] },
      contents,
      ...(useSearch && { tools: [{ google_search: {} }] }),
    },
    { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY }, timeout: 60_000 },
  );
  return data?.candidates?.[0];
}

async function generateWithoutKey(contents) {
  const { data } = await axios.post(
    FREE_AI_URL,
    {
      model: 'openai',
      messages: [
        { role: 'system', content: `${SYSTEM_PROMPT} Today is ${new Date().toDateString()}.` },
        ...contents.map(({ role, parts }) => ({
          role: role === 'model' ? 'assistant' : role,
          content: parts.map((part) => part.text).join(''),
        })),
      ],
    },
    { timeout: 45_000 },
  );
  const answer = data?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error('empty answer');
  return answer;
}

// The free AI has a small daily limit; after that, look the question up instead.
async function searchWikipedia(question) {
  // "Who is X?" ranks better as just "X".
  const topic = question.replace(/^(who|what|where)('s| is| are| was| were)\s+((a|an|the)\s+)?/i, '').replace(/\?+$/, '');
  const { data } = await axios.get(WIKIPEDIA_URL, {
    params: {
      action: 'query', format: 'json', generator: 'search', gsrsearch: topic.slice(0, 300), gsrlimit: 1,
      prop: 'extracts|info', exintro: 1, explaintext: 1, inprop: 'url',
    },
    headers: { 'User-Agent': 'AURA.AI-Discord-bot (https://github.com/jayxarex18-creator/AURA.AI)' },
    timeout: 15_000,
  });
  const page = Object.values(data?.query?.pages || {})[0];
  if (!page?.extract) return "I couldn't find anything on that. Try asking with different words.";
  const summary = page.extract.length > 900 ? `${page.extract.slice(0, 900)}…` : page.extract;
  return `**${page.title}** (from Wikipedia)\n${summary}\n-# <${page.fullurl}>`;
}

async function answerWithoutKey(key, contents) {
  try {
    const answer = await generateWithoutKey(contents);
    saveHistory(key, [...contents, { role: 'model', parts: [{ text: answer }] }]);
    return formatReply(answer);
  } catch (error) {
    logger.warn(`Free AI unavailable (${error.response?.status || error.message}), searching Wikipedia`);
  }

  try {
    return await searchWikipedia(contents.at(-1).parts[0].text);
  } catch (error) {
    logger.error(`Wikipedia search failed: ${error.message}`);
    return "I couldn't get an answer just now. Try again shortly.";
  }
}

export function formatReply(text, groundingChunks = []) {
  const links = groundingChunks
    .filter((chunk) => chunk.web?.uri)
    .slice(0, 3)
    .map((chunk) => `[${(chunk.web.title || 'source').replace(/[[\]]/g, '')}](<${chunk.web.uri}>)`);

  // Drop sources that would squeeze the answer below half the message.
  let sources = '';
  for (const link of links) {
    const next = sources ? `${sources} · ${link}` : `\n-# Sources: ${link}`;
    if (next.length > MAX_REPLY_LENGTH / 2) break;
    sources = next;
  }

  const room = MAX_REPLY_LENGTH - sources.length;
  const body = text.length > room ? `${text.slice(0, room - 1)}…` : text;
  return body + sources;
}

/** Returns the message to send back. Never throws. */
export async function askAura({ question, userId, channelId }) {
  const prompt = String(question || '').trim().slice(0, MAX_QUESTION_LENGTH);
  if (!prompt) return 'Ask me a question.';

  if (!(await checkRateLimit(`ai-chat:${userId}`, RATE_LIMIT_ATTEMPTS, RATE_LIMIT_WINDOW_MS))) {
    return 'You are asking too fast. Try again in a minute.';
  }

  const key = `${channelId}:${userId}`;
  const contents = [...getHistory(key), { role: 'user', parts: [{ text: prompt }] }];

  if (!process.env.GEMINI_API_KEY) return answerWithoutKey(key, contents);

  try {
    let candidate;
    try {
      candidate = await generate(contents, true);
    } catch (error) {
      // Google Search needs a paid key; answer without it when it is refused.
      if (![400, 403, 429].includes(error.response?.status)) throw error;
      logger.warn(`AI search unavailable (${error.response.status}), answering without it`);
      candidate = await generate(contents, false);
    }

    const answer = (candidate?.content?.parts || [])
      .filter((part) => !part.thought)
      .map((part) => part.text || '')
      .join('')
      .trim();
    if (!answer) return "I can't answer that one. Try asking it differently.";

    saveHistory(key, [...contents, { role: 'model', parts: [{ text: answer }] }]);
    return formatReply(answer, candidate.groundingMetadata?.groundingChunks);
  } catch (error) {
    const status = error.response?.status;
    logger.error(`AI chat request failed (${status || error.code}): ${error.response?.data?.error?.message || error.message}`);
    return status === 429
      ? 'The AI has hit its usage limit. Try again later.'
      : "I couldn't reach the AI just now. Try again shortly.";
  }
}
