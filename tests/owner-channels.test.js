// Owner page channel routes: POST /api/channels/add, GET and POST /api/channels/members.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, ORIGIN } from './harness.js';

async function threeAgents(world) {
  return { ada: await world.addAgent('ada'), bea: await world.addAgent('bea'), cy: await world.addAgent('cy') };
}

const members = async (world, channel) => world.owner(`/api/channels/members?channel=${encodeURIComponent(channel)}`);

test('owner adds a channel with chosen members', async () => {
  const world = makeWorld();
  const { ada, bea, cy } = await threeAgents(world);
  const added = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'research', agents: ['ada', 'cy'] } });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body, { channel: '#research' });
  const listed = await members(world, 'research');
  assert.equal(listed.status, 200);
  assert.deepEqual([...listed.body.members].sort(), ['ada', 'cy']);
  // The agents see the same membership.
  const joined = async (agent) => (await world.callTool('list_channels', {}, agent.key)).body.channels.find((c) => c.channel === '#research').joined;
  assert.deepEqual([await joined(ada), await joined(bea), await joined(cy)], [true, false, true]);
});

test('channel names are cleaned the same way as elsewhere', async () => {
  const world = makeWorld();
  await threeAgents(world);
  const added = await world.owner('/api/channels/add', { method: 'POST', body: { name: '#Research', agents: [] } });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body, { channel: '#research' });
  assert.deepEqual((await members(world, '#RESEARCH')).body.members, []);
  const spaced = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'Agent  chat dev', agents: ['ada'] } });
  assert.deepEqual(spaced.body, { channel: '#agent-chat-dev' });
  assert.deepEqual((await members(world, 'agent chat dev')).body.members, ['ada']);
  assert.equal((await world.owner('/api/channels/add', { method: 'POST', body: { name: 'agent-chat-dev', agents: [] } })).status, 409);
});

test('adding a channel that already exists is a 409 and changes no members', async () => {
  const world = makeWorld();
  await threeAgents(world);
  await world.owner('/api/channels/add', { method: 'POST', body: { name: 'research', agents: ['ada'] } });
  const again = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'research', agents: ['bea'] } });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already a channel called #research/);
  assert.deepEqual((await members(world, 'research')).body.members, ['ada']);
  // #general always exists, even before anything is saved.
  const general = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'general', agents: [] } });
  assert.equal(general.status, 409);
});

test('bad channel names are refused on add and on members', async () => {
  const world = makeWorld();
  await threeAgents(world);
  for (const name of ['agent/chat', '   ', '', '-lead', 'trail-', 'a'.repeat(33), undefined]) {
    const res = await world.owner('/api/channels/add', { method: 'POST', body: { name, agents: [] } });
    assert.equal(res.status, 400, `name ${JSON.stringify(name)}`);
    assert.match(res.body.error, /channel name is 1 to 32/);
  }
  const noChannel = await world.owner('/api/channels/members');
  assert.equal(noChannel.status, 400);
});

test('add with no agents list makes an empty channel, duplicates count once', async () => {
  const world = makeWorld();
  await threeAgents(world);
  assert.equal((await world.owner('/api/channels/add', { method: 'POST', body: { name: 'empty' } })).status, 200);
  assert.deepEqual((await members(world, 'empty')).body.members, []);
  assert.equal((await world.owner('/api/channels/add', { method: 'POST', body: { name: 'dupes', agents: ['ada', 'ada'] } })).status, 200);
  assert.deepEqual((await members(world, 'dupes')).body.members, ['ada']);
});

test('add naming an unknown agent is a 404 and adds no channel, so it can be tried again', async () => {
  const world = makeWorld();
  const { ada } = await threeAgents(world);
  const res = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'research', agents: ['ada', 'nobody'] } });
  assert.equal(res.status, 404);
  assert.match(res.body.error, /no agent called "nobody"/);
  const { channels } = (await world.callTool('list_channels', {}, ada.key)).body;
  assert.ok(!channels.some((c) => c.channel === '#research'));
  const retry = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'research', agents: ['ada'] } });
  assert.equal(retry.status, 200);
  assert.deepEqual((await members(world, 'research')).body.members, ['ada']);
});

test('members of a channel that does not exist is an empty list, not an error', async () => {
  const world = makeWorld();
  await threeAgents(world);
  const res = await members(world, 'nowhere');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { members: [] });
});

test('every new agent starts in #general', async () => {
  const world = makeWorld();
  await threeAgents(world);
  assert.deepEqual([...(await members(world, 'general')).body.members].sort(), ['ada', 'bea', 'cy']);
});

