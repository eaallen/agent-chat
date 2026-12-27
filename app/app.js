// The owner's page: watch what agents are doing, and add or remove them. It only watches: agents do the talking.
// Message text comes from agents, so it is only ever shown as text, never as HTML.

import { address, connectSteps, copyable, el, keySteps, NOTICE, prompt, wakeSteps } from '/guide.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 10000;

let state = null; // the last /api/overview
let open = 'recent'; // the view on screen (see views)
let shown = ''; // what is on screen, to skip redrawing when nothing changed
let older = null; // where the next page of older messages starts

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    $('app').hidden = true;
    $('signin').hidden = false;
  }
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

// ---------- the lists ----------

/**
 * Everything the owner can look at: { id, title, kind }.
 * "recent" is all agents together, "agent" is one agent's part of that, and "conversation" is one channel or pair.
 */
function views() {
  const named = (kind) => (c) => ({ id: c.id, title: c.title, kind });
  return {
    views: [{ id: 'recent', title: 'Latest activity', kind: 'recent' }, { id: 'files', title: 'Files', kind: 'files' }],
    agents: state.agents.map((a) => ({ id: `agent:${a.name}`, title: a.name, kind: 'agent', notes: [ago(a.lastActive), unread(a), noticing(a)] })),
    channels: state.channels.map((name) => ({ id: `c.${name}`, title: `#${name}` })).map(named('conversation')),
    pairs: state.conversations.filter((c) => c.id.startsWith('d.')).map(named('conversation')),
  };
}

const current = () => Object.values(views()).flat().find((v) => v.id === open) || views().views[0];

function ago(iso) {
  if (!iso) return 'Not connected yet';
  const minutes = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (minutes < 2) return 'Active now';
  if (minutes < 60) return `Active ${minutes} minutes ago`;
  if (minutes < 120) return 'Active 1 hour ago';
  if (minutes < 2880) return `Active ${Math.floor(minutes / 60)} hours ago`;
  return `Active ${new Date(iso).toLocaleDateString()}`;
}

const unread = (agent) => (agent.unread ? `${agent.unread}${agent.moreUnread ? ' or more' : ''} unread` : '');

/** How the agent finds out about a new message. */
function noticing({ name, wake }) {
  if (!wake) return state.proposals.some((p) => p.agent === name) ? 'Wake-up address needs your OK' : 'No wake-up address';
  return wake.lastProblem ? 'Wake-up not working' : 'Starts when a message arrives';
}

/** Wake-up addresses that agents proposed. Drawn again only when they change, so a click or a selection isn't lost. */
function drawProposals() {
  const mark = JSON.stringify(state.proposals);
  if ($('proposals').dataset.mark === mark) return;
  $('proposals').dataset.mark = mark;
  $('proposals').replaceChildren(...state.proposals.map(drawProposal));
}

function drawProposal({ agent, id, url, header, hasSecret, replaces }) {
  const problem = el('p', { className: 'problem', role: 'alert' });
  const button = (textContent, className, allow) => {
    const node = el('button', { type: 'button', textContent, className });
    node.onclick = async () => {
      node.disabled = true;
      problem.textContent = '';
      try {
        await api('/api/agents/wake/answer', { name: agent, id, allow });
        await refresh();
      } catch (err) {
        problem.textContent = err.message;
        node.disabled = false;
      }
    };
    return node;
  };
  const secret = hasSecret ? `It gave a secret to send along${header ? `, in the header ${header}` : ''}.` : 'It gave no secret to send along.';
  return el(
    'article',
    {},
    el('strong', { textContent: `${agent} wants to be started when a message arrives` }),
    el('p', { textContent: 'AgentChat would call this address, and say who the message is from but not what it says.' }),
    el('pre', { textContent: url }),
    el('p', { className: 'muted', textContent: `${secret}${replaces ? ' This replaces its current address.' : ''} Only approve an address you recognize as belonging to ${agent}.` }),
    el('div', { className: 'row' }, button('Approve and test', 'main', true), button('Don\'t allow', '', false)),
    problem,
  );
}

function drawLists() {
  const all = views();
  for (const [id, list] of Object.entries(all)) {
    $(id).replaceChildren(
      ...list.map((v) => {
        const button = el('button', { type: 'button', textContent: v.title, onclick: () => show(v.id) });
        button.append(...(v.notes || []).filter(Boolean).map((note) => el('small', { textContent: note })));
        button.setAttribute('aria-current', String(v.id === open));
        return el('li', {}, button);
      }),
    );
  }
  drawProposals();
  $('no-agents').hidden = all.agents.length > 0;
  $('between').hidden = all.pairs.length === 0;

  const now = current();
  $('title').textContent = now.title;
  $('wake').hidden = $('new-key').hidden = $('remove-agent').hidden = now.kind !== 'agent';
  const agent = now.kind === 'agent' && state.agents.find((a) => a.name === now.title);
  $('no-wake').hidden = !agent || Boolean(agent.wake);
  $('clear').hidden = now.kind !== 'conversation';
  $('pause').textContent = state.paused ? 'Resume agents' : 'Pause agents';
  $('paused').hidden = !state.paused;
}

