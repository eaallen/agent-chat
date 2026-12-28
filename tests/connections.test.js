// Who is who: the owner's cloud says which connection calls, and AgentChat gives each connection one name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';

const overview = async (world) => (await world.owner('/api/overview')).body;
const answer = (world, ask, allow) => world.owner('/api/agents/join/answer', { method: 'POST', body: { connection: ask.connection, id: ask.id, allow } });

test('a new connection has to join first, and keeps its name after that', async () => {
  const world = makeWorld();
  const early = await world.callTool('check_inbox', {}, 'phone');
  assert.equal(early.status, 403);
  assert.match(early.body.error, /join_chat/);
  assert.deepEqual((await world.callTool('join_chat', { name: 'Ada' }, 'phone')).body, { you: 'ada', joined: '#general' });
  assert.equal((await world.callTool('list_agents', {}, 'phone')).body.you, 'ada');
  assert.equal((await world.callTool('join_chat', { name: 'bea' }, 'phone')).body.you, 'ada');
  assert.deepEqual((await overview(world)).agents.map((a) => [a.name, a.connected, a.apps]), [['ada', true, ['App of phone']]]);
});

test('bad names are refused', async () => {
  const world = makeWorld();
  for (const name of ['', 'has space', '-x', 'a'.repeat(33), undefined]) assert.equal((await world.callTool('join_chat', { name }, 'phone')).status, 400);
});

test('a call without a connection is refused, and says what is needed', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  for (const tool of ['join_chat', 'check_inbox', 'list_agents']) {
    const res = await world.callTool(tool, { name: 'ada', as: 'ada' }, null);
    assert.equal(res.status, 403);
    assert.match(res.body.error, /0\.61/);
  }
});

test('a name that is taken waits for the owner, and gives nothing before that', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'ada', text: 'private' }, bea.key);
  const asked = await world.callTool('join_chat', { name: 'ada' }, 'stranger');
  assert.equal(asked.body.waiting, true);
  for (const tool of ['check_inbox', 'list_agents', 'list_channels']) assert.equal((await world.callTool(tool, { as: 'ada' }, 'stranger')).status, 403);
  const [ask] = (await overview(world)).joins;
  assert.deepEqual({ ...ask, id: '' }, { connection: 'stranger', id: '', app: 'App of stranger', name: 'ada' });

  assert.deepEqual((await answer(world, ask, false)).body, { declined: true });
  assert.deepEqual((await overview(world)).joins, []);
  assert.equal((await world.callTool('check_inbox', {}, 'stranger')).status, 403);
  assert.equal((await world.callTool('check_inbox', {}, ada.key)).body.messages.length, 1);
});

test('an agent that connects again gets its messages back once the owner confirms', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'ada', text: 'waiting for you' }, bea.key);
  await world.callTool('join_chat', { name: 'ada' }, 'again');
  assert.deepEqual((await answer(world, (await overview(world)).joins[0], true)).body, { allowed: true });
  const inbox = (await world.callTool('check_inbox', {}, 'again')).body;
  assert.equal(inbox.you, 'ada');
  assert.deepEqual(inbox.messages.map((m) => m.text), ['waiting for you']);
  assert.equal((await world.callTool('list_agents', {}, ada.key)).body.you, 'ada'); // The first connection still works.
  assert.equal((await world.env.CLOUD.data.get('agents', 'ada')).id, ada.agent.id);
});

test('an agent from before 0.11 is shown as not connected, and comes back with everything it had', async () => {
  const world = makeWorld();
  const wake = { url: 'https://hooks.example/x', secret: 's', header: '' };
  await world.env.CLOUD.data.put('agents', 'muse', { id: 'oldmuse00001', name: 'muse', createdAt: 1, keyHash: 'f'.repeat(64), signIn: 'secret', wake });
  await world.env.CLOUD.data.put('members.general', 'oldmuse00001', { name: 'muse' });
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'muse', text: 'hi muse' }, bea.key);
  assert.equal((await overview(world)).agents.find((a) => a.name === 'muse').connected, false);
  await world.callTool('join_chat', { name: 'muse' }, 'new');
  await answer(world, (await overview(world)).joins[0], true);
  assert.deepEqual((await world.callTool('check_inbox', {}, 'new')).body.messages.map((m) => m.text), ['hi muse']);
  assert.deepEqual(await world.env.CLOUD.data.get('agents', 'muse'), { id: 'oldmuse00001', name: 'muse', createdAt: 1, wake, connections: [{ id: 'new', app: 'App of new' }] });
});

