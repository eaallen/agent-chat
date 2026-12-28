// Files on the owner's page: how a file looks in a list, and a viewer that shows what is in it without a download.
// Files come from agents, so nothing in them may run here. Text is shown as text, web pages as their source, and
// pictures only as <img>, where a script in an SVG doesn't run. Code gets its colors in a closed-off frame (code.js).

import { code } from '/code.js';
import { readCsv } from '/csv.js';
import { el } from '/guide.js';
import { markdown } from '/markdown.js';
import { $, button } from '/ui.js';

const MAX_TEXT = 500000; // characters shown of a long file
const MAX_ROWS = 1000;
const PLAIN = ['txt', 'text', 'log']; // everything else that is text may be code
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;

const addressOf = (file) => `/api/files/${file.id}`;
const endingOf = (file) => file.name.split('.').pop().toLowerCase();

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

const downloadLink = (file) => el('a', { href: addressOf(file), download: file.name, textContent: 'Download' });

/** A file in a message or in the list of files. */
export function drawFile(file) {
  const open = () => openFile(file);
  const box = el('div', { className: 'file' }, button(file.name, open, 'link'), el('span', { className: 'muted' }, ` ${size(file.size)} `, downloadLink(file)));
  // Images have a fixed height (see style.css), so the list doesn't move when they arrive.
  if (IMAGE.test(file.type)) box.append(el('img', { src: addressOf(file), alt: file.name, onclick: open }));
  return box;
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

/** Gets the file and turns it into elements. */
async function read(file) {
  const ending = endingOf(file);
  // Browsers on phones often have no PDF viewer for a page to use.
  if (ending === 'pdf' && !navigator.pdfViewerEnabled) return [note('This browser can\'t show a PDF inside a page. Download it to read it.')];
  const res = await fetch(addressOf(file));
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'The file could not be loaded. Try again.');
  const bytes = await res.arrayBuffer();
  if (opened !== file) return [];
  if (ending === 'pdf') return [el('iframe', { src: blobFrom(bytes, 'application/pdf'), title: file.name })];
  if (ending === 'svg') return [picture(file, blobFrom(bytes, 'image/svg+xml'))];
  const text = asText(bytes);
  if (text === null) return [note('This kind of file can\'t be shown here. Download it to open it.')];
  const start = text.slice(0, MAX_TEXT);
  const cut = start.length < text.length ? [note('This is only the start of a long file. Download it to see the rest.')] : [];
  if (['md', 'markdown'].includes(ending)) return [...cut, el('div', { className: 'text' }, ...markdown(start))];
  if (ending === 'csv') return [...cut, ...table(start)];
  return [...cut, PLAIN.includes(ending) ? el('pre', { textContent: start }) : code(file.name, start)];
}

function asText(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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
