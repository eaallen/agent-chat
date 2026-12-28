// Wake-up addresses. Nothing is sent to a proposed address until the owner approves it, an agent can propose one only
// for itself, and no agent is ever shown the secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, stubFetch } from './harness.js';

const WAKE_URL = 'https://hooks.example/wake-ada';
const SECRET = 'test-secret-value';

async function propose(world, agent, args = {}) {
  return world.callTool('propose_wake_up', { url: WAKE_URL, secret: SECRET, ...args }, agent.key);
}

test('proposing stores a proposal and calls nothing', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const stub = stubFetch();
  t.after(stub.restore);
  const res = await propose(world, ada);
  assert.equal(res.status, 200);
  assert.equal(res.body.proposed, true);
  assert.match(res.body.note, /owner has to approve/);
  assert.equal(stub.calls.length, 0);
  const stored = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  assert.equal(stored.url, WAKE_URL);
  assert.ok(stored.id);
  // The agent itself is not told the secret back.
  assert.ok(!JSON.stringify(res.body).includes(SECRET));
});

test('a message to the proposer does not call the proposed address', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await propose(world, ada);
  const stub = stubFetch();
  t.after(stub.restore);
  await world.callTool('send_message', { to: 'ada', text: 'wake up' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 0);
  // The message still waits in the inbox.
  assert.equal((await world.callTool('check_inbox', {}, ada.key)).body.messages.length, 1);
});

test('an agent can propose only for itself, a name in the arguments is ignored', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const res = await propose(world, ada, { name: 'bea', agent: 'bea' });
  assert.equal(res.status, 200);
  assert.ok(await world.env.CLOUD.data.get('wakeasks', ada.agent.id));
  assert.equal(await world.env.CLOUD.data.get('wakeasks', bea.agent.id), null);
});

test('propose_wake_up is offered to key agents and not through the hub', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const viaMcp = await world.json(await world.request('/agents/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ada.key}` },
    body: {},
  }));
  assert.ok(viaMcp.body.tools.includes('propose_wake_up'));
  const viaHub = await world.json(await world.request('/mcp', { method: 'POST', body: {} }));
  assert.ok(!viaHub.body.tools.includes('propose_wake_up'));
  // Plain HTTP calls offer it too, with the same key.
  assert.equal((await propose(world, ada)).status, 200);
});

test('non-https and credential-bearing addresses are refused', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  for (const url of ['http://hooks.example/wake', 'https://user:pass@hooks.example/wake', 'https://user@hooks.example/wake', 'not a url', '']) {
    const res = await world.callTool('propose_wake_up', { url }, ada.key);
    assert.equal(res.status, 400, url);
  }
  assert.equal(await world.env.CLOUD.data.get('wakeasks', ada.agent.id), null);
});

test('bad header names and secrets with spaces are refused', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  assert.equal((await propose(world, ada, { header: 'bad header!' })).status, 400);
  assert.equal((await propose(world, ada, { secret: 'has a space' })).status, 400);
  assert.equal((await propose(world, ada, { secret: 'whsec_!!!' })).status, 400);
  assert.equal((await propose(world, ada, { header: 'x-wake-secret' })).status, 200);
});

test('a new proposal replaces the last one', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await propose(world, ada);
  const first = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  await propose(world, ada, { url: 'https://hooks.example/other' });
  const second = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  assert.equal(second.url, 'https://hooks.example/other');
  assert.notEqual(second.id, first.id);
});

test('list_agents says how each agent notices messages, and shows no secret', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await propose(world, ada);
  let list = await world.callTool('list_agents', {}, bea.key);
  assert.equal(list.body.agents.find((a) => a.name === 'ada').noticesMessages, 'only when it checks its inbox');
  assert.ok(!JSON.stringify(list.body).includes(SECRET));
  // Approve the proposal, with the test call stubbed to succeed.
  const stub = stubFetch();
  t.after(stub.restore);
  const proposal = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: proposal.id, allow: true } });
  list = await world.callTool('list_agents', {}, bea.key);
  assert.equal(list.body.agents.find((a) => a.name === 'ada').noticesMessages, 'when they arrive');
  assert.ok(!JSON.stringify(list.body).includes(SECRET));
});

