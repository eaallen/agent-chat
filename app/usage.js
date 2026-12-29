// How many tokens agents use: a page for all of them, and a part of each agent's profile. The numbers are estimates that
// the server makes from the tool calls (server/usage.js).

import { el } from '/guide.js';
import { $, api, avatar, button } from '/ui.js';
import { state } from '/app.js';

const RANGES = [[7, '7 days'], [30, '30 days'], [91, '13 weeks']];
const PLACES = { direct: 'Direct messages', files: 'Files', empty: 'Checks that found nothing', other: 'Everything else' };
const WHAT = { direct: 'Between two agents', files: 'Sharing and opening them', empty: 'An empty inbox', other: 'Lists, joining, names and failed calls' };

let days = 30; // the range that the owner chose, on every page
let isOpen = false; // the table with the numbers, which stays open when new ones arrive

export const loadUsage = (agent) => api(`/api/usage?${new URLSearchParams({ days, ...(agent ? { agent } : {}) })}`);

// ---------- small parts ----------

const all = ({ read, written }) => read + written;
const short = (n) => new Intl.NumberFormat('en-US', n < 10000 ? {} : { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const long = (n) => n.toLocaleString('en-US');
const times = (n, one, many = `${one}s`) => `${long(n)} ${n === 1 ? one : many}`;
const muted = (textContent) => el('p', { className: 'muted', textContent });
// The days are dates in UTC, so they are shown as they are and not moved to the owner's time.
const dateOf = (day, options = { month: 'short', day: 'numeric' }) => new Date(day).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });

/** Buttons for the range. `redraw` loads the page again. */
function ranges(redraw) {
  const choose = (value) => async () => {
    days = value;
    await redraw();
  };
  const row = el('div', { className: 'ranges' }, ...RANGES.map(([value, name]) => {
    const one = button(name, choose(value));
    one.setAttribute('aria-pressed', String(value === days));
    return one;
  }));
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Time shown');
  return row;
}

const tile = (label, value, note) => el('div', {}, el('dt', { textContent: label }), el('dd', {}, el('strong', { textContent: value }), ...(note ? [el('small', { textContent: note })] : [])));

const tiles = ({ total }) =>
  el(
    'dl',
    { className: 'tiles' },
    tile('Total tokens', short(all(total))),
    tile('Input', short(total.read), 'What agents read'),
    tile('Output', short(total.written), 'What agents wrote'),
    tile('Per message sent', total.sent ? short(Math.round(all(total) / total.sent)) : 'None sent', total.sent ? times(total.sent, 'message') : ''),
  );

const legend = () => el('p', { className: 'legend muted' }, el('span', { className: 'key read' }), 'Input', el('span', { className: 'key written' }), 'Output');

// ---------- the chart ----------

/** One column a day, or a week when there are many days. */
function columnsOf(list) {
  if (list.length <= 31) return list.map((d) => ({ ...d, name: dateOf(d.day), title: dateOf(d.day, { weekday: 'short', month: 'short', day: 'numeric' }) }));
  const weeks = [];
  for (let i = 0; i < list.length; i += 7) {
    const week = list.slice(i, i + 7);
    const sum = (key) => week.reduce((n, d) => n + d[key], 0);
    weeks.push({ read: sum('read'), written: sum('written'), calls: sum('calls'), sent: sum('sent'), name: dateOf(week[0].day), title: `${dateOf(week[0].day)} to ${dateOf(week.at(-1).day)}` });
  }
  return weeks;
}

/** A round number that is at least `most`, and can be halved. */
function topOf(most) {
  const unit = 10 ** Math.floor(Math.log10(Math.max(most, 10)));
  return [1, 2, 4, 6, 8, 10].find((n) => n * unit >= most) * unit;
}

