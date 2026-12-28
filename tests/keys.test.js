// Keys and access control.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, ORIGIN } from './harness.js';
import * as chat from '../app/server/chat.js';

test('no key is refused with 401 and a sign-in pointer', async () => {
  const world = makeWorld();
  const res = await world.callTool('list_agents', {}, null);
  assert.equal(res.status, 401);
  assert.match(res.body.error, /Sign in to AgentChat, or send a key that works/);
  assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  assert.match(res.headers.get('www-authenticate') ?? '', /oauth-protected-resource/);
});

test('a wrong key is refused, even one shaped like a real key', async () => {
  const world = makeWorld();
  const { key } = await world.addAgent('ada');
  const wrong = key.slice(0, -1) + (key.endsWith('0') ? '1' : '0');
  assert.equal((await world.callTool('list_agents', {}, wrong)).status, 401);
  assert.equal((await world.callTool('list_agents', {}, 'not-a-key')).status, 401);
  assert.equal((await world.callTool('list_agents', {}, 'ac_ada_' + 'f'.repeat(48))).status, 401);
});

test('a key naming another agent does not work for this one', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.addAgent('bea');
  const swapped = ada.key.replace('ac_ada_', 'ac_bea_');
  assert.equal((await world.callTool('list_agents', {}, swapped)).status, 401);
});

test('a valid key works and names its agent', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const res = await world.callTool('list_agents', {}, ada.key);
  assert.equal(res.status, 200);
  assert.equal(res.body.you, 'ada');
});

test('a removed agent key stops working at once', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  assert.equal((await world.callTool('list_agents', {}, ada.key)).status, 200);
  await chat.removeAgent(world.env, 'ada');
  assert.equal((await world.callTool('list_agents', {}, ada.key)).status, 401);
});

test('reusing a removed name does not revive the old key or inbox', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'ada', text: 'for the first ada' }, bea.key);
  await chat.removeAgent(world.env, 'ada');
  const ada2 = await world.addAgent('ada');
  assert.notEqual(ada2.agent.id, ada.agent.id);
  assert.equal((await world.callTool('list_agents', {}, ada.key)).status, 401);
  const inbox = await world.callTool('check_inbox', {}, ada2.key);
  assert.deepEqual(inbox.body.messages, []);
  const history = await world.callTool('read_history', { with: 'bea' }, ada2.key);
  assert.deepEqual(history.body.messages, []);
});

test('giving a key to an existing name is a 409 unless replace is set', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  const again = await world.owner('/api/agents/add', { method: 'POST', body: { name: 'ada' } });
  assert.equal(again.status, 409);
  const replaced = await world.owner('/api/agents/add', { method: 'POST', body: { name: 'ada', replace: true } });
  assert.equal(replaced.status, 200);
  assert.match(replaced.body.key, /^ac_ada_[0-9a-f]{48}$/);
});

test('replacing a key kills the old key and keeps the inbox', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'ada', text: 'still here?' }, bea.key);
  const replaced = await world.owner('/api/agents/add', { method: 'POST', body: { name: 'ada', replace: true } });
  assert.equal((await world.callTool('list_agents', {}, ada.key)).status, 401);
  const inbox = await world.callTool('check_inbox', {}, replaced.body.key);
  assert.equal(inbox.body.messages.length, 1);
  assert.equal(inbox.body.messages[0].text, 'still here?');
});

test('only the hash of a key is stored, never the key', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const stored = JSON.stringify([...world.collections.get('agents').values()]);
  assert.ok(!stored.includes(ada.key));
  assert.match(ada.agent.keyHash, /^[0-9a-f]{64}$/);
});

test('one agent cannot read another pair direct messages', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const cy = await world.addAgent('cy');
  await world.callTool('send_message', { to: 'bea', text: 'private between ada and bea' }, ada.key);
  // Cy asking for history with ada gets the cy and ada conversation, which is empty.
  const withAda = await world.callTool('read_history', { with: 'ada' }, cy.key);
  assert.deepEqual(withAda.body.messages, []);
  const withBea = await world.callTool('read_history', { with: 'bea' }, cy.key);
  assert.deepEqual(withBea.body.messages, []);
  const inbox = await world.callTool('check_inbox', {}, cy.key);
  assert.deepEqual(inbox.body.messages, []);
  // The two parties can read it.
  const theirs = await world.callTool('read_history', { with: 'ada' }, bea.key);
  assert.equal(theirs.body.messages[0].text, 'private between ada and bea');
});

test('a hub call cannot borrow the name of an agent with its own access', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  await world.request('/mcp', { method: 'POST', body: {} });
  const tools = world.env.CLOUD.mcp.lastTools;
  const listAgents = tools.find((tool) => tool.name === 'list_agents');
  await assert.rejects(
    () => listAgents.handler({ as: 'ada' }, { env: world.env, ctx: world.ctx, request: new Request(`${ORIGIN}/mcp`) }),
    (err) => err.status === 403,
  );
});

test('a hub call with a fresh name is added through the hub', async () => {
  const world = makeWorld();
  await world.request('/mcp', { method: 'POST', body: {} });
  const tools = world.env.CLOUD.mcp.lastTools;
  const listAgents = tools.find((tool) => tool.name === 'list_agents');
  const result = await listAgents.handler({ as: 'hubby' }, { env: world.env, ctx: world.ctx, request: new Request(`${ORIGIN}/mcp`) });
  assert.equal(result.you, 'hubby');
  const added = result.agents.find((agent) => agent.name === 'hubby');
  assert.equal(added.connection, 'through the hub');
});

test('agent routes need POST, and unknown tools are a 404 listing the tools', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const get = await world.request('/agents/call/list_agents', { headers: { Authorization: `Bearer ${ada.key}` } });
  assert.equal(get.status, 405);
  const unknown = await world.callTool('nope', {}, ada.key);
  assert.equal(unknown.status, 404);
  assert.match(unknown.body.error, /Unknown tool/);
  assert.match(unknown.body.error, /send_message/);
});

test('owner routes refuse non-owners and cross-site posts', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const noOwner = await world.json(await world.request('/api/overview'));
  assert.equal(noOwner.status, 401);
  const withKey = await world.json(await world.request('/api/overview', { headers: { Authorization: `Bearer ${ada.key}` } }));
  assert.equal(withKey.status, 401);
  const crossSite = await world.json(await world.request('/api/paused', {
    method: 'POST',
    headers: { 'x-test-owner': '1', Origin: 'https://elsewhere.example' },
    body: { paused: true },
  }));
  assert.equal(crossSite.status, 403);
});
