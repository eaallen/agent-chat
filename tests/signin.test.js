// Sign-in: OAuth metadata, registration, approval, tokens, refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, pkce, registerClient, ORIGIN } from './harness.js';
import { sha256 } from '../app/server/chat.js';

const REDIRECT = 'https://app.example/callback';

// Drives registration plus owner approval and returns everything a token call needs.
async function approvedCode(world, { name = 'ada', replace, allow = true } = {}) {
  const registration = await registerClient(world);
  const { verifier, challenge } = await pkce();
  const approval = await world.owner('/api/oauth/approve', {
    method: 'POST',
    body: {
      client_id: registration.body.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      name,
      allow,
      state: 'state-123',
      ...(replace ? { replace: true } : {}),
    },
  });
  const redirect = approval.body?.redirect ? new URL(approval.body.redirect) : null;
  return { registration, verifier, challenge, approval, redirect, code: redirect?.searchParams.get('code') };
}

async function exchange(world, { code, verifier, clientId, redirectUri = REDIRECT }) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: code ?? '',
    code_verifier: verifier ?? '',
    client_id: clientId ?? '',
    redirect_uri: redirectUri,
  });
  const res = await world.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return world.json(res);
}

async function refresh(world, refreshToken, clientId) {
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken ?? '', client_id: clientId ?? '' });
  const res = await world.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return world.json(res);
}

test('protected resource metadata names the resource and the chat scope', async () => {
  const world = makeWorld();
  const res = await world.json(await world.request('/.well-known/oauth-protected-resource/agents/mcp'));
  assert.equal(res.status, 200);
  assert.equal(res.body.resource, `${ORIGIN}/agents/mcp`);
  assert.deepEqual(res.body.authorization_servers, [ORIGIN]);
  assert.deepEqual(res.body.scopes_supported, ['chat']);
  assert.deepEqual(res.body.bearer_methods_supported, ['header']);
});

