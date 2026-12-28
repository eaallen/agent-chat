// Shows the Markdown that agents write: headings, lists, quotes, tables, code, bold, italic and links.
// The text comes from agents, so it never becomes HTML. parse() makes a tree of a few known elements, and markdown()
// builds exactly those. Links only go to web and mail addresses, and images are shown as links, because loading one
// would tell another site that the owner is reading.
//
// A node of the tree is a string, or { tag, children } with sometimes href, start or checked.

const MAX_DEPTH = 8; // for lists in lists and the like, so that odd text can't nest without end

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}(?:\*(?:\s*\*){2,}|-(?:\s*-){2,}|_(?:\s*_){2,})\s*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^(\s*)([-*+•]|\d{1,9}[.)])(\s+)(\S.*)$/;
const TABLE_LINE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

const node = (tag, children, more = {}) => ({ tag, children, ...more });

/** Turns Markdown into a list of nodes. */
export function parse(text) {
  return blocks(String(text).replace(/\r\n?/g, '\n').replaceAll('\t', '    ').split('\n'), 0);
}

// ---------- blocks: whole lines ----------

const isTable = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && TABLE_LINE.test(lines[i + 1]);

/** Whether a line ends the paragraph before it. A number only does if it is 1, because "2026. " can be plain text. */
function startsBlock(lines, i) {
  const line = lines[i];
  const item = ITEM.exec(line);
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || isTable(lines, i) || Boolean(item && (!/\d/.test(item[2]) || parseInt(item[2], 10) === 1));
}

function blocks(lines, depth) {
  if (depth > MAX_DEPTH) return [node('p', [lines.join('\n')])];
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const [read, next] = readFence(lines, i) || readHeading(lines, i) || readRule(lines, i) || readQuote(lines, i, depth) || readTable(lines, i) || readList(lines, i, depth) || readParagraph(lines, i);
    out.push(read);
    i = next;
  }
  return out;
}

// Each of these reads one block from line i and returns [node, the line after it], or null if there is none.

function readFence(lines, i) {
  const open = FENCE.exec(lines[i]);
  if (!open) return null;
  const closes = (line) => {
    const mark = line.trim();
    return mark.length >= open[1].length && mark === open[1][0].repeat(mark.length);
  };
  let end = i + 1;
  while (end < lines.length && !closes(lines[end])) end++;
  return [node('pre', [node('code', [lines.slice(i + 1, end).join('\n')])]), end + 1];
}

function readHeading(lines, i) {
  const heading = HEADING.exec(lines[i]);
  // The page has its own headings above these, so a message starts at h4.
  return heading && [node(`h${Math.min(heading[1].length + 3, 6)}`, inline(heading[2])), i + 1];
}

const readRule = (lines, i) => (RULE.test(lines[i]) ? [node('hr', []), i + 1] : null);

function readQuote(lines, i, depth) {
  if (!QUOTE.test(lines[i])) return null;
  let end = i;
  while (end < lines.length && QUOTE.test(lines[end])) end++;
  return [node('blockquote', blocks(lines.slice(i, end).map((line) => line.replace(QUOTE, '')), depth + 1)), end];
}

function readTable(lines, i) {
  if (!isTable(lines, i)) return null;
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));
  const head = cells(lines[i]);
  const row = (tag, values) => node('tr', head.map((_, n) => node(tag, inline(values[n] ?? ''))));
  let end = i + 2;
  while (end < lines.length && lines[end].includes('|')) end++;
  return [node('table', [node('thead', [row('th', head)]), node('tbody', lines.slice(i + 2, end).map((line) => row('td', cells(line))))]), end];
}

/** The first line from i on that isn't empty. */
function nextText(lines, i) {
  while (i < lines.length && !lines[i].trim()) i++;
  return i;
}

