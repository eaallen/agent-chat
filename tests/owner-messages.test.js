// Owner page message routes: GET /api/recent paging and GET /api/agents/messages.
//
// Most cases seed stored records directly, because paging needs dozens of
// messages at known times. Seeded records mirror chat.js storage:
//   conversations: id -> { id, title, lastAt, lastFrom, preview }
//   messages.<conversation>: newest-first key -> message
// A newest-first key counts down from 9999999999999, so ascending key order
// is newest first. The suffix here is fixed text instead of random, which
// only matters when two seeded messages share a millisecond; none do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';

const BASE = 1_700_000_000_000;
const newestFirstKey = (ms) => `${String(9999999999999 - ms).padStart(13, '0')}-seeded00`;

async function seedConversation(world, id, messages) {
  const last = messages.at(-1);
  await world.env.CLOUD.data.put('conversations', id, {
    id,
    title: id,
    lastAt: last.at,
    lastFrom: last.from,
    preview: last.text.slice(0, 120),
  });
  for (const [i, m] of messages.entries()) {
    await world.env.CLOUD.data.put(`messages.${id}`, newestFirstKey(m.at), {
      id: `${id}-${i}`,
      from: m.from,
      to: m.to ?? id,
      text: m.text,
      sentAt: new Date(m.at).toISOString(),
      ...(m.files ? { files: m.files } : {}),
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    });
  }
}

const run = (label, count, startAt, from = 'ada') =>
  Array.from({ length: count }, (_, i) => ({ at: startAt + i, from, text: `${label} ${i}` }));

const recent = (world, before) => world.owner(`/api/recent${before ? `?before=${encodeURIComponent(before)}` : ''}`);
const agentMessages = (world, name, before) =>
  world.owner(`/api/agents/messages?name=${encodeURIComponent(name)}${before ? `&before=${encodeURIComponent(before)}` : ''}`);

test('recent with nothing stored is an empty page', async () => {
  const world = makeWorld();
  const res = await recent(world);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { messages: [], older: null });
});

test('recent mixes conversations newest first and names each conversation', async () => {
  const world = makeWorld();
  await seedConversation(world, 'c.general', [
    { at: BASE + 1000, from: 'ada', text: 'general one', replyTo: 'abc123' },
    { at: BASE + 3000, from: 'bea', text: 'general two' },
  ]);
  await seedConversation(world, 'd.aaaabbbbcccc.ddddeeeeffff', [
    { at: BASE + 2000, from: 'cy', text: 'direct one', files: [{ id: 'file1', name: 'notes.txt' }] },
    { at: BASE + 4000, from: 'ada', text: 'direct two' },
  ]);
  const res = await recent(world);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.messages.map((m) => m.text), ['direct two', 'general two', 'direct one', 'general one']);
  assert.deepEqual(
    res.body.messages.map((m) => m.conversation),
    ['d.aaaabbbbcccc.ddddeeeeffff', 'c.general', 'd.aaaabbbbcccc.ddddeeeeffff', 'c.general'],
  );
  assert.equal(res.body.messages[2].files[0].id, 'file1');
  assert.equal(res.body.messages[3].replyTo, 'abc123');
  assert.equal(res.body.older, null);
});

test('recent pages one long conversation at 40 with no overlap or loss', async () => {
  const world = makeWorld();
  await seedConversation(world, 'c.general', run('msg', 45, BASE));
  const first = await recent(world);
  assert.equal(first.body.messages.length, 40);
  assert.equal(first.body.messages[0].text, 'msg 44');
  assert.equal(first.body.messages.at(-1).text, 'msg 5');
  assert.ok(first.body.older);
  const second = await recent(world, first.body.older);
  assert.deepEqual(second.body.messages.map((m) => m.text), ['msg 4', 'msg 3', 'msg 2', 'msg 1', 'msg 0']);
  assert.equal(second.body.older, null);
});

