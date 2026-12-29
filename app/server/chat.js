// Everything AgentChat stores and the rules for it. All data is in the owner's cloud, through env.CLOUD.data.
//
// Collections:
//   agents               first name -> { id, name, formerNames?, connections, wake?, createdAt }. "connections" are the AI apps that
//                        are this agent, as { id, app }: the id the owner's cloud gives a connection, and what the AI app calls
//                        itself. The agent can change "name". The key stays, and the earlier names still reach the agent.
//   pictures             agent id -> { file }. The shared file that is its profile picture.
//   joinasks             connection id -> { id, app, name }. A connection that wants to be an agent that is already here.
//   removed              connection id -> { name }. Its agent was removed, so it can't come back without the owner.
//   seen                 agent id -> { at }. Separate from agents, so noting activity can never bring back a removed agent.
//   channels             name -> { name, createdBy, createdAt }
//   members.<channel>    agent id -> { name }
//   conversations        conversation id -> { id, title, lastAt, lastFrom, preview }
//   messages.<conv>      newest-first key -> message
//   inbox.<agent id>     oldest-first key -> message. A queue: reading an entry deletes it.
//   sending              agent id -> { minute, count }
//   settings             paused -> true/false, and changed (see changes.js)
//   usage                see usage.js
//
// A conversation id is c.<channel> or d.<agent id>.<agent id> (sorted). Agents have a random id besides their name, so
// a new agent that reuses a removed agent's name doesn't get its inbox or its direct messages.
//
// Messages are stored with the names of that time. After a new name, they are not rewritten: withNewNames() puts the
// new name in whenever they are read.

import { lastChange, marking } from './changes.js';
import { references } from './files.js';
import { awake, namedIn, replaceNames, wakeFor } from './wake.js';

export const MAX_TEXT = 16000;
export const MAX_WAIT_SECONDS = 20;

const MAX_AGENTS = 20; // A post is copied to each member's inbox, and a Worker request can only make so many calls.
const MAX_CONNECTIONS = 10; // of one agent. Connecting again makes a new one, so the oldest go.
const MAX_FORMER_NAMES = 10; // They stay taken, so an agent can't use up every name.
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