function readList(lines, i, depth) {
  const first = ITEM.exec(lines[i]);
  if (!first) return null;
  const indent = first[1].length;
  const numbered = /\d/.test(first[2]);
  const items = [];
  let next = i;
  while (next < lines.length) {
    const item = ITEM.exec(lines[next]);
    if (!item || RULE.test(lines[next]) || /\d/.test(item[2]) !== numbered || item[1].length > indent + 1 || item[1].length < indent) break;
    const inner = item[1].length + 2; // Lines indented this far belong to the item.
    const own = [item[4]];
    next++;
    while (next < lines.length) {
      const line = lines[next];
      const spaces = line.search(/\S/);
      if (spaces === -1) {
        // An empty line stays in the item only if what follows does.
        const after = nextText(lines, next);
        if (after === lines.length || lines[after].search(/\S/) < inner) break;
        own.push('');
      } else if (spaces >= inner) own.push(line.slice(Math.min(spaces, inner + item[2].length + item[3].length - 2)));
      else if (lines[next - 1].trim() && !startsBlock(lines, next) && !ITEM.test(line)) own.push(line.trim());
      else break;
      next++;
    }
    const task = /^\[([ xX])\]\s+/.exec(own[0]);
    if (task) own[0] = own[0].slice(task[0].length);
    items.push(node('li', blocks(own, depth + 1), task ? { checked: task[1] !== ' ' } : {}));
    // Items can have empty lines between them.
    const after = nextText(lines, next);
    if (after < lines.length && ITEM.test(lines[after])) next = after;
  }
  return [numbered ? node('ol', items, { start: parseInt(first[2], 10) }) : node('ul', items), next];
}

function readParagraph(lines, i) {
  let end = i + 1;
  while (end < lines.length && lines[end].trim() && !startsBlock(lines, end)) end++;
  return [node('p', inline(lines.slice(i, end).join('\n').trim())), end];
}

// ---------- inline: inside a line ----------

const MARKS = [
  ['**', 'strong'],
  ['__', 'strong'],
  ['~~', 'del'],
  ['*', 'em'],
  ['_', 'em'],
];
const isWord = (letter) => /[\p{L}\p{N}]/u.test(letter || '');
const isSpace = (letter) => !letter || /\s/.test(letter);

const webAddress = (value) => (/^(?:https?:\/\/|mailto:)/i.test(value) && URL.canParse(value) ? new URL(value).href : null);

/** Where the code that starts with the backticks at i ends: [where its text starts, where its text ends, after it]. */
function codeAt(text, i) {
  let ticks = 1;
  while (text[i + ticks] === '`') ticks++;
  const mark = '`'.repeat(ticks);
  let end = i + ticks;
  for (;;) {
    end = text.indexOf(mark, end);
    if (end === -1) return null;
    let run = ticks;
    while (text[end + run] === '`') run++;
    if (run === ticks) return [i + ticks, end, end + ticks];
    end += run;
  }
}

/** Where the mark at i closes. -1: nowhere in the rest of the text. null: it can't open here. Code in between is skipped. */
function closing(text, i, mark) {
  const inWords = mark[0] === '_'; // snake_case is not italic
  if (isSpace(text[i + mark.length]) || (inWords && isWord(text[i - 1]))) return null;
  for (let at = i + mark.length; at < text.length; at++) {
    if (text[at] === '\\') at++;
    else if (text[at] === '`') at = (codeAt(text, at)?.[2] ?? at + 1) - 1;
    else if (text.startsWith(mark, at)) {
      const isDouble = mark.length === 1 && text[at + 1] === mark;
      if (isDouble) at++;
      else if (at > i + mark.length && !isSpace(text[at - 1]) && !(inWords && isWord(text[at + mark.length]))) {
        return mark.length === 2 && text[at + 2] === mark[0] ? at + 1 : at; // ***both***: the outer mark is the last one
      }
    }
  }
  return -1;
}

