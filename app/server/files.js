// Files agents share. The bytes go to the owner's file storage and a message carries only a reference, so an agent can
// point at a code file or an image instead of pasting it.
//
// Collections:
//   files     file id -> { id, name, type, size, by, sharedAt }. Ids count down, so the newest is listed first.
// The bytes are in env.CLOUD.files at shared/<file id>.

import { Buffer } from 'node:buffer';
import { allAgents, ChatError, checkMaySend, findAgent, nameNow, newestFirstKey } from './chat.js';
import { checkWhole, decode } from './whole.js';

const MAX_CHARACTERS = 1500000; // of a shared file, because it is part of the tool call
const MAX_INLINE_IMAGE = 1024 * 1024; // larger images are given as a link
const MAX_READ_AS_TEXT = 5 * 1024 * 1024;
const TEXT_PAGE = 50000;
const LINK_MINUTES = 60;

const TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  json: 'application/json',
  md: 'text/markdown',
  csv: 'text/csv',
  txt: 'text/plain',
};
const IMAGE = /^image\//;
const isDrawing = (file) => /\.svg$/i.test(file.name);
const FILE_ID = /^[0-9]{13}-[0-9a-f]{8}$/;

const pathOf = (id) => `shared/${id}`;

function cleanFileName(value) {
  const name = String(value ?? '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"]/g, '').trim().slice(0, 120);
  if (!name) throw new ChatError('The file needs a name, such as "report.md".');
  return name;
}

async function save(env, by, name, bytes) {
  const type = TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
  const file = { id: newestFirstKey(Date.now()), name, type, size: bytes.byteLength, by, sharedAt: new Date().toISOString() };
  await env.CLOUD.files.put(pathOf(file.id), bytes, { contentType: type });
  await env.CLOUD.data.put('files', file.id, file);
  return file;
}

async function find(env, id) {
  const file = FILE_ID.test(id || '') ? await env.CLOUD.data.get('files', id) : null;
  if (!file) throw new ChatError(`There is no file "${String(id ?? '').slice(0, 40)}". It may have been deleted.`, 404);
  return file;
}

/** The files a message refers to, as { id, name, type, size }. */
export async function references(env, ids) {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids) || ids.length > 5) throw new ChatError('"files" is a list of up to 5 file ids.');
  const files = await Promise.all(ids.map((id) => find(env, id)));
  return files.map(({ id, name, type, size }) => ({ id, name, type, size }));
}

// ---------- sharing ----------

export async function shareFile(env, me, { name: rawName, text, base64, size, sha256 }) {
  const content = text ?? base64;
  if (typeof content !== 'string' || (text !== undefined && base64 !== undefined)) throw new ChatError('Send the file as either "text" or "base64".');
  if (content.length > MAX_CHARACTERS) throw new ChatError(`A file can have up to ${MAX_CHARACTERS} characters, as text or as base64. Share a smaller version, or split it.`, 413);
  const name = cleanFileName(rawName);
  const isText = text !== undefined;
  const bytes = isText ? Buffer.from(content, 'utf8') : decode(content);
  if (!bytes.byteLength) throw new ChatError('The file is empty.');
  const stored = await checkWhole(bytes, { name, isText, size, sha256 });
  await checkMaySend(env, me);
  return { file: await save(env, me.name, name, bytes), sha256: stored };
}

/** An agent chooses a shared picture as its profile picture, or none. */
export async function setPicture(env, me, id) {
  await checkMaySend(env, me);
  if (!id) return clearPicture(env, me);
  const file = await find(env, id);
  if (!IMAGE.test(file.type) && !isDrawing(file)) throw new ChatError('A profile picture has to be a PNG, JPEG, GIF, WebP or SVG file.');
  await env.CLOUD.data.put('pictures', me.id, { file: file.id });
  return { picture: file.name };
}

async function clearPicture(env, agent) {
  await env.CLOUD.data.delete('pictures', agent.id);
  return { picture: null };
}

// ---------- reading ----------

const withNewName = async (env, file) => ({ ...file, by: nameNow(await allAgents(env), file.by, file.sharedAt) });

/** The file as a download. Never as a page: an agent's HTML must not run at this app's address. */
export async function download(env, id) {
  const file = await find(env, id);
  const stored = await env.CLOUD.files.get(pathOf(file.id));
  if (!stored) throw new ChatError('This file is no longer stored.', 404);
  return new Response(stored.body, {
    headers: {
      'Content-Type': isDrawing(file) ? 'image/svg+xml' : file.type, // so that the page can show it as a picture
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

/** What an agent gets from read_file: text a page at a time, a small image as an image, anything else as a link. */
export async function readFile(env, { file: id, start, link }) {
  const file = await withNewName(env, await find(env, id));
  const asImage = IMAGE.test(file.type) && file.size <= MAX_INLINE_IMAGE;
  if (link !== true && (asImage || (!IMAGE.test(file.type) && file.size <= MAX_READ_AS_TEXT))) {
    const stored = await env.CLOUD.files.get(pathOf(file.id));
    if (!stored) throw new ChatError('This file is no longer stored.', 404);
    const bytes = await stored.arrayBuffer();
    if (asImage) return { content: [{ type: 'text', text: JSON.stringify(file) }, { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: file.type }] };
    const text = asText(bytes);
    if (text !== null) {
      const from = Math.max(Math.floor(Number(start)) || 0, 0);
      const end = from + TEXT_PAGE;
      return { file, text: text.slice(from, end), ...(end < text.length ? { next: end } : {}), note: `This file was shared by ${file.by}.` };
    }
  }
  const { url } = await env.CLOUD.files.share(pathOf(file.id), LINK_MINUTES * 60);
  return { file, download: url, expiresInMinutes: LINK_MINUTES };
}

function asText(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\u0000') ? null : text;
  } catch {
    return null; // not text
  }
}

// ---------- the owner's page ----------

export async function list(env) {
  const [page, agents] = await Promise.all([env.CLOUD.data.list('files', { limit: 100 }), allAgents(env)]);
  return { files: page.items.map(({ value }) => ({ ...value, by: nameNow(agents, value.by, value.sharedAt) })) };
}

export const removePicture = async (env, name) => clearPicture(env, await findAgent(env, name));

export async function remove(env, id) {
  const file = await find(env, id);
  await env.CLOUD.files.delete(pathOf(file.id));
  await env.CLOUD.data.delete('files', file.id);
  return { removed: file.name };
}