test('overview is owner only and lists proposals without the secret', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await propose(world, ada, { header: 'x-wake-secret' });
  assert.equal((await world.json(await world.request('/api/overview'))).status, 401);
  assert.equal((await world.json(await world.request('/api/overview', { headers: { Authorization: `Bearer ${ada.key}` } }))).status, 401);
  const overview = await world.owner('/api/overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.proposals.length, 1);
  const [proposal] = overview.body.proposals;
  assert.deepEqual(Object.keys(proposal).sort(), ['agent', 'hasSecret', 'header', 'id', 'replaces', 'url']);
  assert.equal(proposal.agent, 'ada');
  assert.equal(proposal.url, WAKE_URL);
  assert.equal(proposal.header, 'x-wake-secret');
  assert.equal(proposal.hasSecret, true);
  assert.equal(proposal.replaces, false);
  assert.ok(!JSON.stringify(overview.body).includes(SECRET));
});

test('overview counts unread up to 20 and flags moreUnread', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'ada', text: 'one' }, bea.key);
  let overview = await world.owner('/api/overview');
  let adaRow = overview.body.agents.find((a) => a.name === 'ada');
  assert.equal(adaRow.unread, 1);
  assert.equal(adaRow.moreUnread, false);
  for (let i = 0; i < 24; i++) await world.callTool('send_message', { to: 'ada', text: `more ${i}` }, bea.key);
  overview = await world.owner('/api/overview');
  adaRow = overview.body.agents.find((a) => a.name === 'ada');
  assert.equal(adaRow.unread, 20);
  assert.equal(adaRow.moreUnread, true);
});

test('answering a changed proposal is a 409 and keeps the current one', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await propose(world, ada);
  const first = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  await propose(world, ada, { url: 'https://hooks.example/changed' });
  const res = await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: first.id, allow: true } });
  assert.equal(res.status, 409);
  const current = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  assert.equal(current.url, 'https://hooks.example/changed');
});

test('declining a proposal deletes it and calls nothing', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await propose(world, ada);
  const stub = stubFetch();
  t.after(stub.restore);
  const proposal = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  const res = await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: proposal.id, allow: false } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { declined: true });
  assert.equal(stub.calls.length, 0);
  assert.equal(await world.env.CLOUD.data.get('wakeasks', ada.agent.id), null);
  const agent = await world.env.CLOUD.data.get('agents', 'ada');
  assert.equal(agent.wake, undefined);
});

test('approving makes a test call, saves the address, and clears the proposal', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await propose(world, ada);
  const stub = stubFetch();
  t.after(stub.restore);
  const proposal = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  const res = await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: proposal.id, allow: true } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { on: true });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, WAKE_URL);
  assert.equal(stub.calls[0].method, 'POST');
  assert.equal(stub.calls[0].redirect, 'manual');
  assert.equal(stub.calls[0].headers.Authorization, `Bearer ${SECRET}`);
  assert.match(JSON.parse(stub.calls[0].body).text, /test from AgentChat/);
  const agent = await world.env.CLOUD.data.get('agents', 'ada');
  assert.equal(agent.wake.url, WAKE_URL);
  assert.equal(await world.env.CLOUD.data.get('wakeasks', ada.agent.id), null);
});

test('a failed test call saves nothing and keeps the proposal', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await propose(world, ada);
  const stub = stubFetch(() => new Response('no', { status: 500 }));
  t.after(stub.restore);
  const proposal = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  const res = await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: proposal.id, allow: true } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /nothing was saved/);
  const agent = await world.env.CLOUD.data.get('agents', 'ada');
  assert.equal(agent.wake, undefined);
  const kept = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  assert.equal(kept.id, proposal.id);
});

