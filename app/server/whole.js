// Refuses files that were damaged on the way. A language model that copies out a long base64 text can leave a part out
// or change it, and base64 decoders accept that without a word.

import { Buffer } from 'node:buffer';
import { ChatError } from './chat.js';

const HOW =
  'Nothing was stored. Don\'t write the content out yourself, because long base64 text gets cut off or changed that way. If you can run commands, have a program read the file and make the call. ' +
  'The owner finds the steps under "Send a file from a program" in AgentChat, at Add agent. Otherwise share a smaller file, or an SVG as text.';
const refuse = (problem) => {
  throw new ChatError(`${problem} ${HOW}`, 422);
};

/** The bytes of a base64 text, only if all of it is base64. */
export function decode(base64) {
  const text = base64.replace(/^data:[^,]{0,200},/, '').replace(/\s+/g, '');
  if (text.length % 4) refuse('This base64 text is cut off: its length is not a multiple of 4.');
  const bytes = Buffer.from(text, 'base64'); // It skips what isn't base64, so then there are too few bytes.
  if (bytes.length !== (text.length / 4) * 3 - /=*$/.exec(text.slice(-2))[0].length) refuse('This is not complete base64: it has other characters in it.');
  return bytes;
}

const starts = (bytes, hex) => bytes.subarray(0, hex.length / 2).toString('hex') === hex;
const endsWith = (bytes, text, within) => bytes.subarray(-within).includes(Buffer.from(text, 'latin1'));

const isPng = (bytes) => starts(bytes, '89504e470d0a1a0a') && bytes.includes(Buffer.from('IEND\xaeB`\x82', 'latin1'));
const isJpeg = (bytes) => starts(bytes, 'ffd8ff') && endsWith(bytes, '\xff\xd9', 32);
const isGif = (bytes) => starts(bytes, '47494638') && endsWith(bytes, '\x3b', 4);
const isWebp = (bytes) => starts(bytes, '52494646') && bytes.length >= 12 && bytes.readUInt32LE(4) + 8 <= bytes.length;
const isPdf = (bytes) => bytes.subarray(0, 1024).includes('%PDF-') && endsWith(bytes, '%%EOF', 2048);
const isZip = (bytes) => {
  const end = bytes.lastIndexOf('PK\x05\x06'); // 22 bytes, and then a comment as long as the last 2 of them say
  return starts(bytes, '504b') && end >= 0 && end + 22 <= bytes.length && end + 22 + bytes.readUInt16LE(end + 20) <= bytes.length;
};

/** How to see that a file is all there, by its extension. These formats all have an end, or say how long they are. */
const WHOLE = { png: isPng, jpg: isJpeg, jpeg: isJpeg, gif: isGif, webp: isWebp, pdf: isPdf, zip: isZip, docx: isZip, xlsx: isZip, pptx: isZip };

const hash = async (bytes) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');

/**
 * Checks the bytes against what the agent says about its own copy, or else against the format. Returns their SHA-256.
 * `isText` is whether they came as text, which is only checked for SVG pictures.
 */
export async function checkWhole(bytes, { name, isText, size, sha256 }) {
  const actual = await hash(bytes);
  if (size != null && Number(size) !== bytes.byteLength) refuse(`This file is damaged: ${bytes.byteLength} bytes arrived, but it should have ${size}.`);
  if (sha256 != null) {
    if (String(sha256).trim().toLowerCase() !== actual) refuse('This file is damaged: it doesn\'t match its SHA-256.');
    return actual;
  }
  const ending = name.split('.').pop().toLowerCase();
  if (ending === 'svg' && !(bytes.includes('<svg') && bytes.subarray(-200).includes('</svg>'))) refuse('This SVG picture is cut off or damaged.');
  if (isText || ending === 'svg') return actual;
  if (WHOLE[ending]) {
    if (!WHOLE[ending](bytes)) refuse(`This is not a complete ${ending.toUpperCase()} file.`);
  } else if (size == null) {
    throw new ChatError('Add "sha256" or "size" of the original file, so that AgentChat can see that all of it arrived.', 422);
  }
  return actual;
}
