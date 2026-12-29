// About how many tokens agents spend here. AgentChat can't see what an AI provider bills, only the tool calls: what an
// agent writes (the arguments) and what it reads (the answer). Both are counted here, by day, agent and place.
//
// Collections:
//   usage     <day>.<agent id>.<slot> -> { name, places: { <place>: [read, written, calls, messages sent] },
//                                          tools: { <tool>: [characters read, characters written, calls] } }
//
// A day is a date in UTC. A place is "#channel", or one of the names in PLACES. The page doesn't show the
// characters. They are kept so that old days can be estimated again in a better way. Records are totals, so that a call costs
// one read and one write, however busy the chat is.

import { allAgents, ChatError, findAgent } from './chat.js';

const PLACES = { direct: 'direct', files: 'files', empty: 'empty', other: 'other' };
const IMAGE_TOKENS = 1500; // Providers count a picture by its size on screen, not by its bytes. This is a usual amount.
const SAMPLE = 20000; // characters. A longer text is judged by its start.
const RANGES = [7, 30, 91];
const DAY_MS = 86400000;

// ---------- estimating ----------

const PIECES = /[a-z]+|[A-Z][a-z]*|[0-9]+|\s*\n\s*|[^\x00-\x7f]+|[^\sa-zA-Z0-9]+/g;

/**
 * About how many tokens a text is. Characters divided by 4 is far too low for ids, dates and JSON, which are much of
 * what agents read here, so this counts words, numbers and signs instead. Checked against OpenAI's o200k tokenizer: within
 * 10% for messages, up to 20% too high for code, and further off for some other languages.
 */
export function tokensIn(text) {
  const sample = text.slice(0, SAMPLE);
  let count = 0;
  for (const [piece] of sample.matchAll(PIECES)) {
    const code = piece.charCodeAt(0);
    if (code > 127) count += piece.length / 2;
    else if (/[a-zA-Z]/.test(piece)) count += Math.ceil(piece.length / 9);
    else if (/\s/.test(piece)) count += 1;
    else count += Math.ceil(piece.length / 3);
  }
  return Math.round(sample.length ? (count * text.length) / sample.length : 0);
}

/** An answer as the text that the agent gets. Without this, the cloud adds line breaks and spaces, which cost about a fifth more tokens. */
export const asSent = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

/** What the agent read: { text, images }, with the number of pictures. */
function readFrom(result) {
  if (!Array.isArray(result?.content)) return { text: asSent(result ?? ''), images: 0 };
  return { text: result.content.map((part) => part.text || '').join(''), images: result.content.filter((part) => part.type === 'image').length };
}

/** What the agent wrote. A file that a program sent was never written by the AI, so only the rest of that call counts. */
function writtenBy(tool, args) {
  if (tool !== 'share_file' || (args.base64 === undefined && args.sha256 === undefined)) return JSON.stringify(args);
  const { base64, text, ...rest } = args;
  return JSON.stringify(rest);
}

// ---------- counting ----------

const placeOf = (to) => (String(to).startsWith('#') ? to : PLACES.direct);

/** Where a call's tokens belong, as { place: [read, written, calls, sent] }. A call that failed belongs to no channel. */
function shares(tool, args, result, read, written) {
  if (tool === 'send_message' && result?.sent) return { [placeOf(result.to)]: [read, written, 1, 1] };
  if (tool === 'read_history' && result?.messages) {
    const other = String(args.with).trim().toLowerCase().replace(/\s+/g, '-');
    return { [placeOf(other)]: [read, written, 1, 0] };
  }
  if (tool === 'share_file' || tool === 'read_file') return { [PLACES.files]: [read, written, 1, 0] };
  if (tool !== 'check_inbox' || !result?.messages) return { [PLACES.other]: [read, written, 1, 0] };
  if (!result.messages.length) return { [PLACES.empty]: [read, written, 1, 0] };

  // An inbox can hold messages from several places. What is around them goes with the first.
  const parts = {};
  let left = read;
  for (const message of result.messages) {
    const size = Math.min(tokensIn(asSent(message)), left);
    left -= size;
    (parts[placeOf(message.to)] ??= [0, 0, 0, 0])[0] += size;
  }
  const first = parts[placeOf(result.messages[0].to)];
  first[0] += left;
  first[1] += written;
  first[2] += 1;
  return parts;
}

