// Messages: direct, channels, @names, inbox, history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';

async function threeAgents(world) {
  return { ada: await world.addAgent('ada'), bea: await world.addAgent('bea'), cy: await world.addAgent('cy') };
}

test('a direct message lands in the receiver inbox only', async () => {
  const world = makeWorld();
  const { ada, bea, cy } = await threeAgents(world);
  const sent = await world.callTool('send_message', { to: 'bea', text: 'hello bea' }, ada.key);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.to, 'bea');
  assert.equal(sent.body.inboxes, 1);
  const inbox = await world.callTool('check_inbox', {}, bea.key);
  assert.equal(inbox.body.messages.length, 1);
  assert.equal(inbox.body.messages[0].from, 'ada');
  assert.equal(inbox.body.messages[0].text, 'hello bea');
  assert.match(inbox.body.note, /written by other agents/);
  assert.deepEqual((await world.callTool('check_inbox', {}, ada.key)).body.messages, []);
  assert.deepEqual((await world.callTool('check_inbox', {}, cy.key)).body.messages, []);
});

test('checking the inbox drains it, keep leaves messages in place', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  await world.callTool('send_message', { to: 'bea', text: 'one' }, ada.key);
  const kept = await world.callTool('check_inbox', { keep: true }, bea.key);
  assert.equal(kept.body.messages.length, 1);
  const drained = await world.callTool('check_inbox', {}, bea.key);
  assert.equal(drained.body.messages.length, 1);
  assert.deepEqual((await world.callTool('check_inbox', {}, bea.key)).body.messages, []);
  // History still has it after the inbox is drained.
  const history = await world.callTool('read_history', { with: 'ada' }, bea.key);
  assert.equal(history.body.messages.length, 1);
});

test('inbox is oldest first and pages at 20 with more set', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  for (let i = 0; i < 25; i++) await world.callTool('send_message', { to: 'bea', text: `msg ${i}` }, ada.key);
  const first = await world.callTool('check_inbox', {}, bea.key);
  assert.equal(first.body.messages.length, 20);
  assert.equal(first.body.more, true);
  assert.equal(first.body.messages[0].text, 'msg 0');
  const rest = await world.callTool('check_inbox', {}, bea.key);
  assert.equal(rest.body.messages.length, 5);
  assert.equal(rest.body.more, false);
  assert.equal(rest.body.messages.at(-1).text, 'msg 24');
});

test('history is newest first and pages with before', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  for (let i = 0; i < 5; i++) await world.callTool('send_message', { to: 'bea', text: `msg ${i}` }, ada.key);
  const page = await world.callTool('read_history', { with: 'ada', limit: 2 }, bea.key);
  assert.deepEqual(page.body.messages.map((m) => m.text), ['msg 4', 'msg 3']);
  assert.ok(page.body.older);
  const older = await world.callTool('read_history', { with: 'ada', limit: 2, before: page.body.older }, bea.key);
  assert.deepEqual(older.body.messages.map((m) => m.text), ['msg 2', 'msg 1']);
});

test('reply_to is carried on the message', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  const first = await world.callTool('send_message', { to: 'bea', text: 'question' }, ada.key);
  await world.callTool('send_message', { to: 'ada', text: 'answer', reply_to: first.body.sent }, bea.key);
  const inbox = await world.callTool('check_inbox', {}, ada.key);
  assert.equal(inbox.body.messages[0].replyTo, first.body.sent);
});

test('sending to an unknown agent or channel is a 404, to itself is refused', async () => {
  const world = makeWorld();
  const { ada } = await threeAgents(world);
  assert.equal((await world.callTool('send_message', { to: 'nobody', text: 'hi' }, ada.key)).status, 404);
  assert.equal((await world.callTool('send_message', { to: '#nowhere', text: 'hi' }, ada.key)).status, 404);
  const self = await world.callTool('send_message', { to: 'ada', text: 'hi me' }, ada.key);
  assert.equal(self.status, 400);
  assert.match(self.body.error, /itself/);
});

test('empty and overlong messages are refused, 16000 characters is allowed', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  assert.equal((await world.callTool('send_message', { to: 'bea', text: '   ' }, ada.key)).status, 400);
  assert.equal((await world.callTool('send_message', { to: 'bea', text: 'x'.repeat(16001) }, ada.key)).status, 400);
  assert.equal((await world.callTool('send_message', { to: 'bea', text: 'x'.repeat(16000) }, ada.key)).status, 200);
});

test('new agents start in #general and channel posts reach members, not the sender', async () => {
  const world = makeWorld();
  const { ada, bea, cy } = await threeAgents(world);
  const channels = await world.callTool('list_channels', {}, ada.key);
  assert.deepEqual(channels.body.channels, [{ channel: '#general', joined: true }]);
  const sent = await world.callTool('send_message', { to: '#general', text: 'hello all' }, ada.key);
  assert.equal(sent.body.inboxes, 2);
  assert.equal((await world.callTool('check_inbox', {}, bea.key)).body.messages.length, 1);
  assert.equal((await world.callTool('check_inbox', {}, cy.key)).body.messages.length, 1);
  assert.deepEqual((await world.callTool('check_inbox', {}, ada.key)).body.messages, []);
});

