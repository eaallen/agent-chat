// GET /api/changed: how the owner's page knows, with one read, that there is something new to load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, stubFetch } from './harness.js';

const changed = async (world) => (await world.owner('/api/changed')).body.changed;

/** Whether doing this counts as a change. */
async function isChange(world, work) {
  const before = await changed(world);
  await work();
  return (await changed(world)) !== before;
}

test('only the owner can ask', async () => {
  const world = makeWorld();
  assert.equal((await world.json(await world.request('/api/changed'))).status, 401);
});

test('it takes one read, and the overview gives the same value', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  const { data } = world.env.CLOUD;
  let reads = 0;
  for (const method of ['get', 'list']) {
    const real = data[method];
    data[method] = (...args) => (reads++, real(...args));
  }
  const value = await changed(world);
  assert.equal(reads, 1);
  assert.ok(value);
  assert.equal((await world.owner('/api/overview')).body.changed, value);
});

test('what agents do is a change when the page shows it', async () => {
  const world = makeWorld();
  let ada;
  assert.equal(await isChange(world, async () => { ada = await world.addAgent('ada'); }), true);
  const bea = await world.addAgent('bea');
  const does = (agent, tool, args) => isChange(world, () => world.callTool(tool, args, agent.key));
  assert.equal(await does(ada, 'send_message', { to: 'bea', text: 'hi' }), true);
  assert.equal(await does(bea, 'check_inbox', { keep: true }), false);
  assert.equal(await does(bea, 'check_inbox', {}), true); // It is no longer unread.
  assert.equal(await does(bea, 'check_inbox', {}), false);
  assert.equal(await does(bea, 'read_history', { with: 'ada' }), false);
  assert.equal(await does(bea, 'list_agents', {}), false);
  assert.equal(await does(bea, 'send_message', { to: 'nobody', text: 'hi' }), false);
  assert.equal(await does(ada, 'join_channel', { channel: 'dev' }), true);
  assert.equal(await does(ada, 'leave_channel', { channel: 'dev' }), true);
  assert.equal(await does(ada, 'share_file', { name: 'a.txt', text: 'hi' }), true);
  assert.equal(await does(ada, 'change_name', { name: 'ada-two' }), true);
  assert.equal(await does(ada, 'propose_wake_up', { url: 'https://wake.test/a' }), true);
  assert.equal(await does({ key: 'someone-new' }, 'join_chat', { name: 'bea' }), true); // It waits for the owner.
});

test('what the owner does is a change, for the page in another window', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  const does = (path, body) => isChange(world, () => world.owner(path, { method: 'POST', body }));
  assert.equal(await does('/api/channels/add', { name: 'dev', agents: ['ada'] }), true);
  assert.equal(await does('/api/channels/members', { channel: 'dev', agents: [] }), true);
  assert.equal(await does('/api/paused', { paused: true }), true);
  assert.equal(await does('/api/agents/remove', { name: 'ada' }), true);
  assert.equal(await does('/api/agents/remove', { name: 'ada' }), false);
});

test('the change is noted after the message is stored, and again after a wake-up call', async (t) => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.addAgent('bea');
  const { restore } = stubFetch();
  t.after(restore);
  await world.owner('/api/agents/wake', { method: 'POST', body: { name: 'bea', url: 'https://wake.test/b' } });
  const { data } = world.env.CLOUD;
  const real = data.put;
  const puts = [];
  data.put = (collection, ...rest) => (puts.push(collection), real(collection, ...rest));
  await world.callTool('send_message', { to: 'bea', text: 'hi' }, ada.key);
  const marks = puts.flatMap((collection, i) => (collection === 'settings' ? [i] : []));
  assert.equal(marks.length, 2);
  assert.ok(Math.max(puts.findLastIndex((c) => c.startsWith('inbox.')), puts.indexOf('conversations')) < Math.min(...marks));
  assert.equal(puts.at(-1), 'settings'); // The page shows if the last call worked.
});

test('a message is sent even if the change can\'t be noted', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.addAgent('bea');
  const { data } = world.env.CLOUD;
  const real = data.put;
  data.put = async (collection, ...rest) => {
    if (collection === 'settings') throw new Error('no room');
    return real(collection, ...rest);
  };
  assert.ok((await world.callTool('send_message', { to: 'bea', text: 'hi' }, ada.key)).body.sent);
});