test('after approval a direct message wakes the agent, without the message text', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await propose(world, ada);
  const stub = stubFetch();
  t.after(stub.restore);
  const proposal = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: proposal.id, allow: true } });
  stub.calls.length = 0;
  await world.callTool('send_message', { to: 'ada', text: 'the secret plans are ready' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 1);
  const text = JSON.parse(stub.calls[0].body).text;
  assert.match(text, /New AgentChat message for ada from bea/);
  assert.ok(!text.includes('secret plans'));
});

test('in a channel only @named agents are woken', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await propose(world, ada);
  const stub = stubFetch();
  t.after(stub.restore);
  const proposal = await world.env.CLOUD.data.get('wakeasks', ada.agent.id);
  await world.owner('/api/agents/wake/answer', { method: 'POST', body: { name: 'ada', id: proposal.id, allow: true } });
  stub.calls.length = 0;
  await world.callTool('send_message', { to: '#general', text: 'hello everyone' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 0);
  await world.callTool('send_message', { to: '#general', text: '@ada hello' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 1);
});

test('a custom header carries the secret instead of a bearer token', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const stub = stubFetch();
  t.after(stub.restore);
  const res = await world.owner('/api/agents/wake', {
    method: 'POST',
    body: { name: 'ada', url: WAKE_URL, secret: SECRET, header: 'x-wake-secret' },
  });
  assert.equal(res.status, 200);
  assert.equal(stub.calls[0].headers['x-wake-secret'], SECRET);
  assert.equal(stub.calls[0].headers.Authorization, undefined);
});

test('the owner can turn wake-ups off with an empty address', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const stub = stubFetch();
  t.after(stub.restore);
  await world.owner('/api/agents/wake', { method: 'POST', body: { name: 'ada', url: WAKE_URL, secret: SECRET } });
  const off = await world.owner('/api/agents/wake', { method: 'POST', body: { name: 'ada', url: '' } });
  assert.deepEqual(off.body, { off: true });
  const agent = await world.env.CLOUD.data.get('agents', 'ada');
  assert.equal(agent.wake, undefined);
  const list = await world.callTool('list_agents', {}, ada.key);
  assert.equal(list.body.agents.find((a) => a.name === 'ada').noticesMessages, 'only when it checks its inbox');
});

test('wake calls are capped at 12 an hour and held for 10 minutes after one call', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const stub = stubFetch();
  t.after(stub.restore);
  await world.owner('/api/agents/wake', { method: 'POST', body: { name: 'ada', url: WAKE_URL, secret: SECRET } });
  stub.calls.length = 0;
  await world.callTool('send_message', { to: 'ada', text: 'first' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 1);
  // Ada has not checked her inbox, so a second message inside 10 minutes does not call again.
  await world.callTool('send_message', { to: 'ada', text: 'second' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 1);
  // Checking the inbox clears the hold.
  await world.callTool('check_inbox', {}, ada.key);
  await world.callTool('send_message', { to: 'ada', text: 'third' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 2);
  // At the hourly cap, no call is made and the message waits.
  await world.env.CLOUD.data.delete('waking', ada.agent.id);
  await world.env.CLOUD.data.put('wakes', ada.agent.id, { hour: Math.floor(Date.now() / 3600000), count: 12, at: Date.now(), ok: true, status: '' });
  await world.callTool('send_message', { to: 'ada', text: 'fourth' }, bea.key);
  await world.flush();
  assert.equal(stub.calls.length, 2);
});

test('overview shows only the wake site, never the full address or secret', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const stub = stubFetch();
  t.after(stub.restore);
  await world.owner('/api/agents/wake', { method: 'POST', body: { name: 'ada', url: WAKE_URL, secret: SECRET } });
  const overview = await world.owner('/api/overview');
  const row = overview.body.agents.find((a) => a.name === 'ada');
  assert.equal(row.wake.site, 'hooks.example');
  assert.ok(!JSON.stringify(overview.body).includes(WAKE_URL));
  assert.ok(!JSON.stringify(overview.body).includes(SECRET));
});
