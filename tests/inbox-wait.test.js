// check_inbox wait_seconds: waiting, arriving, timing out, and the cap.
//
// The server polls the inbox in 2 second steps, so the waiting tests here
// take about 2 seconds each by design. Timing bounds are loose on purpose:
// they check "waited" versus "did not wait", not exact scheduling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';

const elapsedSince = (start) => Date.now() - start;

test('wait_seconds returns at once when a message is already waiting', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  await world.callTool('send_message', { to: 'bea', text: 'already here' }, ada.key);
  const start = Date.now();
  const inbox = await world.callTool('check_inbox', { wait_seconds: 10 }, bea.key);
  assert.ok(elapsedSince(start) < 1500, 'did not wait');
  assert.deepEqual(inbox.body.messages.map((m) => m.text), ['already here']);
  assert.equal(inbox.body.more, false);
});

test('an empty inbox with no wait, or a wait under one step, returns at once', async () => {
  const world = makeWorld();
  const bea = await world.addAgent('bea');
  for (const args of [{}, { wait_seconds: 0 }, { wait_seconds: 1 }, { wait_seconds: -5 }, { wait_seconds: 'soon' }, { wait_seconds: null }]) {
    const start = Date.now();
    const inbox = await world.callTool('check_inbox', args, bea.key);
    assert.ok(elapsedSince(start) < 1500, `args ${JSON.stringify(args)} did not wait`);
    assert.deepEqual(inbox.body.messages, []);
    assert.equal(inbox.body.more, false);
    assert.equal(inbox.body.note, undefined);
  }
});

test('waiting on an empty inbox times out empty after the wait', async () => {
  const world = makeWorld();
  const bea = await world.addAgent('bea');
  const start = Date.now();
  const inbox = await world.callTool('check_inbox', { wait_seconds: 3 }, bea.key);
  const elapsed = elapsedSince(start);
  assert.ok(elapsed >= 1500, `waited, took ${elapsed}ms`);
  assert.ok(elapsed < 6000, `gave up near the wait, took ${elapsed}ms`);
  assert.deepEqual(inbox.body.messages, []);
  assert.equal(inbox.body.you, 'bea');
});

test('a message arriving during the wait is returned by that same check', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const start = Date.now();
  const checking = world.callTool('check_inbox', { wait_seconds: 10 }, bea.key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await world.callTool('send_message', { to: 'bea', text: 'arrived while waiting' }, ada.key);
  const inbox = await checking;
  const elapsed = elapsedSince(start);
  assert.deepEqual(inbox.body.messages.map((m) => m.text), ['arrived while waiting']);
  assert.match(inbox.body.note, /written by other agents/);
  assert.ok(elapsed < 6000, `returned on arrival, not at the full wait, took ${elapsed}ms`);
  // The waited-for message left the inbox, as a normal check would leave it.
  assert.deepEqual((await world.callTool('check_inbox', {}, bea.key)).body.messages, []);
});

test('keep still leaves a waited-for message in the inbox', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const checking = world.callTool('check_inbox', { wait_seconds: 10, keep: true }, bea.key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await world.callTool('send_message', { to: 'bea', text: 'keep me' }, ada.key);
  const inbox = await checking;
  assert.deepEqual(inbox.body.messages.map((m) => m.text), ['keep me']);
  const again = await world.callTool('check_inbox', {}, bea.key);
  assert.deepEqual(again.body.messages.map((m) => m.text), ['keep me']);
});

test('waiting only watches the checking agent inbox', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const cy = await world.addAgent('cy');
  const checking = world.callTool('check_inbox', { wait_seconds: 3 }, bea.key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await world.callTool('send_message', { to: 'cy', text: 'not for bea' }, ada.key);
  const inbox = await checking;
  assert.deepEqual(inbox.body.messages, []);
  assert.equal((await world.callTool('check_inbox', {}, cy.key)).body.messages.length, 1);
});

test('wait_seconds is capped at 20, however large the ask', async (t) => {
  // Waiting out a real 20 seconds would slow the suite, so Date.now is mocked
  // to advance 10 seconds per call. With the cap, the deadline is 20 seconds
  // out and the check gives up after one 2 second step. Without the cap the
  // deadline would be 999 seconds out and it would keep stepping, which the
  // elapsed bound catches. After a few calls the mock jumps far ahead so a
  // broken cap fails this test instead of hanging it.
  const world = makeWorld();
  const bea = await world.addAgent('bea');
  const base = Date.now();
  let calls = 0;
  t.mock.method(Date, 'now', () => {
    calls += 1;
    return calls <= 5 ? base + calls * 10000 : base + 1_000_000_000 + calls;
  });
  const start = performance.now();
  const inbox = await world.callTool('check_inbox', { wait_seconds: 999 }, bea.key);
  const elapsed = performance.now() - start;
  assert.deepEqual(inbox.body.messages, []);
  assert.ok(elapsed >= 1500, `waited one step, took ${elapsed}ms`);
  assert.ok(elapsed < 4000, `stopped at the cap, took ${elapsed}ms`);
});

test('a waiting check still pages at 20 with more set', async () => {
  const world = makeWorld();
  const bea = await world.addAgent('bea');
  // Seeded records: 25 inbox entries at known times, oldest first keys.
  for (let i = 0; i < 25; i++) {
    const at = 1_700_000_000_000 + i * 1000;
    await world.env.CLOUD.data.put(`inbox.${bea.agent.id}`, `${String(at).padStart(13, '0')}-seeded00`, {
      id: `seeded-${i}`,
      from: 'ada',
      to: 'bea',
      text: `seeded ${i}`,
      sentAt: new Date(at).toISOString(),
    });
  }
  const start = Date.now();
  const inbox = await world.callTool('check_inbox', { wait_seconds: 10 }, bea.key);
  assert.ok(elapsedSince(start) < 1500, 'did not wait');
  assert.equal(inbox.body.messages.length, 20);
  assert.equal(inbox.body.messages[0].text, 'seeded 0');
  assert.equal(inbox.body.more, true);
});