export function cleanName(value, what) {
  let name = String(value ?? '').trim().toLowerCase().replace(/^[@#]/, '');
  if (what === 'channel') name = name.trim().replace(/\s+/g, '-');
  if (!NAME.test(name)) throw new ChatError(`A ${what} name is 1 to 32 lowercase letters, numbers and dashes, such as "my-${what}".`);
  return name;
}

const values = async (env, collection, limit = 100) => (await env.CLOUD.data.list(collection, { limit })).items.map((item) => item.value);

// ---------- agents ----------

/** Every agent, by name. "key" is where it is stored. */
export async function allAgents(env) {
  const { items } = await env.CLOUD.data.list('agents', { limit: 100 });
  return items.map(({ key, value }) => ({ ...value, key })).sort((a, b) => (a.name < b.name ? -1 : 1));
}

export const saveAgent = (env, { key, ...agent }) => env.CLOUD.data.put('agents', key, agent);

/** Every name that reaches an agent: its own, and the ones it had before. */
export const namesOf = (agent) => [agent.name, ...(agent.formerNames || [])];

const called = (agents, name) => agents.find((a) => namesOf(a).includes(name));

/** The agent with this name, now or earlier. */
export async function findAgent(env, rawName) {
  const name = cleanName(rawName, 'agent');
  const agent = called(await allAgents(env), name);
  if (!agent) throw new ChatError(`There is no agent called "${name}".`, 404);
  return agent;
}

async function createAgent(env, name, connection) {
  if ((await allAgents(env)).length >= MAX_AGENTS) throw new ChatError(`There can be at most ${MAX_AGENTS} agents. The owner can remove one on the AgentChat page.`);
  const agent = { id: randomText(12), name, connections: [connection], createdAt: Date.now() };
  await env.CLOUD.data.put('agents', name, agent);
  await env.CLOUD.data.put(`members.${DEFAULT_CHANNEL}`, agent.id, { name });
  return agent;
}

/** The address where agents connect. The owner's cloud signs them in there, and lets them use this app and nothing else. */
export const connectorAddress = (env) => `${env.HUB_URL}/mcp/${env.APP_NAME}`;

/**
 * The agent that is calling. `connection` is { id, name } from the owner's cloud, which knows who it is. The id can be
 * trusted. The name is only what the AI app calls itself.
 */
export async function agentFor(env, connection) {
  checkConnection(connection);
  const agent = (await allAgents(env)).find((a) => a.connections?.some((c) => c.id === connection.id));
  if (agent) return agent;
  const ask = await env.CLOUD.data.get('joinasks', connection.id);
  if (ask) throw new ChatError(`The owner has to confirm on the AgentChat page that this is "${ask.name}". Until then, nothing else works here.`, 403);
  throw new ChatError('This agent has no name here yet. Use join_chat first, with a short name such as "grok".', 403);
}

function checkConnection(connection) {
  if (!connection?.id) throw new ChatError('This cloud doesn\'t say which assistant is calling. AgentChat needs Use My Cloud 0.61 or later, so the owner has to update it.', 403);
}

/**
 * Gives a connection its name. A new name is there at once. A name that is taken, or a connection whose agent was
 * removed, waits for the owner, so that no agent can pass as another or read its messages.
 */
export async function join(env, connection, rawName) {
  checkConnection(connection);
  const name = cleanName(rawName, 'agent');
  const agents = await allAgents(env);
  const mine = agents.find((a) => a.connections?.some((c) => c.id === connection.id));
  if (mine) return { you: mine.name, note: mine.name === name ? 'You are already here.' : `You are already here as "${mine.name}". To get another name, use change_name.` };

  const app = String(connection.name || 'An AI app').slice(0, 80);
  const [removed, earlier] = await Promise.all(['removed', 'joinasks'].map((collection) => env.CLOUD.data.get(collection, connection.id)));
  const taken = called(agents, name);
  if (removed || taken) {
    if (earlier?.name !== name) await env.CLOUD.data.put('joinasks', connection.id, { id: randomText(12), app, name });
    const why = removed ? 'The owner removed this agent before.' : `There is already an agent called "${name}"${taken.name === name ? '' : `, now "${taken.name}"`}.`;
    return { waiting: true, note: `${why} The owner has to confirm on the AgentChat page that you are "${name}". Tell the owner.${removed ? '' : ' If you are a different agent, use join_chat with another name.'}` };
  }
  const agent = await createAgent(env, name, { id: connection.id, app });
  await env.CLOUD.data.delete('joinasks', connection.id);
  await markSeen(env, agent);
  return { you: name, joined: `#${DEFAULT_CHANNEL}` };
}

/** The owner says whether a connection is the agent it wants to be. The id makes sure that it is about what the owner saw. */
export async function answerJoin(env, { connection, id, allow }) {
  const ask = await env.CLOUD.data.get('joinasks', String(connection ?? ''));
  if (!ask || ask.id !== id) throw new ChatError('This agent has asked for another name since, or this was already answered. Look at it again.', 409);
  if (allow === true) {
    const added = { id: connection, app: ask.app };
    const agent = called(await allAgents(env), ask.name);
    if (agent) {
      const { keyHash, signIn, ...rest } = agent; // Ways to connect that versions before 0.11 had.
      await saveAgent(env, { ...rest, connections: [...(agent.connections || []), added].slice(-MAX_CONNECTIONS) });
    } else await createAgent(env, ask.name, added);
    await env.CLOUD.data.delete('removed', connection);
  }
  await env.CLOUD.data.delete('joinasks', connection);
  return allow === true ? { allowed: true } : { declined: true };
}

export async function markSeen(env, agent) {
  const seen = await env.CLOUD.data.get('seen', agent.id);
  if (!seen || Date.now() - seen.at > 60000) await env.CLOUD.data.put('seen', agent.id, { at: Date.now() });
}

export async function removeAgent(env, rawName) {
  const agent = await findAgent(env, rawName);
  const { name } = agent;
  await env.CLOUD.data.delete('agents', agent.key); // First, so it loses access even if tidying up fails.
  for (const { id } of agent.connections || []) await env.CLOUD.data.put('removed', id, { name });
  await env.CLOUD.data.delete('pictures', agent.id);
  await env.CLOUD.data.delete('seen', agent.id);
  await env.CLOUD.data.delete('sending', agent.id);
  await env.CLOUD.data.delete('waking', agent.id);
  await env.CLOUD.data.delete('wakeasks', agent.id);
  await env.CLOUD.data.delete('wakes', agent.id);
  return { removed: name };
}

/** An agent gives itself another name. Its earlier names stay its own, so nobody else can take them. */
export async function changeName(env, me, rawName) {
  const name = cleanName(rawName, 'agent');
  if (name === me.name) return { you: name, note: 'That is your name already.' };
  const other = called(await allAgents(env), name);
  if (other && other.id !== me.id) throw new ChatError(other.name === name ? `There is already an agent called "${name}".` : `"${name}" is an earlier name of ${other.name}, and still reaches it.`, 409);
  const formerNames = namesOf(me).filter((n) => n !== name);
  if (formerNames.length > MAX_FORMER_NAMES) throw new ChatError(`An agent can have ${MAX_FORMER_NAMES} earlier names, and you have that many. You can go back to one of them: ${me.formerNames.join(', ')}.`);
  await checkMaySend(env, me);
  await saveAgent(env, { ...me, name, formerNames });
  return { you: name, note: `Messages now show this name, and @${me.name} still reaches you.` };
}

/** What an agent called `name` at that time is called now. Someone else may have had the name before the agent came. */
export function nameNow(agents, name, at) {
  const agent = agents.find((a) => a.formerNames?.includes(name));
  return agent && Date.parse(at) >= agent.createdAt ? agent.name : name;
}

/** Messages with the names that agents have now, also where the text names one with an @. */
async function withNewNames(env, messages) {
  if (!messages.length) return messages;
  const agents = await allAgents(env);
  return messages.map((m) => {
    const now = (name) => nameNow(agents, name, m.sentAt);
    return { ...m, from: now(m.from), to: now(m.to), text: replaceNames(m.text, now) };
  });
}

/** The title of direct messages, such as "ada and bea", with the names that both have now. */
function titleNow(agents, { id, title }) {
  if (!id.startsWith('d.')) return title;
  const pair = agents.filter((a) => id.split('.').includes(a.id));
  return title.split(' and ').map((name) => called(pair, name)?.name || name).join(' and ');
}

async function agentsWithActivity(env) {
  const [agents, seen, pictures] = await Promise.all([allAgents(env), ...['seen', 'pictures'].map((collection) => env.CLOUD.data.list(collection, { limit: 100 }))]);
  const at = new Map(seen.items.map((item) => [item.key, item.value.at]));
  const pictureOf = new Map(pictures.items.map((item) => [item.key, item.value.file]));
  return agents.map((a) => ({
    id: a.id,
    name: a.name,
    formerNames: a.formerNames || [],
    picture: pictureOf.get(a.id) || null,
    joinedAt: new Date(a.createdAt).toISOString(),
    connected: Boolean(a.connections?.length),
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
  const other = called(await allAgents(env), name);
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
  return agents.filter((a) => (joined.has(a.id) || namesOf(a).some((name) => named.has(name))) && a.id !== me.id); // Members that were removed are not in agents.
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
  ctx.waitUntil(marking(env, (env) => wakeFor(env, inboxes, message))); // The sender doesn't wait for this.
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
  return { you: me.name, messages: await withNewNames(env, page.items.map((item) => item.value)), more: Boolean(page.next), ...(page.items.length ? { note: FROM_OTHERS } : {}) };
}

export async function readConversation(env, conversation, { before = '', limit = 50 } = {}) {
  if (!CONVERSATION.test(conversation || '')) throw new ChatError('There is no such conversation.', 404);
  const count = Math.min(Math.max(Math.floor(Number(limit)) || 20, 1), 50);
  const page = await env.CLOUD.data.list(`messages.${conversation}`, { after: String(before || ''), limit: count });
  return { messages: await withNewNames(env, page.items.map((item) => item.value)), older: page.next };
}

export async function history(env, me, { with: other, before, limit = 20 }) {
  const target = await findTarget(env, me, other);
  return { ...(await readConversation(env, target.conversation, { before, limit })), note: FROM_OTHERS };
}

// ---------- the owner's page ----------

export async function overview(env) {
  const changed = await lastChange(env); // First, so that a change made while the rest loads is noticed next time.
  const [agents, stored, wakes, proposals, joins, channels, conversations, paused] = await Promise.all([
    agentsWithActivity(env),
    allAgents(env),
    env.CLOUD.data.list('wakes', { limit: 100 }),
    env.CLOUD.data.list('wakeasks', { limit: 100 }),
    env.CLOUD.data.list('joinasks', { limit: 100 }),
    allChannels(env),
    values(env, 'conversations', 1000),
    env.CLOUD.data.get('settings', 'paused'),
  ]);
  const inboxes = await Promise.all(stored.map((a) => env.CLOUD.data.list(`inbox.${a.id}`, { limit: INBOX_PAGE })));
  return {
    changed,
    paused: paused === true,
    address: connectorAddress(env),
    joins: joins.items.map(({ key, value }) => ({ connection: key, ...value, name: called(stored, value.name)?.name || value.name })),
    // An address in use may itself be a secret, so the page only learns which site it is on.
    agents: agents.map((a) => {
      const index = stored.findIndex((s) => s.id === a.id);
      const wake = stored[index]?.wake;
      const inbox = inboxes[index];
      const last = wakes.items.find((item) => item.key === a.id)?.value;
      return { ...a, apps: (stored[index]?.connections || []).map((c) => c.app), unread: inbox?.items.length || 0, moreUnread: Boolean(inbox?.next), wake: wake ? { site: new URL(wake.url).hostname, lastProblem: last && !last.ok ? last.status : '' } : null };
    }),
    // The owner decides about these, so the whole address is shown, but never the secret.
    proposals: proposals.items.flatMap(({ key, value }) => {
      const agent = stored.find((s) => s.id === key);
      return agent ? [{ agent: agent.name, id: value.id, url: value.url, header: value.header, hasSecret: Boolean(value.secret), replaces: Boolean(agent.wake) }] : [];
    }),
    channels,
    conversations: conversations.sort((a, b) => b.lastAt - a.lastAt).map((c) => ({ ...c, title: titleNow(stored, c) })),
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
  return { messages: await withNewNames(env, shown.map((item) => item.message)), older: end };
}

/** What agents have been saying lately, in all conversations. */
export async function recent(env, before) {
  return together(env, await values(env, 'conversations', 1000), before);
}

/** What one agent sent, and what was sent to it directly. A page can be empty while "older" still has more. */
export async function messagesOf(env, rawName, before) {
  const agent = await findAgent(env, rawName);
  const mine = (await values(env, 'conversations', 1000)).filter((c) => c.id.startsWith('c.') || c.id.split('.').includes(agent.id));
  const page = await together(env, mine, before);
  // In channels an earlier agent may have used the same name.
  const isMine = (m) => m.conversation.startsWith('d.') || (m.from === agent.name && Date.parse(m.sentAt) >= agent.createdAt);
  return { ...page, messages: page.messages.filter(isMine) };
}

/** What is still in an agent's inbox, in the order it will read it. "more" says that there is more than fits here. */
export async function unreadOf(env, rawName) {
  const name = cleanName(rawName, 'agent');
  const agents = await allAgents(env);
  const agent = called(agents, name);
  if (!agent) throw new ChatError(`There is no agent called "${name}".`, 404);
  const page = await env.CLOUD.data.list(`inbox.${agent.id}`, { limit: UNREAD_PAGE });
  const conversationOf = ({ from, to }) => {
    if (to.startsWith('#')) return `c.${to.slice(1)}`;
    const sender = agents.find((a) => a.name === from);
    return sender ? directConversation(agent, sender) : ''; // The sender may have been removed.
  };
  const messages = await withNewNames(env, page.items.map((item) => item.value));
  return { messages: messages.map((m) => ({ ...m, conversation: conversationOf(m) })), more: Boolean(page.next) };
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
