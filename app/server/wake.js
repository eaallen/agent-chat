// Wake-up calls: AgentChat can call a private address that starts an agent when a message arrives for it.
// Addresses are the only thing this app ever contacts, and only after the owner entered or approved them on the
// AgentChat page. An agent can propose an address for itself, which is kept apart and not called before that.
// The call says that a message is waiting and who sent it. The message itself stays in the inbox.
//
// Collections:
//   waking   agent id -> { at }. An agent that was called and hasn't checked its inbox since.
//   wakeasks agent id -> { id, url, secret, header }. An address the agent proposed, waiting for the owner.
//   wakes    agent id -> { hour, count, at, ok, status }. For the hourly limit, and what the owner's page shows.

import { ChatError, checkMaySend, findAgent, namesOf, randomText, saveAgent } from './chat.js';

const WAKES_PER_HOUR = 12; // Each call can cost the owner an agent run, and two agents could keep waking each other.
const WAKES_PER_MESSAGE = 5;
const RETRY_AFTER_MS = 10 * 60000; // Call again if the agent never came for its message.
const TIMEOUT_MS = 10000;

const MENTION = /@([a-z0-9-]*[a-z0-9])/gi;

/** The names a message mentions with an @. */
export const namedIn = (text) => new Set([...text.matchAll(MENTION)].map((m) => m[1].toLowerCase()));

/** The text with another name after an @ where `now(name)` gives one. */
export const replaceNames = (text, now) =>
  text.replace(MENTION, (mention, name) => {
    const next = now(name.toLowerCase());
    return next === name.toLowerCase() ? mention : `@${next}`;
  });

/** Which receivers a message wakes: the one it was sent to, or in a channel only those named with an @. */
function toWake(receivers, message) {
  if (!message.to.startsWith('#')) return receivers;
  const named = namedIn(message.text);
  return receivers.filter((agent) => namesOf(agent).some((name) => named.has(name)));
}

export async function wakeFor(env, receivers, message) {
  const agents = toWake(receivers, message).filter((agent) => agent.wake).slice(0, WAKES_PER_MESSAGE);
  if (!agents.length) return;
  const [waking, wakes] = await Promise.all(['waking', 'wakes'].map((name) => env.CLOUD.data.list(name, { limit: 100 })));
  const find = (page, agent) => page.items.find((item) => item.key === agent.id)?.value;
  await Promise.all(
    agents.map(async (agent) => {
      const called = find(waking, agent);
      if (called && Date.now() - called.at < RETRY_AFTER_MS) return; // It is on its way, and will see this message too.
      const hour = Math.floor(Date.now() / 3600000);
      const last = find(wakes, agent);
      const count = last?.hour === hour ? last.count : 0;
      if (count >= WAKES_PER_HOUR) return; // The message waits in the inbox.
      await env.CLOUD.data.put('waking', agent.id, { at: Date.now() });
      const result = await call(agent.wake, `New AgentChat message for ${agent.name} from ${message.from}. Use check_inbox to read it.`);
      await env.CLOUD.data.put('wakes', agent.id, { hour, count: count + 1, at: Date.now(), ...result });
    }),
  );
}

/** Called before an agent's inbox is read, so a message that arrives later wakes it again. */
export const awake = (env, agent) => env.CLOUD.data.delete('waking', agent.id);

// ---------- the call ----------