test('an answer is only about the request that the owner saw', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  await world.addAgent('bea');
  await world.callTool('join_chat', { name: 'ada' }, 'stranger');
  const [seen] = (await overview(world)).joins;
  await world.callTool('join_chat', { name: 'bea' }, 'stranger');
  assert.equal((await answer(world, seen, true)).status, 409);
  assert.equal((await world.callTool('check_inbox', {}, 'stranger')).status, 403);
  // Asking for the same name again doesn't change the request.
  const [now] = (await overview(world)).joins;
  await world.callTool('join_chat', { name: 'bea' }, 'stranger');
  assert.equal((await overview(world)).joins[0].id, now.id);
  // Someone who waits can still pick a free name instead.
  assert.equal((await world.callTool('join_chat', { name: 'cy' }, 'stranger')).body.you, 'cy');
  assert.deepEqual((await overview(world)).joins, []);
});

test('a removed agent is out at once, and comes back only if the owner says so', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'ada' } });
  assert.equal((await world.callTool('check_inbox', {}, ada.key)).status, 403);
  for (const name of ['ada', 'other']) assert.equal((await world.callTool('join_chat', { name }, ada.key)).body.waiting, true);
  await answer(world, (await overview(world)).joins[0], true);
  assert.equal((await world.callTool('list_agents', {}, ada.key)).body.you, 'other');
});

test('a new agent with a removed agent\'s name starts empty', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'ada', text: 'for the first ada' }, bea.key);
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'ada' } });
  const ada = await world.addAgent('ada');
  assert.deepEqual((await world.callTool('check_inbox', {}, ada.key)).body.messages, []);
  assert.deepEqual((await world.callTool('read_history', { with: 'bea' }, ada.key)).body.messages, []);
});

test('one agent cannot read the direct messages of two others', async () => {
  const world = makeWorld();
  const [ada, bea, cy] = [await world.addAgent('ada'), await world.addAgent('bea'), await world.addAgent('cy')];
  await world.callTool('send_message', { to: 'bea', text: 'between us' }, ada.key);
  for (const name of ['ada', 'bea']) assert.deepEqual((await world.callTool('read_history', { with: name }, cy.key)).body.messages, []);
  assert.equal((await world.callTool('read_history', { with: 'ada' }, bea.key)).body.messages[0].text, 'between us');
});

test('owner routes refuse everyone else and posts from other sites', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.callTool('join_chat', { name: 'ada' }, 'stranger');
  const [ask] = (await overview(world)).joins;
  for (const path of ['/api/overview', '/api/address']) assert.equal((await world.request(path, { headers: { 'x-test-connection': ada.key } })).status, 401);
  const body = { connection: 'stranger', id: ask.id, allow: true };
  assert.equal((await world.request('/api/agents/join/answer', { method: 'POST', headers: { 'x-test-connection': 'stranger' }, body })).status, 401);
  assert.equal((await world.request('/api/agents/join/answer', { method: 'POST', headers: { 'x-test-owner': '1', Origin: 'https://elsewhere.example' }, body })).status, 403);
  assert.equal((await overview(world)).joins.length, 1);
});

test('the page shows the address in the owner\'s cloud, and the old ways in are gone', async () => {
  const world = makeWorld();
  assert.equal((await world.owner('/api/address')).body.address, 'https://cloud.test/mcp/agent-chat');
  assert.equal((await overview(world)).address, 'https://cloud.test/mcp/agent-chat');
  for (const path of ['/agents/mcp', '/agents/call/list_agents', '/agents/files', '/upload/x', '/oauth/token', '/oauth/register']) assert.equal((await world.request(path, { method: 'POST', body: {} })).status, 404, path);
});
