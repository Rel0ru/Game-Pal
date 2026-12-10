// PolyFeed Durable Object: Polymarket US state in memory.
//  - catalog sweep (every 2 h, first run at boot): all active markets, keeping only the families used for matching
//    (game moneylines, asset up/down windows) and a count per category
//  - quote poll (every 60 s): best bid/offer for the slugs the Core object asks for (twins), via the public gateway
import { DurableObject } from 'cloudflare:workers';
import { Poly, compactPmMarket, parseBbo } from '../venues/pmus.js';
import { nowS } from '../lib/util.js';

export class PolyFeed extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.p = new Poly(env);
    this.moneylines = new Map();   // slug -> compact
    this.assets = new Map();       // slug -> compact (asset price markets)
    this.quotesBySlug = new Map(); // slug -> bbo
    this.want = new Set();         // slugs to poll
    this.st = { boot: Date.now(), catalogAt: 0, catalogCount: 0, categories: {}, quotesAt: 0, quoteErrors: 0, errors: [], tasks: {} };
    this.busy = false;
  }
  err(where, e) { this.st.errors.unshift({ at: new Date().toISOString(), where, msg: String(e?.message || e).slice(0, 300) }); this.st.errors.length = Math.min(this.st.errors.length, 20); }
  async kick() { const a = await this.ctx.storage.getAlarm(); if (!a) await this.ctx.storage.setAlarm(Date.now() + 1000); return true; }
  async alarm() {
    try { await this.tick(); } catch (e) { this.err('tick', e); }
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }
  async tick() {
    if (this.busy) return; this.busy = true;
    const t = nowS();
    const run = async (name, fn) => { const s = Date.now(); try { await fn(); this.st.tasks[name] = { ms: Date.now() - s, at: t, ok: true }; } catch (e) { this.st.tasks[name] = { ms: Date.now() - s, at: t, ok: false }; this.err(name, e); } };
    try {
      if (t - this.st.catalogAt > 2 * 3600) await run('catalog', () => this.sweepCatalog());
      await run('quotes', () => this.pollQuotes());
    } finally { this.busy = false; }
  }
  async sweepCatalog() {
    const ml = new Map(), as = new Map(), cats = {}; let n = 0;
    for await (const page of this.p.pages('/v1/markets', 'markets', { active: 'true', closed: 'false' })) {
      for (const m of page) {
        n++; cats[m.category] = (cats[m.category] || 0) + 1;
        const c = compactPmMarket(m);
        if (m.slug.startsWith('aec-') && c.type === 'SPORTS_MARKET_TYPE_MONEYLINE') ml.set(c.slug, c);
        else if (c.asset) as.set(c.slug, c);
      }
    }
    this.moneylines = ml; this.assets = as;
    Object.assign(this.st, { catalogAt: nowS(), catalogCount: n, categories: cats, moneylines: ml.size, assets: as.size });
  }
  async pollQuotes() {
    const slugs = [...this.want];
    let errs = 0;
    const one = async slug => {
      try { const b = await this.p.get(`/v1/markets/${slug}/bbo`, {}, { fresh: true }); const q = parseBbo(b); if (q) this.quotesBySlug.set(slug, q); else this.quotesBySlug.delete(slug); }
      catch (e) { errs++; }
    };
    for (let i = 0; i < slugs.length; i += 6) await Promise.all(slugs.slice(i, i + 6).map(one));
    for (const k of this.quotesBySlug.keys()) if (!this.want.has(k)) this.quotesBySlug.delete(k);
    this.st.quotesAt = nowS(); this.st.quoteErrors = errs; this.st.polled = slugs.length;
  }
  // ---- RPC ----
  status() { return { ...this.st, signed: this.p.signed, http: this.p.stats, want: this.want.size, quotes: this.quotesBySlug.size }; }
  games() { return [...this.moneylines.values()]; }
  setWanted(slugs) { this.want = new Set(slugs.slice(0, 400)); return this.want.size; }
  quotes(slugs) { const o = {}; for (const s of slugs) { const q = this.quotesBySlug.get(s); if (q) o[s] = q; } return o; }
  async market(slug) { return this.p.get('/v1/market/slug/' + slug, {}, { fresh: true }); }
  async book(slug) { return this.p.get(`/v1/markets/${slug}/book`, {}, { fresh: true }); }
  async settlement(slug) { return this.p.get(`/v1/markets/${slug}/settlement`, {}, { fresh: true }); }
}
