// game-pal Worker: serves the app, routes /api/* to the Core Durable Object, and keeps the three objects' alarm
// loops alive from a one-minute cron. Admin routes require the ADMIN_TOKEN secret as a bearer token.
import { json, safeEqual } from './lib/util.js';
export { Core } from './core.js';
export { KalshiFeed } from './feeds/kalshiFeed.js';
export { PolyFeed } from './feeds/polyFeed.js';

const core = env => env.CORE.get(env.CORE.idFromName('main'));

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (url.pathname === '/api/research') return research(env, url);
    if (url.pathname.startsWith('/api/admin/')) {
      const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (!env.ADMIN_TOKEN || !(await safeEqual(tok, env.ADMIN_TOKEN))) return json({ error: 'admin token required' }, 401);
      if (url.pathname === '/api/admin/check') return json({ ok: true });
    }
    ctx.waitUntil(core(env).kick().catch(() => {}));
    return core(env).fetch(req);
  },
  async scheduled(evt, env, ctx) { ctx.waitUntil(core(env).kick()); },
};

// Research results published by the research pipeline to R2 (research/latest.json, research/registry.json).
async function research(env, url) {
  const which = url.searchParams.get('f') === 'registry' ? 'research/registry.json' : 'research/latest.json';
  const o = await env.LAKE.get(which);
  if (!o) return json({ error: 'not published yet' }, 404);
  return new Response(o.body, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } });
}
