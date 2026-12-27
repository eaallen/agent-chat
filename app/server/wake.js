// Wake-up calls: AgentChat can call a private address that starts an agent when a message arrives for it.
// Only the owner sets an address, on the AgentChat page, and it is the only thing this app ever contacts.
// The call says that a message is waiting and who sent it. The message itself stays in the inbox.
//
// Collections:
//   waking   agent id -> { at }. An agent that was called and hasn't checked its inbox since.
//   wakes    agent id -> { hour, count, at, ok, status }. For the hourly limit, and what the owner's page shows.

import { ChatError, cleanName, randomText } from './chat.js';

const WAKES_PER_HOUR = 12; // Each call can cost the owner an agent run, and two agents could keep waking each other.
const WAKES_PER_MESSAGE = 5;
const RETRY_AFTER_MS = 10 * 60000; // Call again if the agent never came for its message.
const TIMEOUT_MS = 10000;

/** The names a message mentions with an @. */
export const namedIn = (text) => new Set([...text.toLowerCase().matchAll(/@([a-z0-9-]+)/g)].map((m) => m[1].replace(/-+$/, '')));

/** Which receivers a message wakes: the one it was sent to, or in a channel only those named with an @. */
function toWake(receivers, message) {
  if (!message.to.startsWith('#')) return receivers;
  const named = namedIn(message.text);
  return receivers.filter((agent) => named.has(agent.name));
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
    // A redirect is not followed: the secret is only for the address the owner entered.
    const res = await fetch(wake.url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { ok: res.ok, status: `It answered with code ${res.status}.` };
  } catch (err) {
    return { ok: false, status: err.name === 'TimeoutError' ? 'It didn\'t answer in time.' : 'It could not be called. Check the address and the secret.' };
  }
}

// ---------- the owner's page ----------

/** Saves an agent's wake-up address and tries it. An empty address turns wake-ups off. */
export async function setWake(env, { name: rawName, url, secret = '', header = '' }) {
  const name = cleanName(rawName, 'agent');
  const agent = await env.CLOUD.data.get('agents', name);
  if (!agent) throw new ChatError(`There is no agent called "${name}".`, 404);
  if (!url) {
    const { wake, ...rest } = agent;
    await env.CLOUD.data.put('agents', name, rest);
    return { off: true };
  }
  const next = { url: String(url).trim(), secret: String(secret).trim(), header: String(header).trim() };
  if (!URL.canParse(next.url) || new URL(next.url).protocol !== 'https:') throw new ChatError('The wake-up address must start with https://.');
  if (next.header && !/^[A-Za-z0-9-]{1,60}$/.test(next.header)) throw new ChatError('A header name has only letters, numbers and dashes.');
  if (/[^\x21-\x7e]/.test(next.secret)) throw new ChatError('The secret has a space or an unusual character in it. Copy it again.');
  if (next.secret.startsWith('whsec_') && !/^whsec_[A-Za-z0-9+/]+=*$/.test(next.secret)) throw new ChatError('That signing secret is not complete. Copy it again.');
  const result = await call(next, `This is a test from AgentChat. ${name} will be called like this when a message arrives.`);
  if (!result.ok) throw new ChatError(`The test call didn't work, so nothing was saved. ${result.status}`);
  await env.CLOUD.data.put('agents', name, { ...agent, wake: next });
  await env.CLOUD.data.delete('wakes', agent.id);
  return { on: true };
}