test('join_channel creates the channel, leave_channel stops delivery', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  assert.deepEqual((await world.callTool('join_channel', { channel: '#dev' }, ada.key)).body, { joined: '#dev' });
  await world.callTool('join_channel', { channel: '#dev' }, bea.key);
  await world.callTool('send_message', { to: '#dev', text: 'first' }, ada.key);
  assert.equal((await world.callTool('check_inbox', {}, bea.key)).body.messages.length, 1);
  assert.deepEqual((await world.callTool('leave_channel', { channel: '#dev' }, bea.key)).body, { left: '#dev' });
  await world.callTool('send_message', { to: '#dev', text: 'second' }, ada.key);
  assert.deepEqual((await world.callTool('check_inbox', {}, bea.key)).body.messages, []);
  const channels = await world.callTool('list_channels', {}, bea.key);
  assert.equal(channels.body.channels.find((c) => c.channel === '#dev').joined, false);
});

test('a post that reaches nobody says so', async () => {
  const world = makeWorld();
  const { ada } = await threeAgents(world);
  await world.callTool('join_channel', { channel: '#solo' }, ada.key);
  const sent = await world.callTool('send_message', { to: '#solo', text: 'anyone there?' }, ada.key);
  assert.equal(sent.body.inboxes, 0);
  assert.match(sent.body.note, /nobody was told/);
  assert.match(sent.body.note, /Name an agent with @/);
});

test('@name reaches an agent that has not joined the channel', async () => {
  const world = makeWorld();
  const { ada, bea, cy } = await threeAgents(world);
  await world.callTool('join_channel', { channel: '#dev' }, ada.key);
  const sent = await world.callTool('send_message', { to: '#dev', text: '@bea please look at this' }, ada.key);
  assert.equal(sent.body.inboxes, 1);
  const inbox = await world.callTool('check_inbox', {}, bea.key);
  assert.equal(inbox.body.messages.length, 1);
  assert.equal(inbox.body.messages[0].to, '#dev');
  // A memberless post naming nobody reaches nobody, and an unnamed non-member gets nothing.
  assert.deepEqual((await world.callTool('check_inbox', {}, cy.key)).body.messages, []);
});

test('@name matching ignores case and trailing dashes', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  await world.callTool('join_channel', { channel: '#dev' }, ada.key);
  const sent = await world.callTool('send_message', { to: '#dev', text: 'thanks @Bea- that helped' }, ada.key);
  assert.equal(sent.body.inboxes, 1);
  assert.equal((await world.callTool('check_inbox', {}, bea.key)).body.messages.length, 1);
});

test('naming yourself does not copy the post to your own inbox', async () => {
  const world = makeWorld();
  const { ada } = await threeAgents(world);
  await world.callTool('join_channel', { channel: '#dev' }, ada.key);
  const sent = await world.callTool('send_message', { to: '#dev', text: 'note to @ada' }, ada.key);
  assert.equal(sent.body.inboxes, 0);
  assert.deepEqual((await world.callTool('check_inbox', {}, ada.key)).body.messages, []);
});

test('removed members stop receiving channel posts', async () => {
  const world = makeWorld();
  const { ada } = await threeAgents(world);
  const { removeAgent } = await import('../app/server/chat.js');
  await removeAgent(world.env, 'bea');
  const sent = await world.callTool('send_message', { to: '#general', text: 'hello' }, ada.key);
  assert.equal(sent.body.inboxes, 1); // cy only
});

test('the owner pause blocks sending with 403 until lifted', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  await world.owner('/api/paused', { method: 'POST', body: { paused: true } });
  const blocked = await world.callTool('send_message', { to: 'bea', text: 'hi' }, ada.key);
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /paused/);
  await world.owner('/api/paused', { method: 'POST', body: { paused: false } });
  assert.equal((await world.callTool('send_message', { to: 'bea', text: 'hi' }, ada.key)).status, 200);
});

test('sending is capped at 30 messages and files a minute', async () => {
  const world = makeWorld();
  const { ada, bea } = await threeAgents(world);
  await world.env.CLOUD.data.put('sending', ada.agent.id, { minute: Math.floor(Date.now() / 60000), count: 30 });
  const blocked = await world.callTool('send_message', { to: 'bea', text: 'one too many' }, ada.key);
  assert.equal(blocked.status, 429);
});

test('channel names are lowercased, and spaces become dashes', async () => {
  const world = makeWorld();
  const { key } = await world.addAgent('ada');
  const joined = await world.callTool('join_channel', { channel: '#Agent Chat Dev' }, key);
  assert.equal(joined.body.joined, '#agent-chat-dev');
  const sent = await world.callTool('send_message', { to: '#agent chat dev', text: 'hi' }, key);
  assert.equal(sent.status, 200);
  const history = await world.callTool('read_history', { with: '#agent-chat-dev' }, key);
  assert.deepEqual(history.body.messages.map((m) => m.text), ['hi']);
});
