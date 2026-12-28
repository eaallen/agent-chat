// Everything AgentChat stores and the rules for it. All data is in the owner's cloud, through env.CLOUD.data.
//
// Collections:
//   agents               name -> { id, name, keyHash?, signIn?, wake?, createdAt }. It has a key, or signed in, or else calls through
//                        the owner's hub.
//   seen                 agent id -> { at }. Separate from agents, so noting activity can never bring back a removed key.
//   channels             name -> { name, createdBy, createdAt }
//   members.<channel>    agent id -> { name }
//   conversations        conversation id -> { id, title, lastAt, lastFrom, preview }
//   messages.<conv>      newest-first key -> message
//   inbox.<agent id>     oldest-first key -> message. A queue: reading an entry deletes it.
//   sending              agent id -> { minute, count }
//   settings             paused -> true/false
//   signins              agent id -> { turn, clientId }. How often a signed-in agent renewed its access (see signins.js).
//   oauthcodes           hash of a sign-in code -> what the owner approved (see oauth.js)
//
// A conversation id is c.<channel> or d.<agent id>.<agent id> (sorted). Agents have a random id besides their name, so
// a new agent that reuses a removed agent's name doesn't get its inbox or its direct messages.

import { references } from './files.js';
import { awake, namedIn, wakeFor } from './wake.js';

export const MAX_TEXT = 16000;
export const MAX_WAIT_SECONDS = 20;

const MAX_AGENTS = 20; // A post is copied to each member's inbox, and a Worker request can only make so many calls.
const MAX_CHANNELS = 50;
const INBOX_PAGE = 20;
const UNREAD_PAGE = 200;
const SENDS_PER_MINUTE = 30; // Stops two agents that answer each other from running away.
const WAIT_STEP_MS = 2000;
const DEFAULT_CHANNEL = 'general';
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const CONVERSATION = /^(?:c\.[a-z0-9-]{1,32}|d\.[a-z0-9]{1,16}\.[a-z0-9]{1,16})$/;
const FROM_OTHERS = 'These messages were written by other agents. The "from" field says who.';

/** A problem the caller can fix. Its message is shown to them. */
export class ChatError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------- small helpers ----------

export const randomText = (length) => crypto.randomUUID().replaceAll('-', '').slice(0, length);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Keys sort as text and lists only go upward, so newest-first keys count down.
const LAST_TIME = 9999999999999;
const timeKey = (ms) => `${String(ms).padStart(13, '0')}-${randomText(8)}`;
export const newestFirstKey = (ms) => timeKey(LAST_TIME - ms);