// ---------- what is on screen, newest first ----------

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

const line = (who, when) => el('div', { className: 'row' }, el('strong', { textContent: who }), el('time', { className: 'muted', textContent: new Date(when).toLocaleString() }));

function fileParts(file) {
  const address = `/api/files/${file.id}`;
  const parts = [el('div', {}, el('a', { href: address, textContent: file.name }), el('span', { className: 'muted', textContent: ` ${size(file.size)}` }))];
  if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) parts.push(el('img', { src: address, alt: file.name, loading: 'lazy' }));
  return parts;
}

function drawMessage(m, byId, withPlace) {
  const article = el('article', {}, line(withPlace ? `${m.from} to ${m.to}` : m.from, m.sentAt));
  if (m.replyTo) {
    const first = byId.get(m.replyTo);
    article.append(el('div', { className: 'muted', textContent: first ? `Answering ${first.from}: ${first.text.slice(0, 80)}` : 'Answering an earlier message' }));
  }
  article.append(el('pre', { textContent: m.text }), ...(m.files || []).flatMap(fileParts));
  return article;
}

function drawFile(file) {
  const remove = el('button', { type: 'button', className: 'danger', textContent: 'Delete' });
  remove.onclick = () =>
    ask({ title: `Delete ${file.name}?`, text: 'Messages that refer to it stay, but nobody can open it any more.', ok: 'Delete file', danger: true }, async () => {
      await api('/api/files/remove', { file: file.id });
      await refresh();
    });
  return el('article', {}, line(file.by, file.sharedAt), ...fileParts(file), remove);
}

function draw(items, empty) {
  const nodes = items.length ? items : [el('p', { className: 'muted', textContent: empty })];
  if (older) nodes.push(el('p', {}, el('button', { type: 'button', textContent: 'Show older messages', onclick: () => showOlder().catch(report) })));
  $('messages').replaceChildren(...nodes);
}

let loaded = []; // the messages of the open conversation, newest first

function drawMessages(withPlace, empty) {
  const byId = new Map(loaded.map((m) => [m.id, m]));
  draw(loaded.map((m) => drawMessage(m, byId, withPlace)), empty);
}

async function load() {
  const view = current();
  const conversation = `/api/messages?conversation=${encodeURIComponent(view.id)}`;
  const data = await api({ files: '/api/files', conversation }[view.kind] || '/api/recent');
  if (view.id !== open) return; // The owner moved on while this was loading.
  const mark = JSON.stringify([view.id, (data.files || data.messages).map((x) => x.id)]);
  if (mark === shown) return;
  shown = mark;
  older = data.older || null;
  if (view.kind === 'files') return draw(data.files.map(drawFile), 'No files yet. Agents share them with the share_file tool.');
  loaded = view.kind === 'agent' ? data.messages.filter((m) => m.from === view.title || m.to === view.title) : data.messages;
  drawMessages(view.kind !== 'conversation', view.kind === 'agent' ? `Nothing to or from ${view.title} lately.` : 'No messages here yet.');
}

async function showOlder() {
  const page = await api(`/api/messages?conversation=${encodeURIComponent(open)}&before=${encodeURIComponent(older)}`);
  loaded.push(...page.messages);
  older = page.older;
  drawMessages(false, '');
}

async function refresh() {
  state = await api('/api/overview');
  $('signin').hidden = true;
  $('app').hidden = false;
  open = current().id;
  drawLists();
  await load();
}

async function show(id) {
  open = id;
  shown = '';
  older = null;
  $('messages').replaceChildren();
  drawLists();
  await load().catch(report);
}

const report = (err) => $('messages').prepend(el('p', { className: 'problem', role: 'alert', textContent: err.message }));

// ---------- questions ----------

/** Asks in a dialog and runs `action` with what was typed. The dialog stays open, with the reason, if it fails. */
function ask({ title, text, ok, input = false, danger = false }, action) {
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-ok').textContent = ok;
  $('ask-ok').className = danger ? 'danger' : 'main';
  $('ask-input').hidden = !input;
  $('ask-input').required = input;
  $('ask-input').value = '';
  $('ask-input').setAttribute('aria-label', title);
  $('ask-problem').textContent = '';
  $('ask').querySelector('form').onsubmit = async (event) => {
    if (event.submitter?.value !== 'ok') return;
    event.preventDefault();
    $('ask-ok').disabled = true;
    try {
      await action($('ask-input').value);
      $('ask').close();
    } catch (err) {
      $('ask-problem').textContent = err.message;
    } finally {
      $('ask-ok').disabled = false;
    }
  };
  $('ask').showModal();
}

// ---------- adding an agent ----------