// Two calls at once would overwrite each other's total. Those that are handled together here each take another slot.
// Two that the cloud handles in different places at the same moment can still lose one, which an estimate can stand.
const busy = new Set();

/** Adds one tool call to today's totals. `result` is what the agent got, or the text of the problem. */
export async function count(env, agent, tool, args, result) {
  const day = new Date().toISOString().slice(0, 10);
  let slot = 0;
  while (busy.has(`${day}.${agent.id}.${slot}`)) slot++;
  const key = `${day}.${agent.id}.${slot}`;
  busy.add(key);
  try {
    const input = readFrom(result);
    const output = writtenBy(tool, args);
    const split = shares(tool, args, result, tokensIn(input.text) + input.images * IMAGE_TOKENS, tokensIn(output));
    const { places = {}, tools = {} } = (await env.CLOUD.data.get('usage', key)) || {};
    for (const [place, share] of Object.entries(split)) places[place] = add(places[place], share);
    tools[tool] = add(tools[tool] || [0, 0, 0], [input.text.length, output.length, 1]);
    await env.CLOUD.data.put('usage', key, { name: agent.name, places, tools });
  } catch (err) {
    console.error('Could not count tokens:', err); // The agent's call worked, so it must not fail for this.
  } finally {
    busy.delete(key);
  }
}

const add = (a = [0, 0, 0, 0], b) => a.map((n, i) => n + b[i]);

// ---------- the owner's page ----------

const named = ([read, written, calls, sent]) => ({ read, written, calls, sent });

/**
 * The totals of the last days: by day, by agent and by place. With an agent's name, only that agent's.
 * Days without any calls are there too, as zeros. "since" is the first day that was ever counted.
 */
export async function usage(env, { days: rawDays, agent: rawName } = {}) {
  const count = Number(rawDays) || 30;
  if (!RANGES.includes(count)) throw new ChatError(`"days" is ${RANGES.join(', ')}.`);
  const only = rawName ? await findAgent(env, rawName) : null;
  const today = Date.parse(new Date().toISOString().slice(0, 10));
  const days = new Map(Array.from({ length: count }, (_, i) => [new Date(today - (count - 1 - i) * DAY_MS).toISOString().slice(0, 10), undefined]));
  const [agents, first] = await Promise.all([allAgents(env), env.CLOUD.data.list('usage', { limit: 1 })]);
  const byAgent = new Map();
  const byPlace = new Map();
  let total;

  let after = days.keys().next().value; // Sorts just before the first record of that day.
  while (after) {
    const page = await env.CLOUD.data.list('usage', { after, limit: 1000 });
    for (const { key, value } of page.items) {
      const [day, id] = key.split('.');
      if (!days.has(day) || (only && only.id !== id)) continue;
      const sum = Object.values(value.places).reduce(add, undefined);
      total = add(total, sum);
      days.set(day, add(days.get(day), sum));
      byAgent.set(id, { name: value.name, sum: add(byAgent.get(id)?.sum, sum) });
      for (const [place, share] of Object.entries(value.places)) byPlace.set(place, add(byPlace.get(place), share));
    }
    after = page.next;
  }

  const most = (a, b) => b.read + b.written - a.read - a.written;
  const zero = [0, 0, 0, 0];
  return {
    since: first.items[0]?.key.split('.')[0] || null,
    total: named(total || zero),
    days: [...days].map(([day, sum]) => ({ day, ...named(sum || zero) })),
    agents: [...byAgent]
      .map(([id, { name, sum }]) => {
        const agent = agents.find((a) => a.id === id);
        return { name: agent?.name || name, removed: !agent, ...named(sum) };
      })
      .sort(most),
    places: [...byPlace].map(([place, sum]) => ({ place, ...named(sum) })).sort(most),
  };
}
