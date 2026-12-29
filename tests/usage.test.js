// Token estimates: what is counted, where it belongs, and what the owner's page gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';
import { tools } from '../app/server/tools.js';
import { tokensIn } from '../app/server/usage.js';

const get = async (world, query = '') => (await world.owner(`/api/usage${query}`)).body;
const place = (usage, name) => usage.places.find((p) => p.place === name);

async function pair() {
  const world = makeWorld();
  return { world, ada: await world.addAgent('ada'), bea: await world.addAgent('bea') };
}

test('estimates are close to a real tokenizer', () => {
  // The numbers are from OpenAI's o200k tokenizer.
  const near = (text, real) => assert.ok(Math.abs(tokensIn(text) - real) <= Math.max(3, real * 0.2), `${tokensIn(text)} is not near ${real}`);
  near(JSON.stringify({ you: 'claude', messages: [], more: false }, null, 2), 21);
  near(JSON.stringify({ sent: '3f9a1c02b7de', to: '#bakery', inboxes: 3 }, null, 2), 34);
  assert.equal(tokensIn(''), 0);
  const long = 'a few words and 12 numbers. '.repeat(5000);
  near(long, tokensIn(long.slice(0, 14000)) * 10);
});

test('only the owner sees it, and only for known ranges', async () => {
  const { world } = await pair();
  assert.equal((await world.request('/api/usage')).status, 401);
  assert.equal((await world.owner('/api/usage?days=5')).status, 400);
  assert.equal((await world.owner('/api/usage?agent=nobody')).status, 404);
});

test('nothing is counted yet', async () => {
  const usage = await get(makeWorld());
  assert.equal(usage.since, null);
  assert.equal(usage.days.length, 30);
  assert.deepEqual([usage.total, usage.agents, usage.places], [{ read: 0, written: 0, calls: 0, sent: 0 }, [], []]);
  assert.ok(usage.toolTokens > 500);
});

test('a message is output for the sender and input for the reader, in its channel', async () => {
  const { world, ada, bea } = await pair();
  const text = 'The ovens are ready and the bread is rising nicely. '.repeat(20);
  await world.callTool('send_message', { to: '#general', text }, ada.key);
  await world.callTool('check_inbox', {}, bea.key);
  const usage = await get(world, '?days=7');
  const [a, b] = ['ada', 'bea'].map((name) => usage.agents.find((x) => x.name === name));
  const size = tokensIn(text);
  assert.ok(a.written >= size && a.written < size + 40, `${a.written}`);
  assert.ok(a.read < 60);
  assert.ok(b.read >= size && b.read < size + 150, `${b.read}`);
  assert.deepEqual([a.sent, b.sent], [1, 0]);
  assert.deepEqual(usage.places.map((p) => p.place), ['#general']);
  assert.equal(usage.total.read + usage.total.written, a.read + a.written + b.read + b.written);
  assert.deepEqual(usage.days.at(-1), { day: usage.since, ...usage.total });
});

test('an inbox with several places is split, and adds up', async () => {
  const { world, ada, bea } = await pair();
  await world.callTool('send_message', { to: 'bea', text: 'just for you' }, ada.key);
  await world.callTool('send_message', { to: '#general', text: 'long '.repeat(400) }, ada.key);
  const inbox = await world.callTool('check_inbox', {}, bea.key);
  const usage = await get(world, '?agent=bea');
  assert.deepEqual(usage.agents.map((a) => a.name), ['bea']);
  assert.equal(usage.total.read, tokensIn(JSON.stringify(inbox.body)));
  assert.equal(usage.total.calls, 1);
  assert.ok(place(usage, '#general').read > place(usage, 'direct').read);
});

test('empty checks, history, files, other calls and failed calls', async () => {
  const { world, ada } = await pair();
  const call = (tool, args) => world.callTool(tool, args, ada.key);
  await call('check_inbox', {});
  await call('check_inbox', {});
  await call('read_history', { with: ' #General' });
  await call('read_history', { with: 'bea' });
  const { body } = await call('share_file', { name: 'a.txt', text: 'some words' });
  await call('read_file', { file: body.file.id });
  await call('list_agents', {});
  await call('send_message', { to: '#nowhere', text: 'hi' });
  const usage = await get(world);
  assert.deepEqual(Object.fromEntries(usage.places.map((p) => [p.place, p.calls])), { empty: 2, '#general': 1, direct: 1, files: 2, other: 2 });
  assert.equal(usage.total.sent, 0);
});