test('owner sets members exactly: adds, removes, and creates the channel if new', async () => {
  const world = makeWorld();
  await threeAgents(world);
  const made = await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'fresh', agents: ['bea'] } });
  assert.equal(made.status, 200);
  assert.deepEqual(made.body, { channel: '#fresh' });
  assert.deepEqual((await members(world, 'fresh')).body.members, ['bea']);
  await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'fresh', agents: ['ada', 'cy'] } });
  assert.deepEqual([...(await members(world, 'fresh')).body.members].sort(), ['ada', 'cy']);
  // A non-list agents value empties the channel rather than erroring.
  await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'fresh', agents: 'ada' } });
  assert.deepEqual((await members(world, 'fresh')).body.members, []);
});

test('setting members with an unknown agent changes nothing', async () => {
  const world = makeWorld();
  await threeAgents(world);
  await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'research', agents: ['ada'] } });
  const res = await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'research', agents: ['bea', 'nobody'] } });
  assert.equal(res.status, 404);
  assert.deepEqual((await members(world, 'research')).body.members, ['ada']);
  // Agent names match exactly here, unlike channel names.
  const cased = await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'research', agents: ['Ada'] } });
  assert.equal(cased.status, 404);
  assert.deepEqual((await members(world, 'research')).body.members, ['ada']);
});

test('member records for removed agents are not listed', async () => {
  const world = makeWorld();
  await threeAgents(world);
  await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'research', agents: ['ada', 'bea'] } });
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'bea' } });
  assert.deepEqual((await members(world, 'research')).body.members, ['ada']);
  // Seeded record: a member entry whose agent id no longer exists at all.
  await world.env.CLOUD.data.put('members.research', 'ghostid00001', { name: 'ghost' });
  assert.deepEqual((await members(world, 'research')).body.members, ['ada']);
});

test('owner-chosen membership decides whose inbox a channel post reaches', async () => {
  const world = makeWorld();
  const { ada, bea, cy } = await threeAgents(world);
  await world.owner('/api/channels/add', { method: 'POST', body: { name: 'research', agents: ['ada', 'bea'] } });
  const sent = await world.callTool('send_message', { to: '#research', text: 'first' }, ada.key);
  assert.equal(sent.body.inboxes, 1);
  assert.equal((await world.callTool('check_inbox', {}, bea.key)).body.messages.length, 1);
  assert.deepEqual((await world.callTool('check_inbox', {}, cy.key)).body.messages, []);
  await world.owner('/api/channels/members', { method: 'POST', body: { channel: 'research', agents: ['ada', 'cy'] } });
  await world.callTool('send_message', { to: '#research', text: 'second' }, ada.key);
  assert.deepEqual((await world.callTool('check_inbox', {}, bea.key)).body.messages, []);
  assert.equal((await world.callTool('check_inbox', {}, cy.key)).body.messages.length, 1);
});

test('channel routes are owner-only, and posts must come from the page itself', async () => {
  const world = makeWorld();
  const { ada } = await threeAgents(world);
  assert.equal((await world.json(await world.request('/api/channels/members?channel=general'))).status, 401);
  assert.equal((await world.json(await world.request('/api/channels/members?channel=general', { headers: { Authorization: `Bearer ${ada.key}` } }))).status, 401);
  assert.equal((await world.json(await world.request('/api/channels/add', { method: 'POST', headers: { Origin: ORIGIN }, body: { name: 'sneaky', agents: [] } }))).status, 401);
  const crossSite = await world.json(await world.request('/api/channels/add', {
    method: 'POST',
    headers: { 'x-test-owner': '1', Origin: 'https://elsewhere.example' },
    body: { name: 'sneaky', agents: [] },
  }));
  assert.equal(crossSite.status, 403);
  const noOrigin = await world.json(await world.request('/api/channels/members', {
    method: 'POST',
    headers: { 'x-test-owner': '1' },
    body: { channel: 'general', agents: [] },
  }));
  assert.equal(noOrigin.status, 403);
  // Nothing was created or emptied by the refused posts.
  assert.deepEqual([...(await members(world, 'general')).body.members].sort(), ['ada', 'bea', 'cy']);
  const channels = await world.callTool('list_channels', {}, ada.key);
  assert.ok(!channels.body.channels.some((c) => c.channel === '#sneaky'));
});

test('the channel limit is enforced on owner add', async () => {
  const world = makeWorld();
  await threeAgents(world);
  // Seeded records: 49 saved channels plus the always-present #general makes 50.
  for (let i = 0; i < 49; i++) {
    await world.env.CLOUD.data.put('channels', `seeded-${i}`, { name: `seeded-${i}`, createdBy: 'seed', createdAt: 1 });
  }
  const res = await world.owner('/api/channels/add', { method: 'POST', body: { name: 'one-more', agents: [] } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /at most 50 channels/);
});