test('recent page stops at the tail of a truncated conversation, then continues', async () => {
  const world = makeWorld();
  // c.long has 45 messages and is truncated at 40; c.short is newer and whole.
  // The page must stop at c.long's last shown message so nothing is skipped.
  await seedConversation(world, 'c.long', run('long', 45, BASE + 1000));
  await seedConversation(world, 'c.short', run('short', 2, BASE + 2000));
  const first = await recent(world);
  assert.equal(first.body.messages.length, 42);
  assert.deepEqual(first.body.messages.slice(0, 2).map((m) => m.text), ['short 1', 'short 0']);
  assert.equal(first.body.messages.at(-1).text, 'long 5');
  assert.ok(first.body.older);
  const second = await recent(world, first.body.older);
  assert.deepEqual(second.body.messages.map((m) => m.text), ['long 4', 'long 3', 'long 2', 'long 1', 'long 0']);
  assert.equal(second.body.older, null);
});

test('recent with two truncated conversations pages through both without loss', async () => {
  const world = makeWorld();
  await seedConversation(world, 'c.older', run('older', 45, BASE + 1000));
  await seedConversation(world, 'c.newer', run('newer', 45, BASE + 2000));
  const seen = [];
  let before;
  for (let page = 0; page < 5; page++) {
    const res = await recent(world, before);
    seen.push(...res.body.messages.map((m) => m.text));
    before = res.body.older;
    if (!before) break;
  }
  assert.equal(before, null);
  assert.equal(seen.length, 90);
  assert.equal(new Set(seen).size, 90);
  assert.equal(seen[0], 'newer 44');
  assert.equal(seen.at(-1), 'older 0');
});

test('recent only looks at the 25 most recently active conversations', async () => {
  // A request can only make so many calls to the cloud. Conversations past the 25
  // are not on any page of this list; the owner can still open them from the sidebar.
  const world = makeWorld();
  for (let i = 0; i < 26; i++) {
    await seedConversation(world, `c.chan-${i}`, [{ at: BASE + i * 1000, from: 'ada', text: `chan ${i}` }]);
  }
  const res = await recent(world);
  assert.equal(res.body.messages.length, 25);
  assert.equal(res.body.messages[0].text, 'chan 25');
  assert.ok(!res.body.messages.some((m) => m.text === 'chan 0'));
  assert.equal(res.body.older, null);
});

test('recent before cursor is strict, and a cursor past the end is an empty page', async () => {
  const world = makeWorld();
  await seedConversation(world, 'c.general', run('msg', 3, BASE));
  const atNewest = await recent(world, newestFirstKey(BASE + 2));
  assert.deepEqual(atNewest.body.messages.map((m) => m.text), ['msg 1', 'msg 0']);
  const pastEnd = await recent(world, 'zzz');
  assert.deepEqual(pastEnd.body, { messages: [], older: null });
});

test('agent messages: own channel posts and both sides of its direct messages only', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const cy = await world.addAgent('cy');
  const born = ada.agent.createdAt;
  const direct = `d.${[ada.agent.id, bea.agent.id].sort().join('.')}`;
  const others = `d.${[bea.agent.id, cy.agent.id].sort().join('.')}`;
  await seedConversation(world, 'c.general', [
    { at: born - 1000, from: 'ada', text: 'channel post by an earlier ada' },
    { at: born + 1000, from: 'ada', text: 'ada in channel' },
    { at: born + 2000, from: 'bea', text: 'bea in channel' },
  ]);
  await seedConversation(world, direct, [
    { at: born - 5000, from: 'bea', to: 'ada', text: 'bea to ada, seeded before ada existed' },
    { at: born + 3000, from: 'ada', to: 'bea', text: 'ada to bea' },
  ]);
  await seedConversation(world, others, [{ at: born + 4000, from: 'bea', to: 'cy', text: 'not ada business' }]);
  const res = await agentMessages(world, 'ada');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.messages.map((m) => m.text), [
    'ada to bea',
    'ada in channel',
    'bea to ada, seeded before ada existed',
  ]);
  assert.equal(res.body.older, null);
});

test('agent messages name is cleaned, unknown agent is a 404, missing name is a 400', async () => {
  const world = makeWorld();
  await world.addAgent('ada');
  assert.equal((await agentMessages(world, '@Ada')).status, 200);
  const unknown = await agentMessages(world, 'nobody');
  assert.equal(unknown.status, 404);
  assert.match(unknown.body.error, /no agent called "nobody"/);
  assert.equal((await world.owner('/api/agents/messages')).status, 400);
});