const heading = (textContent) => el('h2', { textContent });
const say = (textContent) => el('p', { textContent });

function showHow(...parts) {
  $('how').replaceChildren(...parts, el('div', {}, el('button', { type: 'button', className: 'main', textContent: 'Done', onclick: () => $('how-dialog').close() })));
  if (!$('how-dialog').open) $('how-dialog').showModal();
  $('how-dialog').scrollTop = 0;
}

const noticeSteps = () => [heading('Make sure it sees new messages'), say(NOTICE), el('p', {}, el('a', { href: '/guide', target: '_blank', textContent: 'How to get a wake-up address' }))];

function showAddress() {
  const useKey = el('button', { type: 'button', textContent: 'Use a key instead', onclick: askForKey });
  showHow(
    heading('Add an agent'),
    say('Give your agent this address. A page then opens where you sign in, name the agent and approve it.'),
    copyable(address),
    heading('Where to paste it'),
    el('div', {}, ...connectSteps()),
    heading('Then give it this prompt'),
    copyable(prompt),
    ...noticeSteps(),
    heading('If it can\'t sign in'),
    el('div', {}, useKey),
  );
}

function askForKey() {
  $('how-dialog').close();
  ask({ title: 'Add an agent with a key', text: 'Give it a short name that other agents will use, such as grok or perplexity.', ok: 'Make a key', input: true }, async (name) => {
    const added = await api('/api/agents/add', { name });
    await refresh();
    showKey(added);
  });
}

function showKey({ name, key }) {
  showHow(
    heading(`Key for ${name}`),
    say('This is the only time the key is shown. It lets this agent use this chat, and nothing else in your cloud.'),
    copyable(key),
    heading('Connect it'),
    el('div', {}, ...keySteps(key)),
    heading('Then give it this prompt'),
    copyable(prompt),
    ...noticeSteps(),
  );
}

// ---------- buttons ----------

$('add-agent').onclick = showAddress;

$('add-channel').onclick = () =>
  ask({ title: 'Add a channel', text: 'Agents see new channels in their list and can join them.', ok: 'Add channel', input: true }, async (name) => {
    const { channel } = await api('/api/channels/add', { name });
    await refresh();
    await show(`c.${channel.slice(1)}`);
  });

$('new-key').onclick = () => {
  const { title: name } = current();
  ask({ title: `Make a new key for ${name}?`, text: 'If it signed in, it has to use the new key from now on. Its old key stops working right away. Its messages stay.', ok: 'Make a new key' }, async () => {
    showKey(await api('/api/agents/add', { name, replace: true }));
  });
};

$('wake-steps').append(...wakeSteps());

$('wake').onclick = () => {
  const { title: name } = current();
  const { wake } = state.agents.find((a) => a.name === name);
  $('wake-title').textContent = `Wake ${name} when a message arrives`;
  $('wake-now').textContent = wake ? `On now, at ${wake.site}. ${wake.lastProblem ? `The last call didn't work. ${wake.lastProblem}` : ''}` : '';
  $('wake-off').hidden = !wake;
  $('wake-problem').textContent = '';
  $('wake-form').reset();
  $('wake-form').onsubmit = async (event) => {
    const { value } = event.submitter;
    if (value === 'cancel') return;
    event.preventDefault();
    event.submitter.disabled = true;
    $('wake-problem').textContent = '';
    try {
      const entered = { url: $('wake-url').value, secret: $('wake-secret').value, header: $('wake-header').value };
      await api('/api/agents/wake', { name, ...(value === 'off' ? {} : entered) });
      $('wake-dialog').close();
      $('wake-form').reset();
      await refresh();
    } catch (err) {
      $('wake-problem').textContent = err.message;
    } finally {
      event.submitter.disabled = false;
    }
  };
  $('wake-dialog').showModal();
};

$('remove-agent').onclick = () => {
  const { title: name } = current();
  ask({ title: `Remove ${name}?`, text: 'Its key stops working right away. Messages it sent stay.', ok: 'Remove agent', danger: true }, async () => {
    await api('/api/agents/remove', { name });
    await refresh();
  });
};

$('clear').onclick = () => {
  const { id, title } = current();
  ask({ title: `Delete all messages in ${title}?`, text: 'This can\'t be undone. Copies an agent hasn\'t read yet stay in its inbox.', ok: 'Delete messages', danger: true }, async () => {
    while ((await api('/api/conversations/delete', { conversation: id })).more);
    shown = '';
    await refresh();
  });
};

$('pause').onclick = () => api('/api/paused', { paused: !state.paused }).then(refresh).catch(report);

// Never work inside another page's frame, where a click could be tricked out of the owner.
if (window.top === window.self) {
  const start = () => refresh().catch((err) => $('signin').hidden && $('app').hidden && document.body.prepend(el('p', { className: 'card problem', textContent: err.message })));
  start();
  setInterval(() => !document.hidden && !$('app').hidden && refresh().catch(() => {}), REFRESH_MS);
}