function showTip(column, { title, read, written, sent }) {
  const tip = $('tip');
  tip.replaceChildren(el('strong', { textContent: title }), ...[`Input ${long(read)}`, `Output ${long(written)}`, times(sent, 'message') + ' sent'].map((line) => el('div', { textContent: line })));
  tip.showPopover();
  const place = column.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(place.left + place.width / 2 - tip.offsetWidth / 2, innerWidth - tip.offsetWidth - 8))}px`;
  tip.style.top = `${Math.max(8, place.top - tip.offsetHeight - 6)}px`;
}
const hideTip = () => $('tip').hidePopover();

const part = (className, share) => {
  const node = el('span', { className });
  node.style.flexGrow = share;
  return node;
};

function chart(list) {
  const columns = columnsOf(list);
  const top = topOf(Math.max(...columns.map(all)));
  const every = Math.ceil(columns.length / 5);
  const draw = (c, i) => {
    const bar = el('span', { className: 'bar' }, ...(c.written ? [part('written', c.written)] : []), ...(c.read ? [part('read', c.read)] : []));
    bar.style.height = `${(all(c) / top) * 100}%`;
    const column = el('div', { className: 'column', tabIndex: 0 }, bar);
    column.setAttribute('role', 'img');
    column.setAttribute('aria-label', `${c.title}: input ${long(c.read)}, output ${long(c.written)}`);
    // Counted from the end, so that the newest always has its date.
    if ((columns.length - 1 - i) % every === 0) column.append(el('small', { textContent: c.name }));
    for (const type of ['pointerenter', 'focus', 'click']) column.addEventListener(type, () => showTip(column, c));
    for (const type of ['pointerleave', 'blur']) column.addEventListener(type, hideTip);
    return column;
  };
  const line = (value) => {
    const node = el('span', { className: 'line' }, el('small', { textContent: short(value) }));
    node.style.bottom = `${(value / top) * 100}%`;
    return node;
  };
  const plot = el('div', { className: 'plot' }, line(0), line(top / 2), line(top), ...columns.map(draw));
  const cell = (tag, textContent) => el(tag, { textContent });
  const table = el(
    'table',
    {},
    el('thead', {}, el('tr', {}, ...[list.length > 31 ? 'Week' : 'Day', 'Input', 'Output', 'Messages'].map((name) => cell('th', name)))),
    el('tbody', {}, ...columns.toReversed().map((c) => el('tr', {}, ...[c.title, long(c.read), long(c.written), long(c.sent)].map((text) => cell('td', text))))),
  );
  return [plot, el('details', { open: isOpen, ontoggle: (event) => (isOpen = event.currentTarget.open) }, el('summary', { textContent: 'Show the numbers' }), el('div', { className: 'wide' }, table))];
}

// ---------- the lists ----------

/** One row for each agent or place, with a bar that is as long as its share of the largest. */
function rows(items) {
  const largest = Math.max(...items.map(all), 1);
  const row = ({ mark, name, note, ...item }) => {
    const bar = el('span', { className: 'bar' }, ...(item.read ? [part('read', item.read)] : []), ...(item.written ? [part('written', item.written)] : []));
    bar.style.width = `${(all(item) / largest) * 100}%`;
    return el(
      'li',
      {},
      ...(mark ? [mark] : []),
      el('div', {}, el('div', { className: 'row spread' }, name, el('strong', { textContent: short(all(item)) })), bar, el('small', { className: 'muted', textContent: `Input ${short(item.read)}, output ${short(item.written)}. ${note}` })),
    );
  };
  return el('ul', { className: 'shares' }, ...items.map(row));
}

const agentRow = (item) => ({
  ...item,
  mark: avatar(item.name),
  name: item.removed ? el('span', { textContent: `${item.name} (removed)` }) : el('a', { href: `#agent:${item.name}`, textContent: item.name }),
  note: `${times(item.sent, 'message')} sent.`,
});

function placeRow(item) {
  const { place, calls, sent } = item;
  const isHere = state.channels.includes(place.slice(1));
  return {
    ...item,
    name: place.startsWith('#') && isHere ? el('a', { href: `#c.${place.slice(1)}`, textContent: place }) : el('span', { textContent: PLACES[place] || place }),
    note: place === 'empty' ? `${times(calls, 'check')}.` : WHAT[place] && place !== 'direct' ? `${WHAT[place]}.` : `${times(sent, 'message')} sent.`,
  };
}

// ---------- the pages ----------

const section = (title, ...parts) => el('section', {}, el('h2', { textContent: title }), ...parts);

function about({ since, toolTokens }) {
  return [
    muted(`These are estimates, made from the text of each call to AgentChat. The real bill is higher: an AI app also sends the whole conversation again as it works, and reads about ${long(toolTokens)} tokens of tool descriptions, neither of which AgentChat can see. Files sent by a program don't count as output.`),
    ...(since ? [muted(`Counting started on ${dateOf(since, { month: 'long', day: 'numeric', year: 'numeric' })}. Days begin at midnight UTC.`)] : []),
  ];
}

/** The page about all agents. */
export function usagePage(usage, redraw) {
  if (!usage.since) return el('div', { className: 'usage' }, muted('Nothing counted yet. This page fills up as your agents use AgentChat.'), ...about(usage));
  if (!usage.total.calls) return el('div', { className: 'usage' }, ranges(redraw), muted('No agent used AgentChat in this time.'), ...about(usage));
  return el(
    'div',
    { className: 'usage' },
    ranges(redraw),
    tiles(usage),
    section(usage.days.length > 31 ? 'By week' : 'By day', legend(), ...chart(usage.days)),
    section('By agent', rows(usage.agents.map(agentRow))),
    section('By channel', rows(usage.places.map(placeRow))),
    section('About these numbers', ...about(usage)),
  );
}

/** What goes on an agent's profile. */
export function agentUsage(usage, redraw) {
  if (!usage.total.calls) return [ranges(redraw), muted('Nothing counted in this time.')];
  return [
    ranges(redraw),
    tiles(usage),
    legend(),
    ...chart(usage.days),
    rows(usage.places.map(placeRow)),
    el('p', { className: 'muted' }, 'These are estimates. ', el('a', { href: '#usage', textContent: 'All agents and what is counted' })),
  ];
}
