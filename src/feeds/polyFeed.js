// PolyFeed Durable Object: Polymarket US state in memory.
//  - catalog sweep (every 2 h, first run at boot): all active markets, keeping only the families used for matching
//    (game moneylines, asset up/down windows) and a count per category
//  - quote poll (every 60 s): best bid/offer for the slugs the Core object asks for (twins), via the public gateway
import { DurableObject } from 'cloudflare:workers';
import { Poly, compactPmMarket, parseBook } from '../venues/pmus.js';
import { nowS } from '../lib/util.js';
import { blobTable, saveBlob, loadBlob } from '../lib/blob.js';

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
    blobTable(ctx.storage.sql);
    ctx.blockConcurrencyWhile(async () => {
      try {
        const c = await loadBlob(ctx.storage.sql, 'catalog');
        if (c) { this.moneylines = new Map(c.v.moneylines.map(m => [m.slug, m])); this.assets = new Map(c.v.assets.map(m => [m.slug, m])); Object.assign(this.st, c.v.st || {}); this.st.catalogAt = c.at; this.st.restored = true; }
        const w = await loadBlob(ctx.storage.sql, 'want'); if (w) this.want = new Set(w.v);
        const q = await loadBlob(ctx.storage.sql, 'quotes'); if (q) { this.quotesBySlug = new Map(q.v.quotes); this.st.quotesAt = q.v.at; }
      } catch (e) { this.err('restore', e); }
    });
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
      // memory does not survive hibernation (~10 s idle): keep the latest books for Core's next read
      await run('persist', () => saveBlob(this.ctx.storage.sql, 'quotes', { at: this.st.quotesAt, quotes: [...this.quotesBySlug.entries()] }));
    } finally { this.busy = false; }
  }
  // Only the families used for matching are fetched (server-side filters): game moneylines and crypto markets.
  async sweepCatalog() {
    const ml = new Map(), as = new Map(); let n = 0;
    for (const filter of [{ marketTypes: 'moneyline' }, { categories: 'crypto' }]) {
      for await (const page of this.p.pages('/v1/markets', 'markets', { active: 'true', closed: 'false', ...filter })) {
        for (const m of page) {
          n++; const c = compactPmMarket(m);
          if (m.slug.startsWith('aec-') && c.type === 'SPORTS_MARKET_TYPE_MONEYLINE') ml.set(c.slug, c);
          else if (c.asset) as.set(c.slug, c);
        }
      }
    }
    this.moneylines = ml; this.assets = as;
    Object.assign(this.st, { catalogAt: nowS(), catalogCount: n, moneylines: ml.size, assets: as.size, restored: false });
    await saveBlob(this.ctx.storage.sql, 'catalog', { moneylines: [...ml.values()], assets: [...as.values()], st: { catalogCount: n, moneylines: ml.size, assets: as.size } });
  }
  async pollQuotes() {
    const slugs = [...this.want];
    let errs = 0;
    const one = async slug => {
      try { const b = await this.p.get(`/v1/markets/${slug}/book`, {}, { fresh: true }); const q = parseBook(b); if (q) { delete q.bids; delete q.asks; this.quotesBySlug.set(slug, q); } else this.quotesBySlug.delete(slug); }
      catch (e) { errs++; }
    };
    for (let i = 0; i < slugs.length; i += 6) await Promise.all(slugs.slice(i, i + 6).map(one));
    for (const k of this.quotesBySlug.keys()) if (!this.want.has(k)) this.quotesBySlug.delete(k);
    this.st.quotesAt = nowS(); this.st.quoteErrors = errs; this.st.polled = slugs.length;
  }
  // ---- RPC ----
  status() { return { ...this.st, signed: this.p.signed, http: this.p.stats, want: this.want.size, quotes: this.quotesBySlug.size }; }
  games() { return [...this.moneylines.values()]; }
  async setWanted(slugs) {
    const next = new Set(slugs.slice(0, 400)), changed = next.size !== this.want.size || [...next].some(x => !this.want.has(x));
    this.want = next; if (changed) await saveBlob(this.ctx.storage.sql, 'want', [...next]);
    return this.want.size;
  }
  // Quotes for the requested slugs: from the last poll if under 90 s old, else fetched now (bounded).
  async quotes(slugs, maxAge = 90) {
    const t = nowS(), o = {}, missing = [];
    for (const s of slugs) { const q = this.quotesBySlug.get(s); if (q && t - q.t < maxAge) o[s] = q; else missing.push(s); }
    const one = async slug => {
      try { const b = await this.p.get(`/v1/markets/${slug}/book`, {}, { fresh: true }); const q = parseBook(b); if (q) { delete q.bids; delete q.asks; this.quotesBySlug.set(slug, q); o[slug] = q; } }
      catch (e) { /* missing market or not listed yet */ }
    };
    const todo = missing.slice(0, 80);
    for (let i = 0; i < todo.length; i += 8) await Promise.all(todo.slice(i, i + 8).map(one));
    for (const s of Object.keys(o)) o[s] = { ...o[s], fee: (this.moneylines.get(s) || this.assets.get(s))?.fee ?? null };
    return o;
  }
  async market(slug) { return this.p.get('/v1/market/slug/' + slug, {}, { fresh: true }); }
  async book(slug) { return this.p.get(`/v1/markets/${slug}/book`, {}, { fresh: true }); }
  async settlement(slug) { return this.p.get(`/v1/markets/${slug}/settlement`, {}, { fresh: true }); }
}
