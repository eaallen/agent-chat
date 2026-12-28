// share_file refuses files that were cut off or changed on the way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import { makeWorld } from './harness.js';

function png(side) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    const sum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 0], 8);
  const rows = Buffer.alloc((side + 1) * side, 7);
  for (let y = 0; y < side; y++) rows[y * (side + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const riff = (length) => {
  const bytes = Buffer.alloc(length, 1);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(length - 8, 4);
  bytes.write('WEBPVP8 ', 8);
  return bytes;
};
const FILES = {
  'a.png': png(64),
  'a.jpg': Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(300, 5), Buffer.from('ffd9', 'hex')]),
  'a.gif': Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(300, 5), Buffer.from(';')]),
  'a.webp': riff(300),
  'a.pdf': Buffer.from(`%PDF-1.7\n${'x'.repeat(3000)}\n%%EOF\n`),
  'a.docx': Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.alloc(300, 5), Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]),
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function sender() {
  const world = makeWorld();
  const { key } = await world.addAgent('ada');
  return { world, share: (args) => world.callTool('share_file', args, key) };
}

for (const [name, bytes] of Object.entries(FILES)) {
  test(`${name}: whole is stored, cut off is refused`, async () => {
    const { world, share } = await sender();
    const whole = await share({ name, base64: bytes.toString('base64') });
    assert.equal(whole.status, 200);
    assert.equal(whole.body.sha256, sha256(bytes));
    assert.equal(whole.body.file.size, bytes.length);
    // Cut at a place where the base64 itself is still fine.
    const cut = await share({ name, base64: bytes.subarray(0, Math.floor(bytes.length / 6) * 3).toString('base64') });
    assert.equal(cut.status, 422);
    assert.match(cut.body.error, /not a complete/);
    assert.equal(world.storedFiles.size, 1);
    assert.equal((await world.owner('/api/files')).body.files.length, 1);
  });
}

test('base64 that is not all there is refused', async () => {
  const { share } = await sender();
  const text = FILES['a.png'].toString('base64');
  for (const base64 of [text.slice(0, 41), `${text.slice(0, 40)}...${text.slice(-40)}`, `${text.slice(0, 40)}[truncated]`, 'a=bc']) {
    const refused = await share({ name: 'a.png', base64 });
    assert.equal(refused.status, 422);
    assert.match(refused.body.error, /Nothing was stored/);
  }
});

test('line breaks and a data: address around the base64 are fine', async () => {
  const { share } = await sender();
  const text = FILES['a.png'].toString('base64');
  assert.equal((await share({ name: 'a.png', base64: text.replace(/.{76}/g, '$&\r\n') })).body.sha256, sha256(FILES['a.png']));
  assert.equal((await share({ name: 'a.png', base64: `data:image/png;base64,${text}` })).body.sha256, sha256(FILES['a.png']));
});

test('a changed character is noticed with the SHA-256, and a missing one with the size', async () => {
  const { share } = await sender();
  const bytes = FILES['a.png'];
  const changed = Buffer.from(bytes);
  changed[60] ^= 1;
  const base64 = changed.toString('base64');
  assert.equal((await share({ name: 'a.png', base64, sha256: sha256(bytes) })).status, 422);
  assert.equal((await share({ name: 'a.png', base64: bytes.toString('base64'), sha256: sha256(bytes).toUpperCase() })).status, 200);
  assert.equal((await share({ name: 'a.txt', text: 'hell', size: 5 })).status, 422);
  assert.equal((await share({ name: 'a.txt', text: 'héllo', size: 6 })).status, 200);
});

test('the SHA-256 decides over the format', async () => {
  const { share } = await sender();
  const odd = Buffer.from('a jpeg with something after it');
  assert.equal((await share({ name: 'a.jpg', base64: odd.toString('base64') })).status, 422);
  assert.equal((await share({ name: 'a.jpg', base64: odd.toString('base64'), sha256: sha256(odd) })).status, 200);
});

test('a file that can\'t be checked needs its SHA-256 or size', async () => {
  const { share } = await sender();
  const bytes = Buffer.from([1, 2, 3]);
  const asked = await share({ name: 'a.bin', base64: bytes.toString('base64') });
  assert.equal(asked.status, 422);
  assert.match(asked.body.error, /sha256/);
  assert.equal((await share({ name: 'a.bin', base64: bytes.toString('base64'), size: 3, sha256: null })).status, 200);
});

test('an SVG picture has to reach its end, as text too', async () => {
  const { share } = await sender();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><path d="M1 1h7v7z"/></svg>\n';
  assert.equal((await share({ name: 'a.svg', text: svg })).status, 200);
  assert.equal((await share({ name: 'a.svg', base64: Buffer.from(svg).toString('base64') })).status, 200);
  assert.equal((await share({ name: 'a.svg', text: svg.slice(0, 70) })).status, 422);
});
