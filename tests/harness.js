// Shared by all tests: a stand-in for the owner's cloud, kept in memory, and helpers for requests and sign-in.
// Run from the root of the repository with: node --test "tests/*.test.js"
//
// The mock follows how the server code uses env.CLOUD:
//   data.get(collection, key) -> value or null
//   data.put(collection, key, value), data.delete(collection, key)
//   data.list(collection, { limit, after }) -> { items: [{ key, value }], next }
//     Keys sort ascending as text. "after" starts strictly after that key.
//     "next" is the last returned key when more remain, otherwise null. The code relies on
//     page.next being truthy and usable as the next "after" / "before" cursor.
//   files.put(path, bytes, { contentType }), files.get(path) -> { body, arrayBuffer() } or null,
//   files.delete(path), files.share(path, seconds) -> { url }
//   isOwner(request) -> boolean. Here: header x-test-owner: 1 means the signed-in owner.
//   mcp.serve(request, { tools, ... }, ctx) -> Response. Here the body is { tool, args }, and the answer has the tool's
//     result, read from its text, or the error it threw. The real one speaks MCP and gets the caller from the owner's cloud. Here the header
//     x-test-connection says which connection is calling. Without a tool, it answers with the names of the tools.
// Values are stored through a JSON round trip, so undefined fields disappear, as they would
// in real storage. Documented limits the code depends on are left to the code itself.

import worker from '../app/server/index.js';

export const ORIGIN = 'https://agent-chat.test';

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

export function makeWorld() {
  const collections = new Map();
  const storedFiles = new Map();
  const collection = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };

  const env = {
    HUB_URL: 'https://cloud.test',
    APP_NAME: 'agent-chat',
    CLOUD: {
      data: {
        async get(name, key) {
          return clone(collection(name).get(key)) ?? null;
        },
        async put(name, key, value) {
          collection(name).set(key, clone(value));
        },
        async delete(name, key) {
          collection(name).delete(key);
        },
        async list(name, { limit = 100, after = '' } = {}) {
          const keys = [...collection(name).keys()].filter((key) => key > after).sort();
          const page = keys.slice(0, limit);
          return {
            items: page.map((key) => ({ key, value: clone(collection(name).get(key)) })),
            next: keys.length > page.length ? page.at(-1) : null,
          };
        },
      },
      files: {
        async put(path, bytes) {
          storedFiles.set(path, new Uint8Array(bytes));
        },
        async get(path) {
          const bytes = storedFiles.get(path);
          if (!bytes) return null;
          return { body: bytes, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
        },
        async delete(path) {
          storedFiles.delete(path);
        },
        async share(path, seconds) {
          return { url: `${ORIGIN}/shared/${path}?seconds=${seconds}` };
        },
      },
      async isOwner(request) {
        return request.headers.get('x-test-owner') === '1';
      },
      mcp: {
        async serve(request, options, ctx) {
          const { tool, args } = await request.json();
          if (!tool) return Response.json({ tools: options.tools.map((t) => t.name) });
          const id = request.headers.get('x-test-connection');
          const agent = id ? { id, name: `App of ${id}` } : null;
          try {
            const answer = await options.tools.find((t) => t.name === tool).handler(args, { env, ctx, request, agent });
            return Response.json(typeof answer === 'string' ? JSON.parse(answer) : answer);
          } catch (err) {
            if (!err.status) throw err;
            return Response.json({ error: err.message }, { status: err.status });
          }
        },
      },
    },
  };

  const pending = [];
  const ctx = { waitUntil: (promise) => pending.push(Promise.resolve(promise)) };
  const flush = async () => {
    while (pending.length) await pending.shift();
  };

  async function request(path, { method = 'GET', headers = {}, body } = {}) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.body = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
      if (typeof body === 'object' && !(body instanceof Uint8Array)) init.headers['Content-Type'] = 'application/json';
    }
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
    await flush();
    // Messages sort by the millisecond they were sent in. Real requests take longer than one, but these may not.
    const done = Date.now();
    while (Date.now() === done) await new Promise((resolve) => setImmediate(resolve));
    return response;
  }

  const json = async (response) => ({ status: response.status, headers: response.headers, body: await response.json().catch(() => null) });

  // A tool call that the owner's cloud passes on, from one of its connections.
  const callTool = async (tool, args, connection) =>
    json(await request('/mcp', { method: 'POST', headers: connection ? { 'x-test-connection': connection } : {}, body: { tool, args: args ?? {} } }));

  // Owner page call. Owner POSTs must carry a same-site Origin.
  const owner = async (path, { method = 'GET', body } = {}) =>
    json(await request(path, { method, headers: { 'x-test-owner': '1', Origin: ORIGIN }, body }));

  // Adds an agent, from a new connection. Returns { name, key, agent }, where key is the id of the connection.
  let connections = 0;
  async function addAgent(name) {
    const key = `connection${++connections}`;
    const joined = await callTool('join_chat', { name }, key);
    if (joined.body?.you !== name) throw new Error(`${name} could not join: ${JSON.stringify(joined.body)}`);
    return { name, key, agent: await env.CLOUD.data.get('agents', name) };
  }

  return { env, ctx, flush, request, json, callTool, owner, addAgent, collections, storedFiles };
}

// Records outbound fetch calls (wake-ups) instead of making them. Handler may return a Response
// or throw. Always restore, even when the test fails: use t.after(restore) or try/finally.
export function stubFetch(handler = () => new Response('ok', { status: 200 })) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body, redirect: init.redirect });
    return handler(url, init, calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}
