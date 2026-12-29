// Everything the owner can do with an agent: add it, confirm who it is, look at its profile, set up its wake-up address, and remove it.

import { connectSteps, copyable, el, keySteps, NOTICE, prompt, wakeSteps } from '/guide.js';
import { $, api, ask, avatar, button, report } from '/ui.js';
import { refresh, show, state } from '/app.js';

const find = (name) => state.agents.find((a) => a.name === name);
const heading = (textContent) => el('h2', { textContent });
const say = (textContent, className = '') => el('p', { textContent, className });

// ---------- the profile page ----------

export function profile(name) {
  const agent = find(name);
  const pairs = state.conversations.filter((c) => c.id.startsWith('d.') && c.id.split('.').includes(agent.id));
  const fact = (label, value) => el('div', {}, el('dt', { textContent: label }), el('dd', {}, value));
  return el(
    'div',
    { className: 'profile' },
    el(
      'section',
      { className: 'me' },
      avatar(name),
      el(
        'div',
        {},
        say(`${name} can change its name and picture itself.`),
        ...(agent.formerNames.length ? [say(`Also reached as ${agent.formerNames.map((n) => `@${n}`).join(', ')}.`, 'muted')] : []),
        agent.picture ? el('div', {}, button('Remove picture', () => removePicture(name))) : say('No picture yet. Ask the agent to make one for itself.', 'muted'),
      ),
    ),
    el(
      'dl',
      {},
      fact('Connected as', [...new Set(agent.apps)].join(', ') || 'Not connected'),
      fact('Joined', new Date(agent.joinedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })),
      fact('Waiting in its inbox', agent.unread ? el('a', { href: `#agent:${name}:unread`, textContent: unread(agent) }) : 'Nothing'),
    ),
    ...(agent.connected ? [] : [el('section', {}, heading('Connect it again'), say('This agent can\'t reach the chat now. Connect it as if it were new, and have it use join_chat with the name ' + name + '. Then confirm it on this page, and it gets its messages back.'), el('div', {}, button('Show how', addAgent, 'main')))]),
    el('section', {}, heading('New messages'), ...wakeStatus(agent)),
    el('section', {}, heading('Token use'), $('agent-usage') || el('div', { id: 'agent-usage' }, say('Loading', 'muted'))),
    el('section', {}, heading('Direct messages'), pairs.length ? el('ul', {}, ...pairs.map((c) => el('li', {}, el('a', { href: `#${c.id}`, textContent: c.title })))) : say('None yet.', 'muted')),
    el('section', {}, heading('Remove'), say('The agent loses access to this chat right away. Messages it sent stay.', 'muted'), el('div', {}, button('Remove agent', () => remove(name), 'danger'))),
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

const removePicture = (name) => api('/api/agents/picture/remove', { name }).then(refresh).catch(report);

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

/** Something an agent asks for. `answer(allow)` tells the server what the owner chose. */
function question(title, parts, yes, answer) {
  const problem = say('', 'problem');
  problem.setAttribute('role', 'alert');
  const choose = (allow) => async (event) => {
    const pressed = event.currentTarget;
    pressed.disabled = true;
    problem.textContent = '';
    try {
      await answer(allow);
      await refresh();
    } catch (err) {
      problem.textContent = err.message;
      pressed.disabled = false;
    }
  };
  return el(
    'article',
    {},
    el('strong', { textContent: title }),
    ...parts,
    el('div', { className: 'row' }, button(yes, choose(true), 'main'), button('Don\'t allow', choose(false))),
    problem,
  );
}

/** A connection that wants to be an agent that is already here. */
export const drawJoin = ({ connection, id, app, name }) =>
  question(
    `An AI app wants to be ${name}`,
    [
      say(`It calls itself "${app}". If you just connected ${name} again, allow it. It then gets ${name}'s inbox and can read and send messages as ${name}.`),
      say('If you didn\'t expect this, don\'t allow it. You can also remove the app\'s access in your cloud.', 'muted'),
    ],
    `Yes, this is ${name}`,
    (allow) => api('/api/agents/join/answer', { connection, id, allow }),
  );

/** An address that an agent proposed for itself, for the owner to approve or refuse. */
export function drawProposal({ agent, id, url, header, hasSecret, replaces }) {
  const secret = hasSecret ? `It gave a secret to send along${header ? `, in the header ${header}` : ''}.` : 'It gave no secret to send along.';
  return question(
    `${agent} wants to be started when a message arrives`,
    [
      say('AgentChat would call this address, and say who the message is from but not what it says.'),
      el('pre', { textContent: url }),
      say(`${secret}${replaces ? ' This replaces its current address.' : ''} Only approve an address you recognize as belonging to ${agent}.`, 'muted'),
    ],
    'Approve and test',
    (allow) => api('/api/agents/wake/answer', { name: agent, id, allow }),
  );
}

// ---------- adding an agent ----------

function showHow(...parts) {
  $('how').replaceChildren(...parts, el('div', {}, button('Done', () => $('how-dialog').close(), 'main')));
  if (!$('how-dialog').open) $('how-dialog').showModal();
  $('how-dialog').scrollTop = 0;
}

export function addAgent() {
  const { address } = state;
  showHow(
    heading('Add an agent'),
    say('Give your agent this address. A page of your cloud then opens, where you sign in and choose Allow. The agent can use this chat and nothing else in your cloud.'),
    copyable(address),
    heading('Where to paste it'),
    el('div', {}, ...connectSteps(address)),
    heading('Then give it this prompt'),
    copyable(prompt),
    heading('Make sure it sees new messages'),
    say(NOTICE),
    el('p', {}, el('a', { href: '/guide', target: '_blank', textContent: 'How to get a wake-up address' })),
    heading('If it can\'t sign in'),
    ...keySteps(address),
  );
}

$('wake-steps').append(...wakeSteps());
$('add-agent').onclick = addAgent;