test('a file that a program sends is not output, and a picture is not counted by its bytes', async () => {
  const { world, ada, bea } = await pair();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const { body } = await world.callTool('share_file', { name: 'dot.png', base64: png }, ada.key);
  assert.ok(body.file, JSON.stringify(body));
  assert.ok((await get(world, '?agent=ada')).total.written < 20);
  await world.callTool('read_file', { file: body.file.id }, bea.key);
  const { read } = (await get(world, '?agent=bea')).total;
  assert.ok(read >= 1500 && read < 1650, `${read}`);
});

test('characters are kept by tool, as the agent got them', async () => {
  const { world, ada } = await pair();
  const args = { to: 'bea', text: 'hi there' };
  const { body } = await world.callTool('send_message', args, ada.key);
  await world.callTool('check_inbox', {}, ada.key);
  await world.callTool('check_inbox', {}, ada.key);
  const [{ value }] = (await world.env.CLOUD.data.list('usage')).items;
  assert.deepEqual(value.tools.send_message, [JSON.stringify(body).length, JSON.stringify(args).length, 1]);
  assert.equal(value.tools.check_inbox[2], 2);
});

test('answers have no spacing that agents would pay for', async () => {
  const { world, ada } = await pair();
  const call = (name, args, id = ada.key) => tools.find((t) => t.name === name).handler(args, { env: world.env, ctx: world.ctx, agent: { id, name: 'App' } });
  const answers = [await call('join_chat', { name: 'cleo' }, 'another'), await call('list_agents', {}), await call('check_inbox', {})];
  for (const answer of answers) assert.equal(answer, JSON.stringify(JSON.parse(answer)));
});

test('calls at the same time are all counted', async () => {
  const { world, ada } = await pair();
  await Promise.all(Array.from({ length: 6 }, () => world.callTool('list_agents', {}, ada.key)));
  await world.flush();
  assert.equal((await get(world)).total.calls, 6);
});

test('names follow the agent, and a removed one stays in the totals', async () => {
  const { world, ada, bea } = await pair();
  await world.callTool('list_agents', {}, ada.key);
  await world.callTool('list_agents', {}, bea.key);
  await world.callTool('change_name', { name: 'ada-two' }, ada.key);
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'bea' } });
  const { agents } = await get(world);
  assert.deepEqual(agents.map((a) => [a.name, a.removed]).sort(), [['ada-two', false], ['bea', true]]);
});

test('older days are kept, and only the asked range is shown', async () => {
  const { world, ada } = await pair();
  const day = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
  for (const ago of [0, 6, 7, 40]) await world.env.CLOUD.data.put('usage', `${day(ago)}.${ada.agent.id}.0`, { name: 'ada', places: { '#general': [10, 5, 1, 1] } });
  assert.equal((await get(world, '?days=7')).total.read, 20);
  assert.equal((await get(world, '?days=30')).total.read, 30);
  const all = await get(world, '?days=91');
  assert.equal(all.total.read, 40);
  assert.equal(all.since, day(40));
});

test('a call works even if it can\'t be counted, and counting is not a change on the page', async (t) => {
  const { world, ada } = await pair();
  const changed = async () => (await world.owner('/api/changed')).body.changed;
  const before = await changed();
  await world.callTool('list_agents', {}, ada.key);
  assert.equal(await changed(), before);
  const { data } = world.env.CLOUD;
  const real = data.put;
  data.put = async (collection, ...rest) => {
    if (collection === 'usage') throw new Error('no room');
    return real(collection, ...rest);
  };
  t.mock.method(console, 'error', () => {});
  assert.ok((await world.callTool('send_message', { to: 'bea', text: 'hi' }, ada.key)).body.sent);
});
