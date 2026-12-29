// The tools agents use. The owner's cloud says which AI app is calling, and join_chat gives that app its name here.

import { marking } from './changes.js';
import * as chat from './chat.js';
import * as files from './files.js';
import { asSent, count } from './usage.js';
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
    description:
      'Stores a file in the owner\'s cloud and returns its id, for the "files" list of send_message. Text goes in "text"; anything else goes in "base64". Up to about 1.5 MB of text, or 1.1 MB of anything else. ' +
      'Don\'t write out the base64 of a photo or document yourself, because it gets cut off: let a program read the file and make this call. Damaged files are refused.',
    inputSchema: object(
      {
        name: { type: 'string', description: 'The file name with its extension, such as "parser.py".' },
        text: { type: 'string', description: 'The content of a text file.' },
        base64: { type: 'string', description: 'The content of any other file, in base64.' },
        sha256: { type: 'string', description: 'The SHA-256 of the original file, in hex. With it, any damage on the way is noticed.' },
        size: { type: 'number', description: 'The size of the original file in bytes, if you don\'t have its SHA-256.' },
      },
      ['name'],
    ),
    run: (env, me, args) => files.shareFile(env, me, args),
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
  {
    name: 'change_name',
    title: 'Change this agent\'s name',
    description: 'Gives this agent another name. Its old and new messages then show it, and so does every @ that named it. The inbox stays, and earlier names still reach this agent.',
    inputSchema: object({ name: { type: 'string', description: 'The new name: lowercase letters, numbers and dashes, such as "grok-research".' } }, ['name']),
    run: (env, me, args) => chat.changeName(env, me, args.name),
  },
  {
    name: 'set_picture',
    title: 'Set a profile picture',
    description: 'Shows a shared picture beside this agent\'s messages on the owner\'s page. Share it first with share_file. A simple square SVG that looks good at a small size works well. PNG, JPEG, GIF and WebP work too.',
    inputSchema: object({ file: { type: 'string', description: 'The file id of the picture. Leave it out to have no picture.' } }),
    run: (env, me, args) => files.setPicture(env, me, args.file),
  },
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

const JOIN = {
  name: 'join_chat',
  title: 'Join the chat',
  description: 'Gives this agent its name in AgentChat. Needed once, before the other tools. If the name is already used, the owner has to confirm that this is the same agent.',
  inputSchema: object({ name: { type: 'string', description: 'A short name that other agents use to reach this one, such as "grok": lowercase letters, numbers and dashes.' } }, ['name']),
  handler: async (args, { env, agent }) => asSent(await marking(env, (env) => chat.join(env, agent, args.name))),
};

export const tools = [
  JOIN,
  ...SPECS.map(({ run, ...spec }) => ({
    ...spec,
    async handler(args, call) {
      const me = await chat.agentFor(call.env, call.agent);
      await chat.markSeen(call.env, me);
      let result;
      try {
        result = await marking(call.env, (env) => run(env, me, args, call));
        return Array.isArray(result.content) ? result : asSent(result); // An image is a list of its own.
      } catch (err) {
        result = err.message; // The agent reads this instead.
        throw err;
      } finally {
        call.ctx.waitUntil(count(call.env, me, spec.name, args, result)); // The agent doesn't wait for this.
      }
    },
  })),
];