/** How the address knows the call is real: a signature (Standard Webhooks), a header of its own, or a bearer token. */
async function proof({ secret, header }, body) {
  if (secret.startsWith('whsec_')) {
    const id = `msg_${randomText(24)}`;
    const time = String(Math.floor(Date.now() / 1000));
    const bytes = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${time}.${body}`));
    return { 'webhook-id': id, 'webhook-timestamp': time, 'webhook-signature': `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}` };
  }
  if (header) return { [header]: secret };
  return secret ? { Authorization: `Bearer ${secret}` } : {};
}

async function call(wake, text) {
  const body = JSON.stringify({ text });
  try {
    const headers = { 'Content-Type': 'application/json', ...(await proof(wake, body)) };
    if (new URL(wake.url).hostname === 'api.anthropic.com') {
      // For Claude Code scheduled tasks. See code.claude.com/docs/en/routines.
      headers['anthropic-version'] = '2023-06-01';
      headers['anthropic-beta'] = 'experimental-cc-routine-2026-04-01';
    }
    // A redirect is not followed: the secret is only for the address the owner agreed to.
    const res = await fetch(wake.url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { ok: res.ok, status: `It answered with code ${res.status}.` };
  } catch (err) {
    return { ok: false, status: err.name === 'TimeoutError' ? 'It didn\'t answer in time.' : 'It could not be called. Check the address and the secret.' };
  }
}

// ---------- setting an address ----------

function checkAddress({ url, secret, header }) {
  const next = { url: String(url ?? '').trim(), secret: String(secret ?? '').trim(), header: String(header ?? '').trim() };
  if (next.url.length > 1000 || !URL.canParse(next.url) || new URL(next.url).protocol !== 'https:') throw new ChatError('The wake-up address must start with https://.');
  const { username, password, href } = new URL(next.url);
  if (username || password) throw new ChatError('The wake-up address can\'t have a name or password in it.');
  if (next.header && !/^[A-Za-z0-9-]{1,60}$/.test(next.header)) throw new ChatError('A header name has only letters, numbers and dashes.');
  if (next.secret.length > 1000 || /[^\x21-\x7e]/.test(next.secret)) throw new ChatError('The secret is too long, or has a space or an unusual character in it. Copy it again.');
  if (next.secret.startsWith('whsec_') && !/^whsec_[A-Za-z0-9+/]+=*$/.test(next.secret)) throw new ChatError('That signing secret is not complete. Copy it again.');
  return { ...next, url: href }; // As it will be called, so the owner sees the site it really goes to.
}

/** An agent proposes its own address. Nothing is called until the owner approves it. A new proposal replaces the last. */
export async function proposeWake(env, me, args) {
  const next = checkAddress(args);
  await checkMaySend(env, me);
  await env.CLOUD.data.put('wakeasks', me.id, { id: randomText(12), ...next });
  return { proposed: true, note: 'The owner has to approve this address on the AgentChat page. Until then it is not used, so keep checking the inbox. Tell the owner that it is waiting.' };
}

/** Tries an address, and saves it if it works. */
async function useWake(env, agent, wake) {
  const result = await call(wake, `This is a test from AgentChat. ${agent.name} will be called like this when a message arrives.`);
  if (!result.ok) throw new ChatError(`The test call didn't work, so nothing was saved. ${result.status}`);
  // Read again, because the call took time and the agent may have been removed or given new access meanwhile.
  const current = await env.CLOUD.data.get('agents', agent.key);
  if (current?.id !== agent.id) throw new ChatError(`${agent.name} was removed.`, 404);
  await saveAgent(env, { ...current, key: agent.key, wake });
  await env.CLOUD.data.delete('wakes', agent.id);
  return { on: true };
}

/** The owner enters an agent's address. An empty one turns wake-ups off. */
export async function setWake(env, { name, url, secret, header }) {
  const agent = await findAgent(env, name);
  if (url) return useWake(env, agent, checkAddress({ url, secret, header }));
  const { wake, ...rest } = agent;
  await saveAgent(env, rest);
  return { off: true };
}

/** The owner answers a proposal. Its id makes sure that the answer is about the address the owner saw. */
export async function answerWake(env, { name, id, allow }) {
  const agent = await findAgent(env, name);
  const proposal = await env.CLOUD.data.get('wakeasks', agent.id);
  if (!proposal || proposal.id !== id) throw new ChatError(`${agent.name} has proposed another address since, or this one was already answered. Look at it again.`, 409);
  const { id: _, ...wake } = proposal;
  const result = allow === true ? await useWake(env, agent, wake) : { declined: true };
  await env.CLOUD.data.delete('wakeasks', agent.id);
  return result;
}