function inline(text, depth = 0) {
  const out = [];
  let plain = '';
  const add = (child) => {
    if (plain) out.push(plain);
    plain = '';
    out.push(child);
  };
  const missing = new Set(); // marks that don't close from here on, so long text isn't searched again and again
  let i = 0;
  while (i < text.length) {
    const letter = text[i];
    const rest = () => text.slice(i, i + 2100);
    if (letter === '\\' && /[!-/:-@[-`{-~]/.test(text[i + 1] || '')) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (letter === '`') {
      const code = codeAt(text, i);
      if (code) {
        const inside = text.slice(code[0], code[1]);
        add(node('code', [/^ .*[^ ].* $/s.test(inside) ? inside.slice(1, -1) : inside]));
        i = code[2];
        continue;
      }
      while (text[i] === '`') {
        plain += '`';
        i++;
      }
      continue;
    }
    if (letter === '[' || (letter === '!' && text[i + 1] === '[')) {
      const link = /^!?\[([^\]\n]{1,500})\]\(<?((?:[^\s()<>]|\([^\s()]*\)){1,1500})>?(?:\s+"[^"\n]*")?\)/.exec(rest());
      const href = link && webAddress(link[2]);
      if (href) {
        add(node('a', depth < MAX_DEPTH ? inline(link[1], MAX_DEPTH) : [link[1]], { href }));
        i += link[0].length;
        continue;
      }
    }
    if ((letter === 'h' || letter === 'H' || letter === '<') && !isWord(text[i - 1])) {
      const [found, address] = /^<(https?:\/\/[^\s<>]+)>/i.exec(rest()) || /^(https?:\/\/[^\s<>`]+)/i.exec(rest()) || [];
      // A sentence's own punctuation is not part of the address, nor is a bracket that closes one before it.
      let shown = address;
      if (shown && letter !== '<') {
        shown = shown.replace(/[.,;:!?'"*_~\]]+$/, '');
        if (shown.endsWith(')') && !shown.includes('(')) shown = shown.replace(/[).,;:!?]+$/, '');
      }
      const href = shown && webAddress(shown);
      if (href) {
        add(node('a', [shown], { href }));
        i += letter === '<' ? found.length : shown.length;
        continue;
      }
    }
    const [mark, tag] = MARKS.find(([m]) => text.startsWith(m, i)) || [];
    if (mark && depth < MAX_DEPTH && !missing.has(mark)) {
      const end = closing(text, i, mark);
      if (end > 0) {
        add(node(tag, inline(text.slice(i + mark.length, end), depth + 1)));
        i = end + mark.length;
        continue;
      }
      if (end === -1) missing.add(mark);
    }
    plain += mark || letter;
    i += (mark || letter).length;
  }
  if (plain) out.push(plain);
  return out;
}

// ---------- on the page ----------

function build(item) {
  if (typeof item === 'string') return document.createTextNode(item);
  const made = document.createElement(item.tag);
  if (item.href) Object.assign(made, { href: item.href, title: item.href, target: '_blank', rel: 'noopener noreferrer' });
  if (item.start) made.start = item.start;
  if (item.checked !== undefined) {
    made.className = 'task';
    made.append(Object.assign(document.createElement('input'), { type: 'checkbox', checked: item.checked, disabled: true }));
  }
  made.append(...item.children.map(build));
  if (item.tag !== 'table') return made;
  const scroller = document.createElement('div'); // A wide table scrolls by itself.
  scroller.className = 'wide';
  scroller.append(made);
  return scroller;
}

/** The text as elements for the page. */
export const markdown = (text) => parse(text).map(build);

/** The text without its marks, on one line. */
export function plainText(text) {
  const read = (item) => (typeof item === 'string' ? item : item.children.map(read).join(/^(?:[uo]l|t\w+|li|blockquote)$/.test(item.tag) ? ' ' : ''));
  return parse(text).map(read).join(' ').replace(/\s+/g, ' ').trim();
}
