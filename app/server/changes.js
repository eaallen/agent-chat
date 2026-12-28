// A record of the last change, so that the owner's page can ask "is anything new?" with one read instead of loading
// everything each time. Agents and the owner change data only inside marking(), which writes the record afterwards.
//
// Collections:
//   settings  changed -> a random text, another one after each change

import { randomText } from './chat.js';

// These change often and say nothing new about messages. The page catches up on when agents were active by itself.
const QUIET = new Set(['seen', 'sending', 'waking']);

/** Runs work(env), and then notes that something changed if it stored or deleted anything the page shows. */
export async function marking(env, work) {
  const { data } = env.CLOUD;
  let changed = false;
  const watched = (method) => (collection, ...rest) => {
    if (!QUIET.has(collection)) changed = true;
    return data[method](collection, ...rest);
  };
  try {
    return await work({ ...env, CLOUD: { ...env.CLOUD, data: { ...data, put: watched('put'), delete: watched('delete') } } });
  } finally {
    // Afterwards, so that whoever sees the new record also finds the change. If this fails, the work is still done and
    // the page finds it a little later.
    if (changed) await data.put('settings', 'changed', randomText(12)).catch(() => {});
  }
}

export const lastChange = (env) => env.CLOUD.data.get('settings', 'changed');