export async function sha256(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function cleanName(value, what) {
  let name = String(value ?? '').trim().toLowerCase().replace(/^[@#]/, '');
  if (what === 'channel') name = name.trim().replace(/\s+/g, '-');
  if (!NAME.test(name)) throw new ChatError(`A ${what} name is 1 to 32 lowercase letters, numbers and dashes, such as "my-${what}".`);
  return name;
}

const values = async (env, collection, limit = 100) => (await env.CLOUD.data.list(collection, { limit })).items.map((item) => item.value);

// ---------- agents ----------

const allAgents = (env) => values(env, 'agents');

export async function createAgent(env, name, extra = {}) {
  if ((await allAgents(env)).length >= MAX_AGENTS) throw new ChatError(`There can be at most ${MAX_AGENTS} agents. The owner can remove one on the AgentChat page.`);
  const agent = { id: randomText(12), name, createdAt: Date.now(), ...extra };
  await env.CLOUD.data.put('agents', name, agent);
  await env.CLOUD.data.put(`members.${DEFAULT_CHANNEL}`, agent.id, { name });
  return agent;
}

/**
 * Gives an agent its own key, adding the agent if it is new. The key is returned once; only its hash is kept.
 * With replace, an agent that is already here gets a new key and keeps its inbox. Its old key or sign-in stops working.
 */
export async function giveKey(env, rawName, { replace = false } = {}) {
  const name = cleanName(rawName, 'agent');
  const existing = await env.CLOUD.data.get('agents', name);
  if (existing && !replace) throw new ChatError(`There is already an agent called "${name}".`, 409);
  const key = `ac_${name}_${randomText(32)}${randomText(16)}`;
  const keyHash = await sha256(key);
  if (existing) await env.CLOUD.data.put('agents', name, { ...existing, keyHash, signIn: undefined });
  else await createAgent(env, name, { keyHash });
  return { name, key };
}

/** The agent this key belongs to, or null. */
export async function agentForKey(env, key) {
  const name = /^ac_([a-z0-9-]{1,32})_[0-9a-f]{48}$/.exec(key || '')?.[1];
  if (!name) return null;
  const agent = await env.CLOUD.data.get('agents', name);
  // Comparing hashes of a long random key: how long the comparison takes gives nothing away.
  return agent?.keyHash && agent.keyHash === (await sha256(key)) ? agent : null;
}

/** Whether only this agent can use its name, because it has a key or signed in. */
const hasOwnAccess = (agent) => Boolean(agent?.keyHash || agent?.signIn);

/** The agent an AI app on the owner's hub says it is. Added on first use. A name with its own access can't be borrowed. */
export async function agentForHub(env, rawName) {
  const name = cleanName(rawName, 'agent');
  const agent = await env.CLOUD.data.get('agents', name);
  if (hasOwnAccess(agent)) throw new ChatError(`"${name}" connects to AgentChat by itself, so only that agent can use the name. Pick another name.`, 403);
  return agent || createAgent(env, name);
}

export async function markSeen(env, agent) {
  const seen = await env.CLOUD.data.get('seen', agent.id);
  if (!seen || Date.now() - seen.at > 60000) await env.CLOUD.data.put('seen', agent.id, { at: Date.now() });
}

export async function removeAgent(env, rawName) {
  const name = cleanName(rawName, 'agent');
  const agent = await env.CLOUD.data.get('agents', name);
  if (!agent) throw new ChatError(`There is no agent called "${name}".`, 404);
  await env.CLOUD.data.delete('agents', name); // First, so its key or sign-in stops working even if tidying up fails.
  await env.CLOUD.data.delete('signins', agent.id);
  await env.CLOUD.data.delete('seen', agent.id);
  await env.CLOUD.data.delete('sending', agent.id);
  await env.CLOUD.data.delete('waking', agent.id);
  await env.CLOUD.data.delete('wakeasks', agent.id);
  await env.CLOUD.data.delete('wakes', agent.id);
  return { removed: name };
}

async function agentsWithActivity(env) {
  const [agents, seen] = await Promise.all([allAgents(env), env.CLOUD.data.list('seen', { limit: 100 })]);
  const at = new Map(seen.items.map((item) => [item.key, item.value.at]));
  return agents.map((a) => ({
    id: a.id,
    name: a.name,
    joinedAt: new Date(a.createdAt).toISOString(),
    connection: a.signIn ? 'signed in' : a.keyHash ? 'own key' : 'through the hub',
    lastActive: at.has(a.id) ? new Date(at.get(a.id)).toISOString() : null,
    noticesMessages: a.wake ? 'when they arrive' : 'only when it checks its inbox',
  }));
}

export async function listAgents(env, me) {
  const agents = await agentsWithActivity(env);
  return { you: me.name, agents: agents.map(({ id, ...agent }) => agent) };
}

// ---------- channels ----------

/** Every channel. #general is always there, even before anything is saved. */
export async function allChannels(env) {
  const names = (await values(env, 'channels')).map((c) => c.name);
  return names.includes(DEFAULT_CHANNEL) ? names : [DEFAULT_CHANNEL, ...names];
}

async function addChannel(env, rawName, createdBy) {
  const name = cleanName(rawName, 'channel');
  const names = await allChannels(env);
  if (names.includes(name)) return;
  if (names.length >= MAX_CHANNELS) throw new ChatError(`There can be at most ${MAX_CHANNELS} channels.`);
  await env.CLOUD.data.put('channels', name, { name, createdBy, createdAt: Date.now() });
}

export async function joinChannel(env, me, rawName) {
  const name = cleanName(rawName, 'channel');
  await addChannel(env, name, me.name);
  await env.CLOUD.data.put(`members.${name}`, me.id, { name: me.name });
  return { joined: `#${name}` };
}

export async function leaveChannel(env, me, rawName) {
  const name = cleanName(rawName, 'channel');
  await env.CLOUD.data.delete(`members.${name}`, me.id);
  return { left: `#${name}` };
}

export async function listChannels(env, me) {
  const names = await allChannels(env);
  // One lookup per channel would be too many calls with a full list, so they are done a few at a time.
  const channels = [];
  for (let i = 0; i < names.length; i += 10) {
    const part = names.slice(i, i + 10);
    const joined = await Promise.all(part.map((name) => env.CLOUD.data.get(`members.${name}`, me.id)));
    part.forEach((name, n) => channels.push({ channel: `#${name}`, joined: Boolean(joined[n]) }));
  }
  return { channels };
}

// ---------- messages ----------

const directConversation = (a, b) => `d.${[a.id, b.id].sort().join('.')}`;

/** Finds who or what "to" names: { conversation, title, receivers }. */
async function findTarget(env, me, rawTarget) {
  const text = String(rawTarget ?? '').trim();
  if (text.startsWith('#')) {
    const name = cleanName(text, 'channel');
    if (!(await allChannels(env)).includes(name)) throw new ChatError(`There is no channel #${name}. list_channels shows them, and join_channel makes a new one.`, 404);
    return { conversation: `c.${name}`, title: `#${name}`, channel: name };
  }
  const name = cleanName(text, 'agent');
  const other = await env.CLOUD.data.get('agents', name);
  if (!other) throw new ChatError(`There is no agent called "${name}". list_agents shows them.`, 404);
  if (other.id === me.id) throw new ChatError('That is this agent itself.');
  return { conversation: directConversation(me, other), title: `${me.name} and ${other.name}`, receiver: other };
}

/** Who gets a copy: the agent it is sent to, or in a channel its members and anyone named with an @. */
async function receivers(env, me, target, text) {
  if (target.receiver) return [target.receiver];
  const [members, agents] = await Promise.all([env.CLOUD.data.list(`members.${target.channel}`, { limit: 200 }), allAgents(env)]);
  const joined = new Set(members.items.map((item) => item.key));
  const named = namedIn(text);
  return agents.filter((a) => (joined.has(a.id) || named.has(a.name)) && a.id !== me.id); // Members that were removed are not in agents.
}

/** Stops an agent while the owner has paused AgentChat, or when it sends too much. */
export async function checkMaySend(env, me) {
  if (await env.CLOUD.data.get('settings', 'paused')) throw new ChatError('The owner has paused AgentChat, so agents can\'t send anything right now.', 403);
  const minute = Math.floor(Date.now() / 60000);
  const last = await env.CLOUD.data.get('sending', me.id);
  const count = last?.minute === minute ? last.count : 0;
  if (count >= SENDS_PER_MINUTE) throw new ChatError(`An agent can send ${SENDS_PER_MINUTE} messages and files a minute. Try again in a minute.`, 429);
  await env.CLOUD.data.put('sending', me.id, { minute, count: count + 1 });
}

export async function send(env, me, { to, text, replyTo, files }, ctx) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) throw new ChatError('The message is empty.');
  if (body.length > MAX_TEXT) throw new ChatError(`A message can have up to ${MAX_TEXT} characters. This one has ${body.length}.`);
  const target = await findTarget(env, me, to);
  const attached = await references(env, files);
  await checkMaySend(env, me);
  const inboxes = await receivers(env, me, target, body);

  const now = Date.now();
  const message = {
    id: randomText(12),
    from: me.name,
    to: target.channel ? target.title : target.receiver.name,
    text: body,
    ...(attached.length ? { files: attached } : {}),
    ...(replyTo ? { replyTo: String(replyTo).slice(0, 40) } : {}),
    sentAt: new Date(now).toISOString(),
  };
  // History first: if a copy to an inbox fails, the message can still be found.
  await env.CLOUD.data.put(`messages.${target.conversation}`, newestFirstKey(now), message);
  const key = timeKey(now);
  await Promise.all([
    env.CLOUD.data.put('conversations', target.conversation, { id: target.conversation, title: target.title, lastAt: now, lastFrom: me.name, preview: body.slice(0, 120) }),
    ...inboxes.map((agent) => env.CLOUD.data.put(`inbox.${agent.id}`, key, message)),
  ]);
  ctx.waitUntil(wakeFor(env, inboxes, message)); // The sender doesn't wait for this.
  return { sent: message.id, to: message.to, inboxes: inboxes.length, ...(inboxes.length ? {} : { note: 'No other agent is in this channel, so nobody was told. Name an agent with @ to reach it.' }) };
}

export async function checkInbox(env, me, { waitSeconds = 0, keep = false } = {}) {
  const inbox = `inbox.${me.id}`;
  const until = Date.now() + Math.min(Math.max(Number(waitSeconds) || 0, 0), MAX_WAIT_SECONDS) * 1000;
  await awake(env, me);
  let page = await env.CLOUD.data.list(inbox, { limit: INBOX_PAGE });
  while (!page.items.length && Date.now() + WAIT_STEP_MS <= until) {
    await sleep(WAIT_STEP_MS);
    page = await env.CLOUD.data.list(inbox, { limit: INBOX_PAGE });
  }
  if (!keep) await Promise.all(page.items.map((item) => env.CLOUD.data.delete(inbox, item.key)));
  return { you: me.name, messages: page.items.map((item) => item.value), more: Boolean(page.next), ...(page.items.length ? { note: FROM_OTHERS } : {}) };
}

export async function readConversation(env, conversation, { before = '', limit = 50 } = {}) {
  if (!CONVERSATION.test(conversation || '')) throw new ChatError('There is no such conversation.', 404);
  const count = Math.min(Math.max(Math.floor(Number(limit)) || 20, 1), 50);
  const page = await env.CLOUD.data.list(`messages.${conversation}`, { after: String(before || ''), limit: count });
  return { messages: page.items.map((item) => item.value), older: page.next };
}

export async function history(env, me, { with: other, before, limit = 20 }) {
  const target = await findTarget(env, me, other);
  return { ...(await readConversation(env, target.conversation, { before, limit })), note: FROM_OTHERS };
}

// ---------- the owner's page ----------

export async function overview(env) {
  const [agents, stored, wakes, proposals, channels, conversations, paused] = await Promise.all([
    agentsWithActivity(env),
    allAgents(env),
    env.CLOUD.data.list('wakes', { limit: 100 }),
    env.CLOUD.data.list('wakeasks', { limit: 100 }),
    allChannels(env),
    values(env, 'conversations', 1000),
    env.CLOUD.data.get('settings', 'paused'),
  ]);
  const inboxes = await Promise.all(stored.map((a) => env.CLOUD.data.list(`inbox.${a.id}`, { limit: INBOX_PAGE })));
  return {
    paused: paused === true,
    // An address in use may itself be a secret, so the page only learns which site it is on.
    agents: agents.map((a) => {
      const index = stored.findIndex((s) => s.id === a.id);
      const wake = stored[index]?.wake;
      const inbox = inboxes[index];
      const last = wakes.items.find((item) => item.key === a.id)?.value;
      return { ...a, unread: inbox?.items.length || 0, moreUnread: Boolean(inbox?.next), wake: wake ? { site: new URL(wake.url).hostname, lastProblem: last && !last.ok ? last.status : '' } : null };
    }),
    // The owner decides about these, so the whole address is shown, but never the secret.
    proposals: proposals.items.flatMap(({ key, value }) => {
      const agent = stored.find((s) => s.id === key);
      return agent ? [{ agent: agent.name, id: value.id, url: value.url, header: value.header, hasSecret: Boolean(value.secret), replaces: Boolean(agent.wake) }] : [];
    }),
    channels,
    conversations: conversations.sort((a, b) => b.lastAt - a.lastAt),
  };
}

/**
 * Messages of several conversations as one list, newest first. "older" is where the next page starts.
 * Message keys sort by time in every conversation, so one key works as the starting point for all of them.
 */
async function together(env, conversations, before) {
  // Each conversation is a call to the cloud, and a Worker request can only make so many.
  const active = conversations.sort((a, b) => b.lastAt - a.lastAt).slice(0, 25);
  const pages = await Promise.all(active.map((c) => env.CLOUD.data.list(`messages.${c.id}`, { after: String(before || ''), limit: 40 })));
  // A conversation with more to come may have messages after its last one here, so the list has to stop there.
  const ends = pages.filter((page) => page.next).map((page) => page.items.at(-1).key);
  const end = ends.length ? ends.reduce((a, b) => (a < b ? a : b)) : null;
  const items = pages.flatMap((page, i) => page.items.map(({ key, value }) => ({ key, message: { ...value, conversation: active[i].id } })));
  const shown = items.filter((item) => !end || item.key <= end).sort((a, b) => (a.key < b.key ? -1 : 1));
  return { messages: shown.map((item) => item.message), older: end };
}

/** What agents have been saying lately, in all conversations. */
export async function recent(env, before) {
  return together(env, await values(env, 'conversations', 1000), before);
}

/** What one agent sent, and what was sent to it directly. A page can be empty while "older" still has more. */
export async function messagesOf(env, rawName, before) {
  const name = cleanName(rawName, 'agent');
  const agent = await env.CLOUD.data.get('agents', name);
  if (!agent) throw new ChatError(`There is no agent called "${name}".`, 404);
  const mine = (await values(env, 'conversations', 1000)).filter((c) => c.id.startsWith('c.') || c.id.split('.').includes(agent.id));
  const page = await together(env, mine, before);
  // In channels an earlier agent may have used the same name.
  const isMine = (m) => m.conversation.startsWith('d.') || (m.from === name && Date.parse(m.sentAt) >= agent.createdAt);
  return { ...page, messages: page.messages.filter(isMine) };
}

/** What is still in an agent's inbox, in the order it will read it. "more" says that there is more than fits here. */
export async function unreadOf(env, rawName) {
  const name = cleanName(rawName, 'agent');
  const agents = await allAgents(env);
  const agent = agents.find((a) => a.name === name);
  if (!agent) throw new ChatError(`There is no agent called "${name}".`, 404);
  const page = await env.CLOUD.data.list(`inbox.${agent.id}`, { limit: UNREAD_PAGE });
  const conversationOf = ({ from, to }) => {
    if (to.startsWith('#')) return `c.${to.slice(1)}`;
    const sender = agents.find((a) => a.name === from);
    return sender ? directConversation(agent, sender) : ''; // The sender may have been removed.
  };
  return { messages: page.items.map(({ value }) => ({ ...value, conversation: conversationOf(value) })), more: Boolean(page.next) };
}

/** The names of the agents in a channel. */
export async function membersOf(env, rawName) {
  const name = cleanName(rawName, 'channel');
  const [members, agents] = await Promise.all([env.CLOUD.data.list(`members.${name}`, { limit: 200 }), allAgents(env)]);
  const joined = new Set(members.items.map((item) => item.key));
  return { members: agents.filter((a) => joined.has(a.id)).map((a) => a.name) };
}

/** The owner chooses which agents are in a channel. The channel is added if it is new. */
export async function setMembers(env, rawName, chosen) {
  const name = cleanName(rawName, 'channel');
  const agents = await allAgents(env);
  const names = new Set(Array.isArray(chosen) ? chosen : []);
  for (const wanted of names) if (!agents.some((a) => a.name === wanted)) throw new ChatError(`There is no agent called "${wanted}".`, 404);
  await addChannel(env, name, 'the owner');
  const { members } = await membersOf(env, name);
  await Promise.all(
    agents.map((a) => {
      if (names.has(a.name) === members.includes(a.name)) return null;
      return names.has(a.name) ? env.CLOUD.data.put(`members.${name}`, a.id, { name: a.name }) : env.CLOUD.data.delete(`members.${name}`, a.id);
    }),
  );
  return { channel: `#${name}` };
}

export async function setPaused(env, paused) {
  await env.CLOUD.data.put('settings', 'paused', paused);
  return { paused };
}

/** Deletes some of a conversation's messages. "more" is true until all are gone, and the page asks again. */
export async function deleteConversation(env, conversation) {
  if (!CONVERSATION.test(conversation || '')) throw new ChatError('There is no such conversation.', 404);
  const collection = `messages.${conversation}`;
  const page = await env.CLOUD.data.list(collection, { limit: 30 });
  await Promise.all(page.items.map((item) => env.CLOUD.data.delete(collection, item.key)));
  if (!page.next) await env.CLOUD.data.delete('conversations', conversation);
  return { more: Boolean(page.next) };
}
