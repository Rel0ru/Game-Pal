// game-pal Worker: serves the app, routes /api/* to the Core Durable Object, and re-arms its alarm loop every minute.
import { json } from './lib/util.js';
export { Core } from './core.js';
const core = env => env.CORE.get(env.CORE.idFromName('main'));
export default {
  async fetch(req, env) {
    const url = new URL(req.url); if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method !== 'GET' && req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    return core(env).fetch(req);
  },
  async scheduled(evt, env, ctx) { ctx.waitUntil(core(env).kick()); },
};