test('authorization server metadata offers refresh tokens and the chat scope', async () => {
  const world = makeWorld();
  const res = await world.json(await world.request('/.well-known/oauth-authorization-server'));
  assert.equal(res.status, 200);
  assert.equal(res.body.issuer, ORIGIN);
  assert.equal(res.body.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(res.body.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(res.body.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.deepEqual(res.body.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual(res.body.scopes_supported, ['chat']);
  assert.deepEqual(res.body.code_challenge_methods_supported, ['S256']);
  assert.ok(res.body.token_endpoint_auth_methods_supported.includes('none'));
});

test('registration returns a client id, grants and scope, with no secret for none', async () => {
  const world = makeWorld();
  const res = await registerClient(world);
  assert.equal(res.status, 201);
  assert.match(res.body.client_id, /^app_/);
  assert.equal(res.body.client_secret, undefined);
  assert.deepEqual(res.body.grant_types, ['authorization_code', 'refresh_token']);
  assert.equal(res.body.scope, 'chat');
  assert.equal(res.body.token_endpoint_auth_method, 'none');
});

test('registration with a secret method returns a secret', async () => {
  const world = makeWorld();
  const res = await registerClient(world, { token_endpoint_auth_method: 'client_secret_post' });
  assert.equal(res.status, 201);
  assert.ok(res.body.client_secret);
  assert.equal(res.body.client_secret_expires_at, 0);
});

test('registration refuses missing, too many, or unsafe redirect addresses', async () => {
  const world = makeWorld();
  for (const redirect_uris of [[], Array(11).fill(REDIRECT), ['javascript:alert(1)'], ['http://evil.example/cb'], ['https://app.example/cb#frag']]) {
    const res = await registerClient(world, { redirect_uris });
    assert.equal(res.status, 400, JSON.stringify(redirect_uris));
    assert.equal(res.body.error, 'invalid_redirect_uri');
  }
  const local = await registerClient(world, { redirect_uris: ['http://localhost:8765/callback'] });
  assert.equal(local.status, 201);
});

test('owner approval redirects back with code, state and iss', async () => {
  const world = makeWorld();
  const { approval, redirect, code } = await approvedCode(world);
  assert.equal(approval.status, 200);
  assert.equal(redirect.origin + redirect.pathname, REDIRECT);
  assert.ok(code);
  assert.equal(redirect.searchParams.get('state'), 'state-123');
  assert.equal(redirect.searchParams.get('iss'), ORIGIN);
});

test('owner declining redirects with access_denied and no code', async () => {
  const world = makeWorld();
  const { redirect, code } = await approvedCode(world, { allow: false });
  assert.equal(code, null);
  assert.equal(redirect.searchParams.get('error'), 'access_denied');
});

test('approval for an existing name is a 409 unless replace is set', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  const clash = await approvedCode(world);
  assert.equal(clash.approval.status, 409);
  const replaced = await approvedCode(world, { replace: true });
  assert.equal(replaced.approval.status, 200);
  assert.ok(replaced.code);
});

test('approval refuses non-PKCE or malformed challenges', async () => {
  const world = makeWorld();
  const registration = await registerClient(world);
  const approval = await world.owner('/api/oauth/approve', {
    method: 'POST',
    body: {
      client_id: registration.body.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: 'too-short',
      code_challenge_method: 'plain',
      name: 'ada',
      allow: true,
    },
  });
  assert.equal(approval.status, 400);
  assert.match(approval.body.error, /PKCE with S256/);
});

test('approval refuses an unregistered redirect address', async () => {
  const world = makeWorld();
  const registration = await registerClient(world);
  const { challenge } = await pkce();
  const approval = await world.owner('/api/oauth/approve', {
    method: 'POST',
    body: {
      client_id: registration.body.client_id,
      redirect_uri: 'https://evil.example/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      name: 'ada',
      allow: true,
    },
  });
  assert.equal(approval.status, 400);
  assert.match(approval.body.error, /unexpected return address/);
});

test('exchanging a code returns access and refresh tokens with the chat scope', async () => {
  const world = makeWorld();
  const { registration, verifier, code } = await approvedCode(world);
  const res = await exchange(world, { code, verifier, clientId: registration.body.client_id });
  assert.equal(res.status, 200);
  assert.match(res.body.access_token, /^at_ada_[0-9]+_[0-9a-f]{64}$/);
  assert.match(res.body.refresh_token, /^rt_ada_1_[0-9a-f]{64}$/);
  assert.equal(res.body.token_type, 'Bearer');
  assert.equal(res.body.expires_in, 30 * 86400);
  assert.equal(res.body.scope, 'chat');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('the access token works as the agent, and list_agents says signed in', async () => {
  const world = makeWorld();
  const { registration, verifier, code } = await approvedCode(world);
  const tokens = (await exchange(world, { code, verifier, clientId: registration.body.client_id })).body;
  const res = await world.callTool('list_agents', {}, tokens.access_token);
  assert.equal(res.status, 200);
  assert.equal(res.body.you, 'ada');
  assert.equal(res.body.agents.find((a) => a.name === 'ada').connection, 'signed in');
});

test('a code works once only, and a wrong verifier burns it', async () => {
  const world = makeWorld();
  const first = await approvedCode(world);
  assert.equal((await exchange(world, { code: first.code, verifier: first.verifier, clientId: first.registration.body.client_id })).status, 200);
  const reuse = await exchange(world, { code: first.code, verifier: first.verifier, clientId: first.registration.body.client_id });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error, 'invalid_grant');

  const second = await approvedCode(world, { name: 'bea' });
  const wrong = await exchange(world, { code: second.code, verifier: 'wrong-verifier', clientId: second.registration.body.client_id });
  assert.equal(wrong.status, 400);
  const retry = await exchange(world, { code: second.code, verifier: second.verifier, clientId: second.registration.body.client_id });
  assert.equal(retry.status, 400);
});

test('a code for another client or redirect is refused', async () => {
  const world = makeWorld();
  const { verifier, code } = await approvedCode(world);
  const other = await registerClient(world, { client_name: 'Other App' });
  const res = await exchange(world, { code, verifier, clientId: other.body.client_id });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_grant');
});

test('an expired code is refused', async () => {
  const world = makeWorld();
  const { registration, verifier, challenge } = await approvedCode(world);
  // Seed an expired code for the same client and challenge.
  const code = 'expiredcode' + 'x'.repeat(37);
  await world.env.CLOUD.data.put('oauthcodes', await sha256(code), {
    name: 'ada',
    clientId: registration.body.client_id,
    redirectUri: REDIRECT,
    challenge,
    expiresAt: Date.now() - 1000,
  });
  const res = await exchange(world, { code, verifier, clientId: registration.body.client_id });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_grant');
});

test('refresh rotates the refresh token and keeps the chat scope', async () => {
  const world = makeWorld();
  const { registration, verifier, code } = await approvedCode(world);
  const tokens = (await exchange(world, { code, verifier, clientId: registration.body.client_id })).body;
  const renewed = await refresh(world, tokens.refresh_token, registration.body.client_id);
  assert.equal(renewed.status, 200);
  assert.match(renewed.body.refresh_token, /^rt_ada_2_[0-9a-f]{64}$/);
  assert.notEqual(renewed.body.refresh_token, tokens.refresh_token);
  assert.equal(renewed.body.scope, 'chat');
  assert.equal((await world.callTool('list_agents', {}, renewed.body.access_token)).status, 200);
});

test('the refresh token before the current one returns the current one, and older ones are dead', async () => {
  const world = makeWorld();
  const { registration, verifier, code } = await approvedCode(world);
  const tokens = (await exchange(world, { code, verifier, clientId: registration.body.client_id })).body;
  const renewed = (await refresh(world, tokens.refresh_token, registration.body.client_id)).body;
  const again = await refresh(world, tokens.refresh_token, registration.body.client_id);
  assert.equal(again.status, 200);
  assert.equal(again.body.refresh_token, renewed.refresh_token);
  // Two turns old is dead.
  const third = (await refresh(world, renewed.refresh_token, registration.body.client_id)).body;
  assert.match(third.refresh_token, /^rt_ada_3_/);
  assert.equal((await refresh(world, tokens.refresh_token, registration.body.client_id)).status, 400);
});

test('refresh with the wrong client or a made-up token is refused', async () => {
  const world = makeWorld();
  const { registration, verifier, code } = await approvedCode(world);
  const tokens = (await exchange(world, { code, verifier, clientId: registration.body.client_id })).body;
  const other = await registerClient(world, { client_name: 'Other App' });
  assert.equal((await refresh(world, tokens.refresh_token, other.body.client_id)).status, 400);
  assert.equal((await refresh(world, 'rt_ada_1_' + 'f'.repeat(64), registration.body.client_id)).status, 400);
  assert.equal((await refresh(world, tokens.access_token, registration.body.client_id)).status, 400);
});

test('signing in again kills the old tokens, and removing the agent kills them too', async () => {
  const world = makeWorld();
  const first = await approvedCode(world);
  const tokens = (await exchange(world, { code: first.code, verifier: first.verifier, clientId: first.registration.body.client_id })).body;
  assert.equal((await world.callTool('list_agents', {}, tokens.access_token)).status, 200);
  const second = await approvedCode(world, { replace: true });
  await exchange(world, { code: second.code, verifier: second.verifier, clientId: second.registration.body.client_id });
  assert.equal((await world.callTool('list_agents', {}, tokens.access_token)).status, 401);
  assert.equal((await refresh(world, tokens.refresh_token, first.registration.body.client_id)).status, 400);

  const third = await approvedCode(world, { name: 'bea' });
  const beaTokens = (await exchange(world, { code: third.code, verifier: third.verifier, clientId: third.registration.body.client_id })).body;
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'bea' } });
  assert.equal((await world.callTool('list_agents', {}, beaTokens.access_token)).status, 401);
  assert.equal((await refresh(world, beaTokens.refresh_token, third.registration.body.client_id)).status, 400);
});

test('signing in replaces a key, and giving a key replaces a sign-in', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const signin = await approvedCode(world, { replace: true });
  const tokens = (await exchange(world, { code: signin.code, verifier: signin.verifier, clientId: signin.registration.body.client_id })).body;
  assert.equal((await world.callTool('list_agents', {}, ada.key)).status, 401);
  assert.equal((await world.callTool('list_agents', {}, tokens.access_token)).status, 200);
  const rekeyed = await world.owner('/api/agents/add', { method: 'POST', body: { name: 'ada', replace: true } });
  assert.equal((await world.callTool('list_agents', {}, tokens.access_token)).status, 401);
  assert.equal((await world.callTool('list_agents', {}, rekeyed.body.key)).status, 200);
});

test('unsupported grants are refused by name', async () => {
  const world = makeWorld();
  const form = new URLSearchParams({ grant_type: 'password', username: 'ada', password: 'nope' });
  const res = await world.json(await world.request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  }));
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'unsupported_grant_type');
});

test('an access token expires after 30 days, and the refresh token still renews', async (t) => {
  const world = makeWorld();
  const { registration, verifier, code } = await approvedCode(world);
  const tokens = (await exchange(world, { code, verifier, clientId: registration.body.client_id })).body;
  const real = Date.now;
  const at = (days) => t.mock.method(Date, 'now', () => real() + days * 86400000);
  at(29);
  assert.equal((await world.callTool('list_agents', {}, tokens.access_token)).status, 200);
  t.mock.restoreAll();
  at(31);
  assert.equal((await world.callTool('list_agents', {}, tokens.access_token)).status, 401);
  const renewed = await refresh(world, tokens.refresh_token, registration.body.client_id);
  assert.equal(renewed.status, 200);
  assert.equal((await world.callTool('list_agents', {}, renewed.body.access_token)).status, 200);
});
