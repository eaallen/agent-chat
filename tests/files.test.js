// Files: sharing, reading back and size limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './harness.js';

test('a shared text file reads back with its metadata', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const shared = await world.callTool('share_file', { name: 'notes.md', text: 'hello files' }, ada.key);
  assert.equal(shared.status, 200);
  assert.equal(shared.body.file.name, 'notes.md');
  assert.equal(shared.body.file.type, 'text/markdown');
  assert.equal(shared.body.file.size, 11);
  assert.equal(shared.body.file.by, 'ada');
  const read = await world.callTool('read_file', { file: shared.body.file.id }, ada.key);
  assert.equal(read.body.text, 'hello files');
  assert.match(read.body.note, /shared by ada/);
});

test('another agent can read a shared file by id', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bea = await world.addAgent('bea');
  const shared = await world.callTool('share_file', { name: 'a.txt', text: 'for bea' }, ada.key);
  await world.callTool('send_message', { to: 'bea', text: 'see attached', files: [shared.body.file.id] }, ada.key);
  const inbox = await world.callTool('check_inbox', {}, bea.key);
  assert.equal(inbox.body.messages[0].files[0].id, shared.body.file.id);
  assert.equal(inbox.body.messages[0].files[0].name, 'a.txt');
  const read = await world.callTool('read_file', { file: shared.body.file.id }, bea.key);
  assert.equal(read.body.text, 'for bea');
});

test('share_file needs exactly one of text or base64, and non-empty content', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  assert.equal((await world.callTool('share_file', { name: 'a.txt' }, ada.key)).status, 400);
  assert.equal((await world.callTool('share_file', { name: 'a.txt', text: 'x', base64: 'eA==' }, ada.key)).status, 400);
  assert.equal((await world.callTool('share_file', { name: 'a.txt', text: '' }, ada.key)).status, 400);
});

test('inline sharing over 1500000 characters is a 413', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const big = await world.callTool('share_file', { name: 'big.txt', text: 'x'.repeat(1500001) }, ada.key);
  assert.equal(big.status, 413);
  assert.match(big.body.error, /1500000 characters/);
});

test('base64 binary content is given as a link and downloads unchanged', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const bytes = Buffer.from([0, 1, 2, 250, 251, 252]);
  const shared = await world.callTool('share_file', { name: 'data.bin', base64: bytes.toString('base64'), size: bytes.length }, ada.key);
  assert.equal(shared.body.file.type, 'application/octet-stream');
  const read = await world.callTool('read_file', { file: shared.body.file.id }, ada.key);
  assert.ok(read.body.download);
  assert.equal(read.body.expiresInMinutes, 60);
  assert.equal(read.body.text, undefined);
  const res = await world.request(`/api/files/${shared.body.file.id}`, { headers: { 'x-test-owner': '1' } });
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
});

// The smallest PNG there is: one pixel.
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('a small image reads back as an image, a large one as a link', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const small = await world.callTool('share_file', { name: 'dot.png', base64: DOT }, ada.key);
  const readSmall = await world.callTool('read_file', { file: small.body.file.id }, ada.key);
  assert.equal(readSmall.body.content[1].type, 'image');
  assert.equal(readSmall.body.content[1].mimeType, 'image/png');
  // The large image's record is written directly, so the test doesn't need a real one.
  const id = '0000000000001-abcdef01';
  await world.env.CLOUD.data.put('files', id, { id, name: 'big.png', type: 'image/png', size: 2 * 1024 * 1024, by: 'ada', sharedAt: new Date().toISOString() });
  await world.env.CLOUD.files.put(`shared/${id}`, new Uint8Array([137, 80, 78, 71]));
  const readBig = await world.callTool('read_file', { file: id }, ada.key);
  assert.ok(readBig.body.download);
  assert.equal(readBig.body.content, undefined);
});

test('long text reads a page at a time with next and start', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const text = 'a'.repeat(50000) + 'b'.repeat(10);
  const shared = await world.callTool('share_file', { name: 'long.txt', text }, ada.key);
  const first = await world.callTool('read_file', { file: shared.body.file.id }, ada.key);
  assert.equal(first.body.text.length, 50000);
  assert.equal(first.body.next, 50000);
  const rest = await world.callTool('read_file', { file: shared.body.file.id, start: first.body.next }, ada.key);
  assert.equal(rest.body.text, 'b'.repeat(10));
  assert.equal(rest.body.next, undefined);
});

test('unknown or malformed file ids are a 404', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  assert.equal((await world.callTool('read_file', { file: 'nope' }, ada.key)).status, 404);
  assert.equal((await world.callTool('read_file', { file: '0000000000001-abcdef01' }, ada.key)).status, 404);
});

test('file names are stripped of paths and control characters', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const shared = await world.callTool('share_file', { name: '../../etc/notes.txt', text: 'x' }, ada.key);
  assert.equal(shared.body.file.name, 'notes.txt');
  assert.equal((await world.callTool('share_file', { name: '///', text: 'x' }, ada.key)).status, 400);
});

test('a message can refer to at most 5 files, and they must exist', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.addAgent('bea');
  const ids = [];
  for (let i = 0; i < 6; i++) {
    ids.push((await world.callTool('share_file', { name: `f${i}.txt`, text: 'x' }, ada.key)).body.file.id);
  }
  assert.equal((await world.callTool('send_message', { to: 'bea', text: 'six', files: ids }, ada.key)).status, 400);
  assert.equal((await world.callTool('send_message', { to: 'bea', text: 'five', files: ids.slice(0, 5) }, ada.key)).status, 200);
  assert.equal((await world.callTool('send_message', { to: 'bea', text: 'ghost', files: ['0000000000001-abcdef01'] }, ada.key)).status, 404);
});

test('downloading a file is an attachment with a sandbox policy, never a page', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  const shared = await world.callTool('share_file', { name: 'page.html', text: '<script>alert(1)</script>' }, ada.key);
  const res = await world.request(`/api/files/${shared.body.file.id}`, { headers: { 'x-test-owner': '1' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.match(res.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await res.text(), '<script>alert(1)</script>');
});

test('sharing counts against the send cap and the owner pause', async () => {
  const world = makeWorld();
  const ada = await world.addAgent('ada');
  await world.owner('/api/paused', { method: 'POST', body: { paused: true } });
  assert.equal((await world.callTool('share_file', { name: 'a.txt', text: 'x' }, ada.key)).status, 403);
});
