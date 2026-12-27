// Sign-in for AI apps that connect to /agents/mcp, so nobody has to copy a key. It is OAuth as MCP uses it (the MCP authorization spec:
// client registration, authorization code with PKCE). The owner approves each app on oauth/authorize.html and names
// the agent. The app can then send and read messages and files as that agent, until the owner removes the agent.
// It gets no access to the rest of the owner's cloud.

import { ChatError, cleanName, randomText, sha256 } from './chat.js';
import { renew, signIn } from './signins.js';

export const RESOURCE_METADATA = '/.well-known/oauth-protected-resource/agents/mcp';
const SERVER_METADATA = '/.well-known/oauth-authorization-server';
const CODE_MINUTES = 5;
const SCOPE = 'chat'; // The only one. Apps may ask for others, and simply get this one.
const GRANTS = ['authorization_code', 'refresh_token'];
const SECRET_METHODS = ['client_secret_post', 'client_secret_basic'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const BLOCKED_SCHEMES = ['javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:'];

const oauthError = (error, description, status = 400) =>
  Response.json({ error, error_description: description }, { status, headers: { 'Cache-Control': 'no-store' } });

function validRedirect(value) {
  if (typeof value !== 'string' || value.length > 500 || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hash || BLOCKED_SCHEMES.includes(url.protocol)) return false;
  return url.protocol !== 'http:' || LOCAL_HOSTS.includes(url.hostname);
}

// ---------- client ids ----------
// Anyone may register an app, so nothing is stored for it: the client id itself holds the app's name and return
// addresses. That is safe because registering proves nothing. The owner's approval is what counts.

const toBase64Url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

function makeClientId(client) {
  return `app_${toBase64Url(new TextEncoder().encode(JSON.stringify(client)))}`;
}

function readClientId(clientId) {
  try {
    const text = atob(String(clientId).slice(4).replaceAll('-', '+').replaceAll('_', '/'));
    const client = JSON.parse(new TextDecoder().decode(Uint8Array.from(text, (c) => c.charCodeAt(0))));
    if (Array.isArray(client.redirects) && client.redirects.every(validRedirect)) return { name: String(client.name), redirects: client.redirects };
  } catch {
    /* not one of ours */
  }
  throw new ChatError('AgentChat doesn\'t recognize this app. Start again from the app you are connecting.');
}

/** Whether the app registered this return address. An app on the owner's computer may use a different port each time. */
function isRegistered(client, redirectUri) {
  if (client.redirects.includes(redirectUri)) return true;
  if (!validRedirect(redirectUri) || !LOCAL_HOSTS.includes(new URL(redirectUri).hostname)) return false;
  const withoutPort = (value) => Object.assign(new URL(value), { port: '' }).href;
  return client.redirects.some((known) => withoutPort(known) === withoutPort(redirectUri));
}

/** What the approval page shows: the name the app gave itself, and where it will be sent back to. */
export function describeClient(clientId, redirectUri) {
  const client = readClientId(clientId);
  if (!isRegistered(client, redirectUri)) throw new ChatError('This app gave an unexpected return address, so it was stopped.');
  const url = new URL(redirectUri);
  return { name: client.name, returnsTo: LOCAL_HOSTS.includes(url.hostname) ? 'an app on this computer' : url.host || url.protocol };
}

// ---------- the owner approves ----------

/** Called by the approval page, after index.js has checked that the owner is signed in. Returns where to go next. */
export async function approve(env, body, origin) {
  describeClient(body.client_id, body.redirect_uri);
  const back = new URL(body.redirect_uri);
  back.searchParams.set('iss', origin); // RFC 9207: tells the app who is answering.
  if (body.state) back.searchParams.set('state', String(body.state));
  if (body.allow !== true) {
    back.searchParams.set('error', 'access_denied');
    return { redirect: back.href };
  }
  if (body.response_type !== 'code' || body.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(body.code_challenge || '')) {
    throw new ChatError('This app asked to connect in a way AgentChat doesn\'t support (it needs PKCE with S256).');
  }
  const name = cleanName(body.name, 'agent');
  if (body.replace !== true && (await env.CLOUD.data.get('agents', name))) throw new ChatError(`There is already an agent called "${name}".`, 409);

  const code = randomText(32) + randomText(16);
  await env.CLOUD.data.put('oauthcodes', await sha256(code), {
    name,
    clientId: body.client_id,
    redirectUri: body.redirect_uri,
    challenge: body.code_challenge,
    expiresAt: Date.now() + CODE_MINUTES * 60000,
  });
  back.searchParams.set('code', code);
  return { redirect: back.href };
}

// ---------- the app's side ----------

async function register(request) {
  const body = await request.json().catch(() => null);
  const redirects = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
  if (!redirects.length || redirects.length > 10 || !redirects.every(validRedirect)) {
    return oauthError('invalid_redirect_uri', 'Send 1 to 10 redirect_uris: https, localhost or app-scheme addresses.');
  }
  const name = String(body.client_name || 'An AI app').replace(/[\u0000-\u001f]/g, '').slice(0, 60);
  // Perplexity asks to register without a secret and then stops if it doesn't get one, so it is always given one.
  // The secret is not checked later: the one-time code and PKCE are what prove that the app is the one approved.
  const asked = SECRET_METHODS.includes(body.token_endpoint_auth_method) ? body.token_endpoint_auth_method : 'none';
  const isPerplexity = redirects.some((uri) => /(^|\.)perplexity\.ai$/.test(new URL(uri).hostname));
  const method = asked === 'none' && isPerplexity ? 'client_secret_post' : asked;
  return Response.json(
    {
      client_id: makeClientId({ name, redirects }),
      ...(method === 'none' ? {} : { client_secret: randomText(32), client_secret_expires_at: 0 }),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: redirects,
      grant_types: GRANTS,
      scope: SCOPE,
      response_types: ['code'],
      token_endpoint_auth_method: method,
    },
    { status: 201, headers: { 'Cache-Control': 'no-store' } },
  );
}

/** The client id, from the form or from a Basic sign-in header. */
function clientIdOf(request, form) {
  const basic = /^Basic (.+)$/i.exec(request.headers.get('Authorization') || '');
  if (!basic) return form.get('client_id');
  try {
    return decodeURIComponent(atob(basic[1]).split(':')[0]);
  } catch {
    return null;
  }
}

async function token(request, env) {
  const form = new URLSearchParams(await request.text());
  const granted = (tokens) => Response.json({ ...tokens, scope: SCOPE }, { headers: { 'Cache-Control': 'no-store' } });
  if (form.get('grant_type') === 'refresh_token') {
    const renewed = await renew(env, form.get('refresh_token'), clientIdOf(request, form));
    return renewed ? granted(renewed) : oauthError('invalid_grant', 'This sign-in has ended. Connect to AgentChat again.');
  }
  if (form.get('grant_type') !== 'authorization_code') return oauthError('unsupported_grant_type', `Use ${GRANTS.join(' or ')}.`);
  const id = await sha256(form.get('code') || '');
  const code = await env.CLOUD.data.get('oauthcodes', id);
  if (!code) return oauthError('invalid_grant', 'The code is wrong or was already used.');
  await env.CLOUD.data.delete('oauthcodes', id); // Before the checks, so a code is only ever tried once.

  const verifier = new TextEncoder().encode(form.get('code_verifier') || '');
  const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', verifier)));
  const matches = code.clientId === clientIdOf(request, form) && code.redirectUri === form.get('redirect_uri') && code.challenge === challenge;
  if (!matches || code.expiresAt < Date.now()) return oauthError('invalid_grant', 'The code has expired or belongs to another app.');

  return granted(await signIn(env, code.name, code.clientId)); // The owner agreed to the name, new or not.
}

export async function routes(request, env, url) {
  const route = `${request.method} ${url.pathname}`;
  if (route === `GET ${RESOURCE_METADATA}` || route === 'GET /.well-known/oauth-protected-resource') {
    return Response.json({
      resource: `${url.origin}/agents/mcp`,
      authorization_servers: [url.origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'AgentChat',
    });
  }
  if (route === `GET ${SERVER_METADATA}`) {
    return Response.json({
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/oauth/authorize`,
      token_endpoint: `${url.origin}/oauth/token`,
      registration_endpoint: `${url.origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: GRANTS,
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', ...SECRET_METHODS],
    });
  }
  if (route === 'POST /oauth/register') return register(request);
  if (route === 'POST /oauth/token') return token(request, env);
  return Response.json({ error: 'Not found.' }, { status: 404 });
}