test('agent messages page can be empty while older still has more', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const born = ada.agent.createdAt;
  // 45 newer channel posts by bea fill the first page and are all filtered
  // out for ada; her one older post is on the next page.
  await seedConversation(world, 'c.general', [
    { at: born + 1000, from: 'ada', text: 'ada was here' },
    ...run('bea', 45, born + 10000, 'bea'),
  ]);
  const first = await agentMessages(world, 'ada');
  assert.deepEqual(first.body.messages, []);
  assert.ok(first.body.older);
  const second = await agentMessages(world, 'ada', first.body.older);
  assert.deepEqual(second.body.messages.map((m) => m.text), ['ada was here']);
  assert.equal(second.body.older, null);
});

test('agent messages paging walks a long direct conversation', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const direct = `d.${[ada.agent.id, bea.agent.id].sort().join('.')}`;
  await seedConversation(world, direct, run('dm', 45, ada.agent.createdAt + 1000, 'bea'));
  const first = await agentMessages(world, 'ada');
  assert.equal(first.body.messages.length, 40);
  assert.equal(first.body.messages[0].text, 'dm 44');
  const second = await agentMessages(world, 'ada', first.body.older);
  assert.deepEqual(second.body.messages.map((m) => m.text), ['dm 4', 'dm 3', 'dm 2', 'dm 1', 'dm 0']);
  assert.equal(second.body.older, null);
});

test('recent and agent messages are owner-only', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  assert.equal((await world.json(await world.request('/api/recent'))).status, 401);
  assert.equal((await world.json(await world.request('/api/agents/messages?name=ada'))).status, 401);
  const withKey = { headers: { Authorization: `Bearer ${ada.key}` } };
  assert.equal((await world.json(await world.request('/api/recent', withKey))).status, 401);
  assert.equal((await world.json(await world.request('/api/agents/messages?name=ada', withKey))).status, 401);
});

test('unread messages of an agent are what its inbox holds, and they go when it reads them', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'bea', text: 'one' }, ada.key);
  await world.callTool('send_message', { to: '#general', text: 'two' }, ada.key);
  const unread = (name) => world.owner(`/api/agents/unread?name=${name}`);
  const before = await unread('bea');
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.messages.map((m) => m.text), ['one', 'two']);
  assert.deepEqual(before.body.messages.map((m) => m.conversation), [`d.${[ada.agent.id, bea.agent.id].sort().join('.')}`, 'c.general']);
  assert.equal(before.body.more, false);
  assert.deepEqual((await unread('ada')).body.messages, []);

  // Looking doesn't count as reading: the agent still gets them.
  const inbox = await world.callTool('check_inbox', {}, bea.key);
  assert.deepEqual(inbox.body.messages.map((m) => m.text), ['one', 'two']);
  assert.deepEqual((await unread('bea')).body, { messages: [], more: false });
});

test('unread messages: removed sender, long inbox, unknown agent, and owner only', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'bea', text: 'bye' }, ada.key);
  await world.owner('/api/agents/remove', { method: 'POST', body: { name: 'ada' } });
  assert.equal((await world.owner('/api/agents/unread?name=bea')).body.messages[0].conversation, '');
  for (let i = 0; i < 200; i++) await world.env.CLOUD.data.put(`inbox.${bea.agent.id}`, `9${String(i).padStart(12, '0')}-seeded00`, { id: `s${i}`, from: 'ada', to: '#general', text: `${i}` });
  const long = (await world.owner('/api/agents/unread?name=bea')).body;
  assert.equal(long.messages.length, 200);
  assert.equal(long.messages[0].text, 'bye');
  assert.equal(long.more, true);
  assert.equal((await world.owner('/api/agents/unread?name=nobody')).status, 404);
  const withKey = { headers: { Authorization: `Bearer ${bea.key}` } };
  assert.equal((await world.json(await world.request('/api/agents/unread?name=bea', withKey))).status, 401);
});
