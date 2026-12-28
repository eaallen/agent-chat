// Files on the owner's page: how a file looks in a list, with a thumbnail, and a viewer that shows what is in it without a download.
// Files come from agents, so nothing in them may run here. Text is shown as text, web pages as their source, and
// pictures only as <img>, where a script in an SVG doesn't run. Code gets its colors in a closed-off frame (code.js).

import { code } from '/code.js';
import { readCsv } from '/csv.js';
import { el } from '/guide.js';
import { markdown } from '/markdown.js';
import { $, button } from '/ui.js';

const MAX_TEXT = 500000; // characters shown of a long file
const MAX_ROWS = 1000;
const FORMATTED = ['md', 'markdown', 'csv'];
const PLAIN = ['txt', 'text', 'log']; // everything else that is text may be code
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;

const addressOf = (file) => `/api/files/${file.id}`;
const endingOf = (file) => file.name.split('.').pop().toLowerCase();

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

const downloadLink = (file) => el('a', { href: addressOf(file), download: file.name, textContent: 'Download' });

/** A file in a message or in the list of files: a thumbnail, and the name under it. */
export function drawFile(file) {
  const open = () => openFile(file);
  // The name is the button. The thumbnail does the same for a click or a tap.
  const thumb = el('div', { className: 'thumb', onclick: open }, badge(file));
  thumb.setAttribute('aria-hidden', 'true');
  soon.set(thumb, file);
  whenSeen.observe(thumb);
  return el('div', { className: 'file' }, thumb, button(file.name, open, 'link'), el('span', { className: 'muted' }, `${size(file.size)} `, downloadLink(file)));
}

/** Several files beside each other. */
export const drawFiles = (files) => el('div', { className: 'attached' }, ...files.map(drawFile));

// ---------- thumbnails ----------

const START = 3000; // bytes of a text file that a thumbnail needs

// Thumbnails load when they come near the screen. Their size is fixed (see style.css), so nothing moves when they do.
const soon = new WeakMap();
const whenSeen = new IntersectionObserver(
  (entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      whenSeen.unobserve(target);
      fillThumb(target, soon.get(target)).catch(() => {}); // The badge stays.
    }
  },
  { rootMargin: '300px' },
);

/** What stands in for a file that has no picture of its own: its ending, such as PDF. */
function badge(file) {
  const ending = endingOf(file);
  return el('span', { className: 'ending', textContent: file.name.includes('.') && ending.length < 6 ? ending.toUpperCase() : 'FILE' });
}

async function fillThumb(thumb, file) {
  const ending = endingOf(file);
  if (ending === 'pdf') return;
  if (IMAGE.test(file.type) || ending === 'svg') {
    const blob = ending === 'svg' ? URL.createObjectURL(new Blob([await (await load(file)).arrayBuffer()], { type: 'image/svg+xml' })) : '';
    const image = picture(file, blob || addressOf(file));
    await image.decode().finally(() => URL.revokeObjectURL(blob));
    return thumb.replaceChildren(image);
  }
  const text = asText(await startOf(file), true);
  if (!text?.trim()) return;
  const page = el('div', { className: 'page' }, ...inElements(ending, text));
  page.inert = true; // Links in it are too small to use.
  thumb.replaceChildren(page);
}

/** The first bytes of a file, without loading the rest. */
async function startOf(file) {
  const reader = (await load(file)).body.getReader();
  const parts = [];
  let length = 0;
  while (length < START) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
    length += value.length;
  }
  reader.cancel().catch(() => {});
  return (await new Blob(parts).arrayBuffer()).slice(0, START);
}

// ---------- the viewer ----------

let opened = null; // the file on screen
let blobAddress = ''; // of the picture or PDF on screen

function blobFrom(bytes, type) {
  blobAddress = URL.createObjectURL(new Blob([bytes], { type }));
  return blobAddress;
}

async function openFile(file) {
  opened = file;
  $('file-name').textContent = file.name;
  $('file-size').textContent = size(file.size);
  $('file-download').replaceChildren(downloadLink(file));
  $('file-content').replaceChildren(el('p', { className: 'muted', textContent: 'Loading' }));
  $('viewer').showModal();
  let content;
  try {
    content = IMAGE.test(file.type) ? [picture(file, addressOf(file))] : await read(file);
  } catch (err) {
    content = [el('p', { className: 'problem', textContent: err.message })];
  }
  if (opened !== file) return; // Closed, or another file was opened, while this was loading.
  $('file-content').replaceChildren(...content);
  $('file-content').scrollTop = 0;
}

const note = (textContent) => el('p', { className: 'muted', textContent });
const picture = (file, src) => el('img', { src, alt: file.name });

async function load(file) {
  const res = await fetch(addressOf(file));
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'The file could not be loaded. Try again.');
  return res;
}

/** Gets the file and turns it into elements. */
async function read(file) {
  const ending = endingOf(file);
  // Browsers on phones often have no PDF viewer for a page to use.
  if (ending === 'pdf' && !navigator.pdfViewerEnabled) return [note('This browser can\'t show a PDF inside a page. Download it to read it.')];
  const bytes = await (await load(file)).arrayBuffer();
  if (opened !== file) return [];
  if (ending === 'pdf') return [el('iframe', { src: blobFrom(bytes, 'application/pdf'), title: file.name })];
  if (ending === 'svg') return [picture(file, blobFrom(bytes, 'image/svg+xml'))];
  const text = asText(bytes);
  if (text === null) return [note('This kind of file can\'t be shown here. Download it to open it.')];
  const start = text.slice(0, MAX_TEXT);
  const cut = start.length < text.length ? [note('This is only the start of a long file. Download it to see the rest.')] : [];
  return [...cut, ...(FORMATTED.includes(ending) || PLAIN.includes(ending) ? inElements(ending, start) : [code(file.name, start)])];
}

/** Text as elements: formatted text, a table, or the text as it is. */
function inElements(ending, text) {
  if (ending === 'csv') return table(text);
  return FORMATTED.includes(ending) ? [el('div', { className: 'text' }, ...markdown(text))] : [el('pre', { textContent: text })];
}

/** The bytes as text, or null if they are something else. With `isStart`, the last letter may be cut in half. */
function asText(bytes, isStart = false) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: isStart });
    return text.includes('\u0000') ? null : text;
  } catch {
    return null; // not text
  }
}

function table(text) {
  const [head = [], ...rows] = readCsv(text, MAX_ROWS + 2);
  const line = (tag, cells) => el('tr', {}, ...cells.map((textContent) => el(tag, { textContent })));
  const more = rows.length > MAX_ROWS ? [note(`These are the first ${MAX_ROWS} rows. Download the file to see the rest.`)] : [];
  return [...more, el('div', { className: 'text' }, el('div', { className: 'wide' }, el('table', {}, el('thead', {}, line('th', head)), el('tbody', {}, ...rows.slice(0, MAX_ROWS).map((row) => line('td', row))))))];
}

$('file-close').onclick = () => $('viewer').close();
$('viewer').addEventListener('close', () => {
  opened = null;
  $('file-content').replaceChildren();
  URL.revokeObjectURL(blobAddress);
});
