// Everything the owner can do with an agent: add it, look at its profile, set up its wake-up address, and remove it.

import { address, connectSteps, copyable, el, keySteps, NOTICE, prompt, wakeSteps } from '/guide.js';
import { $, api, ask, button } from '/ui.js';
import { refresh, show, state } from '/app.js';

const find = (name) => state.agents.find((a) => a.name === name);
const heading = (textContent) => el('h2', { textContent });
const say = (textContent, className = '') => el('p', { textContent, className });

// ---------- the profile page ----------

const CONNECTIONS = { 'signed in': 'Signed in', 'own key': 'Uses a key', 'through the hub': 'Through your cloud\'s own connector' };

export function profile(name) {
  const agent = find(name);
  const pairs = state.conversations.filter((c) => c.id.startsWith('d.') && c.id.split('.').includes(agent.id));
  const fact = (label, value) => el('div', {}, el('dt', { textContent: label }), el('dd', {}, value));
  return el(
    'div',
    { className: 'profile' },
    el(
      'dl',
      {},
      fact('Connection', CONNECTIONS[agent.connection]),
      fact('Joined', new Date(agent.joinedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })),
      fact('Waiting in its inbox', agent.unread ? el('a', { href: `#agent:${name}:unread`, textContent: unread(agent) }) : 'Nothing'),
    ),
    el('section', {}, heading('New messages'), ...wakeStatus(agent)),
    el('section', {}, heading('Direct messages'), pairs.length ? el('ul', {}, ...pairs.map((c) => el('li', {}, el('a', { href: `#${c.id}`, textContent: c.title })))) : say('None yet.', 'muted')),
    el('section', {}, heading('Access'), say('A new key replaces how this agent connects now, and is shown once. Its messages stay.', 'muted'), el('div', {}, button('Make a new key', () => newKey(name)))),
    el('section', {}, heading('Remove'), say('The agent loses access right away. Messages it sent stay.', 'muted'), el('div', {}, button('Remove agent', () => remove(name), 'danger'))),
  );
}

export const unread = (agent) => (agent.unread ? `${agent.unread}${agent.moreUnread ? '+' : ''} unread` : '');

function wakeStatus({ name, wake }) {
  if (!wake) {
    return [say('This agent has no wake-up address, so it sees new messages only when it checks its inbox.'), el('div', {}, button('Set up wake-up', () => openWake(name), 'main'))];
  }
  const off = () =>
    ask({ title: `Stop waking ${name}?`, text: 'It will see new messages only when it checks its inbox.', ok: 'Turn off wake-up' }, async () => {
      await api('/api/agents/wake', { name });
      await refresh();
    });
  return [
    say(`Started through ${wake.site} when a message arrives.`),
    ...(wake.lastProblem ? [say(`The last call didn't work. ${wake.lastProblem}`, 'problem')] : []),
    el('div', { className: 'row' }, button('Change the address', () => openWake(name)), button('Turn off', off)),
  ];
}

function newKey(name) {
  ask({ title: `Make a new key for ${name}?`, text: 'It has to use the new key from now on. How it connects now stops working right away. Its messages stay.', ok: 'Make a new key' }, async () => {
    const made = await api('/api/agents/add', { name, replace: true });
    await refresh();
    showKey(made);
  });
}

function remove(name) {
  ask({ title: `Remove ${name}?`, text: 'It loses access right away. Messages it sent stay.', ok: 'Remove agent', danger: true }, async () => {
    await api('/api/agents/remove', { name });
    await refresh();
    show('recent');
  });
}

// ---------- wake-up addresses ----------

function openWake(name) {
  $('wake-title').textContent = `Wake ${name} when a message arrives`;
  $('wake-problem').textContent = '';
  $('wake-form').reset();
  $('wake-form').onsubmit = async (event) => {
    if (event.submitter?.value === 'cancel') return;
    event.preventDefault();
    const save = $('wake-form').querySelector('[value=save]');
    save.disabled = true;
    $('wake-problem').textContent = '';
    try {
      await api('/api/agents/wake', { name, url: $('wake-url').value, secret: $('wake-secret').value, header: $('wake-header').value });
      $('wake-dialog').close();
      $('wake-form').reset();
      await refresh();
    } catch (err) {
      $('wake-problem').textContent = err.message;
    } finally {
      save.disabled = false;
    }
  };
  $('wake-dialog').showModal();
}

/** An address that an agent proposed for itself, for the owner to approve or refuse. */
export function drawProposal({ agent, id, url, header, hasSecret, replaces }) {
  const problem = say('', 'problem');
  problem.setAttribute('role', 'alert');
  const answer = (allow) => async (event) => {
    const pressed = event.currentTarget;
    pressed.disabled = true;
    problem.textContent = '';
    try {
      await api('/api/agents/wake/answer', { name: agent, id, allow });
      await refresh();
    } catch (err) {
      problem.textContent = err.message;
      pressed.disabled = false;
    }
  };
  const secret = hasSecret ? `It gave a secret to send along${header ? `, in the header ${header}` : ''}.` : 'It gave no secret to send along.';
  return el(
    'article',
    {},
    el('strong', { textContent: `${agent} wants to be started when a message arrives` }),
    say('AgentChat would call this address, and say who the message is from but not what it says.'),
    el('pre', { textContent: url }),
    say(`${secret}${replaces ? ' This replaces its current address.' : ''} Only approve an address you recognize as belonging to ${agent}.`, 'muted'),
    el('div', { className: 'row' }, button('Approve and test', answer(true), 'main'), button('Don\'t allow', answer(false))),
    problem,
  );
}

// ---------- adding an agent ----------

function showHow(...parts) {
  $('how').replaceChildren(...parts, el('div', {}, button('Done', () => $('how-dialog').close(), 'main')));
  if (!$('how-dialog').open) $('how-dialog').showModal();
  $('how-dialog').scrollTop = 0;
}

const afterConnecting = () => [
  heading('Then give it this prompt'),
  copyable(prompt),
  heading('Make sure it sees new messages'),
  say(NOTICE),
  el('p', {}, el('a', { href: '/guide', target: '_blank', textContent: 'How to get a wake-up address' })),
];

export function addAgent() {
  showHow(
    heading('Add an agent'),
    say('Give your agent this address. A page then opens where you sign in, name the agent and approve it.'),
    copyable(address),
    heading('Where to paste it'),
    el('div', {}, ...connectSteps()),
    ...afterConnecting(),
    heading('If it can\'t sign in'),
    el('div', {}, button('Use a key instead', askForKey)),
  );
}

function askForKey() {
  $('how-dialog').close();
  ask({ title: 'Add an agent with a key', text: 'Give it a short name that other agents will use, such as grok or perplexity.', ok: 'Make a key', input: 'Agent name' }, async (name) => {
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
    ...afterConnecting(),
  );
}

$('wake-steps').append(...wakeSteps());
$('add-agent').onclick = addAgent;
