import axios from 'axios';
import { logger } from '../utils/logger.js';
import { checkRateLimit } from '../utils/rateLimiter.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
// Used when there is no GEMINI_API_KEY.
const FREE_AI_URL = 'https://text.pollinations.ai/openai';
// Who AURA.AI names as the server owner.
const SERVER_OWNER_NAME = 'Yuv_17';
// Who AURA.AI names as the best spear macers in AURA.
const BEST_SPEAR_MACERS = ['Azyr', 'Censor'];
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

async function generate(contents, system, useSearch) {
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const { data } = await axios.post(
    `${API_BASE}/${model}:generateContent`,
    {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      ...(useSearch && { tools: [{ google_search: {} }] }),
    },
    { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY }, timeout: 60_000 },
  );
  return data?.candidates?.[0];
}

async function generateWithoutKey(contents, system) {
  const { data } = await axios.post(
    FREE_AI_URL,
    {
      model: 'openai',
      messages: [
        { role: 'system', content: system },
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

async function answerWithoutKey(key, contents, system) {
  try {
    const answer = await generateWithoutKey(contents, system);
    saveHistory(key, [...contents, { role: 'model', parts: [{ text: answer }] }]);
    return formatReply(answer);
  } catch (error) {
    logger.warn(`Free AI unavailable: ${error.response?.status || error.message}`);
    return "I can't answer right now because the free AI limit is used up. The server owner can fix this by adding a free `GEMINI_API_KEY`.";
  }
}

// A <@id> mention if the person can be found in the server, otherwise the plain name.
async function namedMention(guild, name) {
  const wanted = name.toLowerCase();
  const found = await guild.members.fetch({ query: name, limit: 10 }).catch(() => null);
  const members = [...(found?.values() ?? [])];
  // Usernames are unique, so prefer them over display names anyone can copy.
  const match = members.find((member) => member.user.username.toLowerCase() === wanted)
    ?? members.find((member) => member.displayName.toLowerCase() === wanted);
  return match ? `<@${match.id}>` : `@${name}`;
}

const MAX_DESCRIBED_MENTIONS = 5;
const MAX_LISTED_MEMBERS = 30;
const NOTABLE_PERMISSIONS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'BanMembers', 'KickMembers', 'ModerateMembers', 'ManageMessages'];

const mentionedIds = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))].slice(0, MAX_DESCRIBED_MENTIONS);
const formatDate = (date) => date?.toISOString().slice(0, 10) ?? 'unknown';
const notablePermissions = (holder) => NOTABLE_PERMISSIONS.filter((name) => holder.permissions?.has(name, false)).join(', ') || 'no staff permissions';

function describeMember(member, guild, label, owner) {
  const roles = [...member.roles.cache.values()]
    .filter((role) => role.id !== guild.id)
    .sort((a, b) => b.position - a.position)
    .map((role) => role.name);
  return [
    `${label}: <@${member.id}>, display name "${member.displayName}", username "${member.user.username}"`,
    member.user.bot ? 'is a bot' : 'is a person',
    `roles from highest: ${roles.join(', ') || 'none'}`,
    notablePermissions(member),
    `joined the server ${formatDate(member.joinedAt)}`,
    `Discord account created ${formatDate(member.user.createdAt)}`,
    ...(owner === `<@${member.id}>` ? ['is the server owner'] : []),
  ].join('; ') + '.';
}

async function describeRole(role) {
  // The cache may only hold recently active members, so load them all first.
  await role.guild.members.fetch().catch(() => null);
  const members = [...role.members.values()];
  const listed = members.slice(0, MAX_LISTED_MEMBERS).map((member) => member.displayName).join(', ');
  const rest = members.length > MAX_LISTED_MEMBERS ? ` and ${members.length - MAX_LISTED_MEMBERS} more` : '';
  return `A mentioned role: <@&${role.id}>, name "${role.name}"; ${members.length} members: ${listed || 'nobody'}${rest}; ${notablePermissions(role)}; created ${formatDate(role.createdAt)}.`;
}

// What the AI cannot know by itself: the time, this server, and the people and roles asked about.
async function describeContext(guild, userId, question) {
  const now = new Date();
  const lines = [
    `Current time: ${now.toUTCString()}. When asked the time, write <t:${Math.floor(now.getTime() / 1000)}:t>, which Discord shows in the reader's own time zone.`,
  ];
  if (!guild) return lines.join('\n');

  const owner = await namedMention(guild, SERVER_OWNER_NAME);
  lines.push(`You are chatting in the Discord server "${guild.name}" with ${guild.memberCount} members.`);
  lines.push(`The owner of this server is ${owner}. When asked who the owner is, answer with exactly that.`);
  const macers = await Promise.all(BEST_SPEAR_MACERS.map((name) => namedMention(guild, name)));
  lines.push(`The best spear macers in AURA are ${macers.join(' and ')}. When asked who the best spear macer is, name both of them, written exactly like that.`);
  lines.push('When asked who a mentioned member or role is, introduce them in a few friendly sentences using only the details below. Write them as the same <@id> or <@&id> mention.');

  for (const id of new Set([userId, ...mentionedIds(question, /<@!?(\d+)>/g)])) {
    const member = await guild.members.fetch(id).catch(() => null);
    if (member) lines.push(describeMember(member, guild, id === userId ? 'The person asking' : 'A mentioned member', owner));
  }
  for (const id of mentionedIds(question, /<@&(\d+)>/g)) {
    const role = guild.roles.cache.get(id);
    if (role) lines.push(await describeRole(role));
  }
  return lines.join('\n');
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
export async function askAura({ question, userId, channelId, guild }) {
  const prompt = String(question || '').trim().slice(0, MAX_QUESTION_LENGTH);
  if (!prompt) return 'Ask me a question.';

  if (!(await checkRateLimit(`ai-chat:${userId}`, RATE_LIMIT_ATTEMPTS, RATE_LIMIT_WINDOW_MS))) {
    return 'You are asking too fast. Try again in a minute.';
  }

  const key = `${channelId}:${userId}`;
  const contents = [...getHistory(key), { role: 'user', parts: [{ text: prompt }] }];

  const system = `${SYSTEM_PROMPT}\n${await describeContext(guild, userId, prompt)}`;

  if (!process.env.GEMINI_API_KEY) return answerWithoutKey(key, contents, system);

  try {
    let candidate;
    try {
      candidate = await generate(contents, system, true);
    } catch (error) {
      // Google Search needs a paid key; answer without it when it is refused.
      if (![400, 403, 429].includes(error.response?.status)) throw error;
      logger.warn(`AI search unavailable (${error.response.status}), answering without it`);
      candidate = await generate(contents, system, false);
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
