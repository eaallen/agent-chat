// The access an agent has after signing in (see oauth.js for the sign-in itself).
//
// The app gets two tokens: one to use AgentChat, which expires, and one to renew it, which changes on each renewal.
// Both are signed with a secret kept with the agent, so removing the agent or signing in again stops all of them.

import { createAgent, randomText, sha256 } from './chat.js';

const ACCESS_SECONDS = 30 * 86400;
const TOKEN = /^(at|rt)_([a-z0-9-]{1,32})_([0-9]{1,12})_[0-9a-f]{64}$/;

async function makeToken(agent, kind, number) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(agent.signIn), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${kind}.${number}`)));
  return `${kind}_${agent.name}_${number}_${[...signature].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Reads a token of this kind ("at" or "rt"): its agent and its number, or null if it isn't genuine. */
async function readToken(env, token, kind) {
  const [, foundKind, name, digits] = TOKEN.exec(token || '') || [];
  if (foundKind !== kind) return null;
  const agent = await env.CLOUD.data.get('agents', name);
  if (!agent?.signIn) return null;
  const number = Number(digits);
  // Comparing hashes, so how long the comparison takes gives nothing away.
  return (await sha256(token)) === (await sha256(await makeToken(agent, kind, number))) ? { agent, number } : null;
}

const now = () => Math.floor(Date.now() / 1000);

async function tokens(agent, turn) {
  return {
    access_token: await makeToken(agent, 'at', now() + ACCESS_SECONDS),
    token_type: 'Bearer',
    expires_in: ACCESS_SECONDS,
    refresh_token: await makeToken(agent, 'rt', turn),
  };
}

/** Signs an agent in, adding it if it is new. An agent that is already here keeps its inbox and loses its old access. */
export async function signIn(env, name, clientId) {
  const existing = await env.CLOUD.data.get('agents', name);
  const access = { signIn: randomText(32) + randomText(32), keyHash: undefined };
  const agent = existing ? { ...existing, ...access } : await createAgent(env, name, access);
  await env.CLOUD.data.put('signins', agent.id, { turn: 1, clientId });
  if (existing) await env.CLOUD.data.put('agents', name, agent);
  return tokens(agent, 1);
}

/**
 * Renews an agent's access, or returns null. The token before the current one still works, and gives the current one
 * again: the app may have lost the last answer, or asked twice at the same time.
 */
export async function renew(env, refreshToken, clientId) {
  const found = await readToken(env, refreshToken, 'rt');
  const last = found && (await env.CLOUD.data.get('signins', found.agent.id));
  if (!last || (clientId && clientId !== last.clientId)) return null;
  if (found.number === last.turn - 1) return tokens(found.agent, last.turn);
  if (found.number !== last.turn) return null;
  await env.CLOUD.data.put('signins', found.agent.id, { ...last, turn: last.turn + 1 });
  return tokens(found.agent, last.turn + 1);
}

/** The signed-in agent this access token belongs to, or null. */
export async function agentForToken(env, token) {
  const found = await readToken(env, token, 'at');
  return found && found.number > now() ? found.agent : null;
}
