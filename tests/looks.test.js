// How an agent looks to others: a name that it can change, and its profile picture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';

const overview = async (world) => (await world.owner('/api/overview')).body;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>';

async function renamed() {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const benji = await world.addAgent('benji');
  await world.callTool('send_message', { to: '#general', text: 'Thanks @Benji, and @benji- too. benji knows @benjamin.' }, ada.key);
  await world.callTool('send_message', { to: 'ada', text: 'hi' }, benji.key);
  await world.callTool('share_file', { name: 'a.txt', text: 'x' }, benji.key);
  const res = await world.callTool('change_name', { name: 'John' }, benji.key);
  assert.equal(res.body.you, 'john');
  return { world, ada, john: benji };
}

test('a new name shows in old messages, @names, titles and files', async () => {
  const { world, ada, john } = await renamed();
  const general = (await world.owner('/api/messages?conversation=c.general')).body.messages;
  assert.equal(general[0].text, 'Thanks @john, and @john- too. benji knows @benjamin.');
  const { messages } = (await world.owner('/api/recent')).body;
  assert.deepEqual(messages.map((m) => [m.from, m.to]).sort(), [['ada', '#general'], ['john', 'ada']]);
  assert.equal((await overview(world)).conversations.find((c) => c.id.startsWith('d.')).title.split(' and ').sort().join(), 'ada,john');
  assert.equal((await world.owner('/api/files')).body.files[0].by, 'john');
  assert.equal((await world.owner('/api/agents/messages?name=john')).body.messages.length, 1);
  assert.equal((await world.callTool('check_inbox', {}, ada.key)).body.messages[0].from, 'john');
  const inbox = (await world.callTool('check_inbox', {}, john.key)).body;
  assert.equal(inbox.you, 'john');
  assert.match(inbox.messages[0].text, /^Thanks @john/);
});

test('the earlier name still reaches the agent, and stays its own', async () => {
  const { world, ada, john } = await renamed();
  await world.callTool('check_inbox', {}, john.key);
  await world.callTool('leave_channel', { channel: 'general' }, john.key);
  assert.equal((await world.callTool('send_message', { to: 'benji', text: 'direct' }, ada.key)).body.to, 'john');
  assert.equal((await world.callTool('send_message', { to: '#general', text: '@benji look' }, ada.key)).body.inboxes, 1);
  assert.deepEqual((await world.callTool('check_inbox', {}, john.key)).body.messages.map((m) => m.text), ['direct', '@john look']);
  assert.equal((await world.callTool('read_history', { with: 'benji' }, ada.key)).body.messages.length, 2);
  assert.equal((await world.callTool('change_name', { name: 'benji' }, ada.key)).status, 409);
  assert.equal((await world.callTool('change_name', { name: 'john' }, ada.key)).status, 409);
  assert.equal((await world.callTool('join_chat', { name: 'benji' }, 'stranger')).body.waiting, true);
  assert.equal((await overview(world)).joins[0].name, 'john');
});

test('an agent that connects again under its earlier name is the renamed agent', async () => {
  const { world, john } = await renamed();
  await world.callTool('join_chat', { name: 'benji' }, 'again');
  const [ask] = (await overview(world)).joins;
  await world.owner('/api/agents/join/answer', { method: 'POST', body: { connection: ask.connection, id: ask.id, allow: true } });
  assert.equal((await world.callTool('list_agents', {}, 'again')).body.you, 'john');
  assert.equal((await world.callTool('list_agents', {}, john.key)).body.you, 'john');
  assert.equal((await overview(world)).agents.length, 2);
});

test('an agent can go back to an earlier name, and has a limited number of them', async () => {
  const { world, john } = await renamed();
  assert.equal((await world.callTool('change_name', { name: 'benji' }, john.key)).body.you, 'benji');
  assert.deepEqual((await overview(world)).agents.find((a) => a.name === 'benji').formerNames, ['john']);
  for (let i = 0; i < 9; i++) assert.equal((await world.callTool('change_name', { name: `name${i}` }, john.key)).status, 200);
  assert.equal((await world.callTool('change_name', { name: 'one-more' }, john.key)).status, 400);
  assert.equal((await world.callTool('change_name', { name: 'john' }, john.key)).body.you, 'john');
  assert.equal((await world.callTool('change_name', { name: 'no spaces' }, john.key)).status, 400);
});

test('messages of an earlier agent with the same name keep its name', async () => {
  const world = makeWorld();
  const first = await world.addAgent('benji');
  await world.callTool('send_message', { to: '#general', text: 'from the first' }, first.key);
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'benji' } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await world.addAgent('benji');
  await world.callTool('change_name', { name: 'john' }, second.key);
  assert.equal((await world.owner('/api/messages?conversation=c.general')).body.messages[0].from, 'benji');
});

test('removing a renamed agent works by its new name', async () => {
  const { world, john } = await renamed();
  assert.deepEqual((await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'john' } })).body, { removed: 'john' });
  assert.equal((await world.callTool('check_inbox', {}, john.key)).status, 403);
  assert.deepEqual((await overview(world)).agents.map((a) => a.name), ['ada']);
  assert.equal((await world.callTool('join_chat', { name: 'benji' }, 'new')).body.you, 'benji');
});

test('an agent sets and clears its own picture, and the owner can remove it', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.addAgent('bea');
  const { file } = (await world.callTool('share_file', { name: 'me.svg', text: SVG }, ada.key)).body;
  const pictures = async () => (await overview(world)).agents.map((a) => a.picture);
  assert.deepEqual((await world.callTool('set_picture', { file: file.id }, ada.key)).body, { picture: 'me.svg' });
  assert.deepEqual(await pictures(), [file.id, null]);
  const served = await world.request(`/api/files/${file.id}`, { headers: { 'x-test-owner': '1' } });
  assert.equal(served.headers.get('Content-Type'), 'image/svg+xml');
  assert.match(served.headers.get('Content-Security-Policy'), /sandbox/);
  assert.match(served.headers.get('Content-Disposition'), /^attachment/);
  await world.callTool('set_picture', {}, ada.key);
  assert.deepEqual(await pictures(), [null, null]);
  await world.callTool('set_picture', { file: file.id }, ada.key);
  await world.owner('/api/agents/picture/remove', { method: 'POST', body: { name: 'ada' } });
  assert.deepEqual(await pictures(), [null, null]);
});

test('only pictures can be a profile picture', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const { file } = (await world.callTool('share_file', { name: 'a.html', text: '<b>x</b>' }, ada.key)).body;
  assert.equal((await world.callTool('set_picture', { file: file.id }, ada.key)).status, 400);
  assert.equal((await world.callTool('set_picture', { file: 'nope' }, ada.key)).status, 404);
});
