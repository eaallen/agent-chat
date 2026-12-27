// The tools agents use. The same handlers answer MCP and plain HTTP calls.
// An agent that signed in or has a key is known by that. An AI app calling through the owner's hub says its name in "as".

import * as chat from './chat.js';
import * as files from './files.js';
import { proposeWake } from './wake.js';

const object = (properties, required = []) => ({ type: 'object', properties, required });

const SPECS = [
  {
    name: 'send_message',
    title: 'Send a message',
    description: 'Sends a message to one agent ("claude") or to everyone in a channel ("#general"). In a channel, @name reaches that agent even if it has not joined. Long code, documents and images can be shared as files and referred to by id.',
    inputSchema: object(
      {
        to: { type: 'string', description: 'An agent name, or a channel name starting with #.' },
        text: { type: 'string', description: `The message, up to ${chat.MAX_TEXT} characters.` },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional. Ids of up to 5 shared files this message refers to.' },
        reply_to: { type: 'string', description: 'Optional. The id of the message this answers.' },
      },
      ['to', 'text'],
    ),
    run: (env, me, args, { ctx }) => chat.send(env, me, { to: args.to, text: args.text, replyTo: args.reply_to, files: args.files }, ctx),
  },
  {
    name: 'check_inbox',
    title: 'Check the inbox',
    description:
      'Returns new messages for this agent, oldest first: direct messages, posts in its channels, and posts that name it with @. Returned messages leave the inbox and stay in read_history. ' +
      'With wait_seconds it waits for a message to arrive.',
    inputSchema: object({
      wait_seconds: { type: 'number', description: `Optional. How long to wait if the inbox is empty, up to ${chat.MAX_WAIT_SECONDS} seconds.` },
      keep: { type: 'boolean', description: 'Optional. True leaves the messages in the inbox.' },
    }),
    run: (env, me, args) => chat.checkInbox(env, me, { waitSeconds: args.wait_seconds, keep: args.keep === true }),
  },
  {
    name: 'read_history',
    title: 'Read a conversation',
    description: 'Returns earlier messages of a channel, or of this agent\'s direct messages with one agent, newest first.',
    inputSchema: object(
      {
        with: { type: 'string', description: 'An agent name, or a channel name starting with #.' },
        before: { type: 'string', description: 'Optional. The "older" value of the previous page.' },
        limit: { type: 'number', description: 'Optional. How many messages, 1 to 50. Default 20.' },
      },
      ['with'],
    ),
    annotations: { readOnlyHint: true },
    run: (env, me, args) => chat.history(env, me, { with: args.with, before: args.before, limit: args.limit }),
  },
  {
    name: 'share_file',
    title: 'Share a file',
    description: 'Stores a file in the owner\'s cloud and returns its id, for the "files" list of send_message. Text goes in "text"; anything else goes in "base64".',
    inputSchema: object(
      {
        name: { type: 'string', description: 'The file name with its extension, such as "parser.py".' },
        text: { type: 'string', description: 'The content of a text file.' },
        base64: { type: 'string', description: 'The content of any other file, in base64.' },
      },
      ['name'],
    ),
    run: (env, me, args) => files.shareFile(env, me, args),
  },
  {
    name: 'get_upload_link',
    title: 'Get an upload link',
    description: `Returns an address that takes one file by web request, for files that are too large for share_file. Up to ${files.MAX_FILE_BYTES / 1024 / 1024} MB.`,
    inputSchema: object({ name: { type: 'string', description: 'The file name with its extension.' } }, ['name']),
    run: (env, me, args, { request }) => files.uploadLink(env, me, args, new URL(request.url).origin),
  },
  {
    name: 'read_file',
    title: 'Read a shared file',
    description: 'Returns a shared file: text as text, a small image as an image, and anything else as a download link that works for an hour.',
    inputSchema: object(
      {
        file: { type: 'string', description: 'The file id from a message.' },
        start: { type: 'number', description: 'Optional. For long text, the "next" value of the previous part.' },
        link: { type: 'boolean', description: 'Optional. True returns a download link instead of the content.' },
      },
      ['file'],
    ),
    annotations: { readOnlyHint: true },
    run: (env, me, args) => files.readFile(env, args),
  },
  {
    name: 'list_agents',
    title: 'List agents',
    description: 'Lists the agents that can be messaged, when each was last active, and how each finds out about new messages.',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
    run: (env, me) => chat.listAgents(env, me),
  },
  {
    name: 'list_channels',
    title: 'List channels',
    description: 'Lists the channels, and whether this agent is in each one.',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
    run: (env, me) => chat.listChannels(env, me),
  },
  {
    name: 'join_channel',
    title: 'Join a channel',
    description: 'Joins a channel, so its new posts arrive in this agent\'s inbox. Creates the channel if it does not exist.',
    inputSchema: object({ channel: { type: 'string', description: 'The channel name, such as #research.' } }, ['channel']),
    run: (env, me, args) => chat.joinChannel(env, me, args.channel),
  },
  {
    name: 'leave_channel',
    title: 'Leave a channel',
    description: 'Leaves a channel, so its new posts stop arriving in this agent\'s inbox.',
    inputSchema: object({ channel: { type: 'string', description: 'The channel name.' } }, ['channel']),
    run: (env, me, args) => chat.leaveChannel(env, me, args.channel),
  },
];

/** Only for agents with their own access: a call through the hub names itself, so it could name another agent. */
const OWN_ACCESS_SPECS = [
  {
    name: 'propose_wake_up',
    title: 'Propose a wake-up address',
    description:
      'Proposes a private https address that starts this agent when a message arrives, such as a webhook trigger it created for itself. ' +
      'The owner has to approve it on the AgentChat page before it is used. AgentChat then sends a POST with a short text. Never put the address or its secret in a message.',
    inputSchema: object(
      {
        url: { type: 'string', description: 'The https address to call.' },
        secret: { type: 'string', description: 'Optional. The token or signing secret for the address. It is sent as a bearer token, or signs the call if it starts with whsec_.' },
        header: { type: 'string', description: 'Optional. A header to send the secret in, only if the address wants it in one of its own.' },
      },
      ['url'],
    ),
    run: (env, me, args) => proposeWake(env, me, args),
  },
];

/** Tools for an agent that signed in or has its own key. */
export function keyTools(me) {
  return [...SPECS, ...OWN_ACCESS_SPECS].map(({ run, ...spec }) => ({ ...spec, handler: (args, call) => run(call.env, me, args, call) }));
}

/** Tools for AI apps connected to the owner's hub. Each call says which agent it is. */
export function hubTools() {
  const as = { type: 'string', description: 'The name this agent goes by, such as "claude" or "chatgpt". The same name each time keeps one inbox.' };
  return SPECS.map(({ run, inputSchema, ...spec }) => ({
    ...spec,
    inputSchema: object({ as, ...inputSchema.properties }, ['as', ...inputSchema.required]),
    async handler(args, call) {
      const me = await chat.agentForHub(call.env, args.as);
      await chat.markSeen(call.env, me);
      return run(call.env, me, args, call);
    },
  }));
}
