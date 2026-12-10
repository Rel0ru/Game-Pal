// KalshiFeed Durable Object: live Kalshi state held in memory (SQLite row writes are billed, quotes are not stored).
// Idle Durable Objects hibernate after ~10 s and lose memory, so every tick ends by persisting the little state the
// next tick or the Core object needs (one gzip blob), flushing the trade tape to R2, and handing Core the fresh list.
//  - hot sweep (every 60 s): open markets closing within 48 h, kept in memory with quotes
//  - universe sweep (every 20 min): every open event with nested markets; structural checks run page by page and
//    only events that produced an opportunity, or that are game events for cross-venue matching, are retained
//  - trade tape (every 60 s): all public trades since the last poll -> per-market flow windows; raw trades are
//    archived to R2 every 10 min as gzip CSV for research
import { DurableObject } from 'cloudflare:workers';
import { Kalshi, compactMarket } from '../venues/kalshi.js';
import { mutexNoBasket, exhaustiveYesBasket, ladderViolations, isCompleteBracketSet } from '../signals/arb.js';
import { kalshiEventDate, LEAGUES } from '../match.js';
import { calSurface, lateFav, lateFavCandidates } from '../signals/stat.js';
import { nowS } from '../lib/util.js';
import { blobTable, saveBlob, loadBlob } from '../lib/blob.js';

// Markets closing within 48 h. Game markets close 2-4 days after tip-off; twins and positions outside this window are
// quoted on demand by quotes(). Memory matters: the three objects can share one 128 MB isolate.
const HOT_S = 48 * 3600;
const ARCHIVE_EVERY = 0;     // flush the tape every tick: memory does not survive hibernation

export class KalshiFeed extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.k = new Kalshi(env);
    this.hot = new Map();          // ticker -> compact market
    this.eventMeta = new Map();    // event -> {e, s, title, mutex, cat}
    this.series = new Map();       // series -> {cat, mult, feeType, freq, title}
    this.flow = new Map();         // ticker -> {m: Map(minute -> [n, vol, signed, pv]), lastP, lastTs}
    this.opps = { universe: [], hot: [], at: 0 };
    this.games = new Map();        // event -> {event, series, date, teams}
    this.extra = new Map();        // ticker -> compact market fetched on demand (not in the hot set), with .upd
    this.model = null; this.modelAt = 0; this.ageCache = new Map();
    this.tape = { lastTs: nowS() - 120, seen: new Set(), buf: [], bufFrom: nowS(), lastArchive: nowS(), total: 0 };
    this.st = { boot: Date.now(), hotAt: 0, universeAt: 0, seriesAt: 0, tapeAt: 0, hotCount: 0, universeEvents: 0, universeMarkets: 0, errors: [], tasks: {} };
    this.busy = false;
    blobTable(ctx.storage.sql);
    ctx.blockConcurrencyWhile(async () => {
      try {
        const u = await loadBlob(ctx.storage.sql, 'universe');
        if (u) {
          this.eventMeta = new Map(u.v.events.map(e => [e.e, e])); this.series = new Map(u.v.series);
          this.opps.universe = u.v.opps; Object.assign(this.st, u.v.st); this.st.restored = true;
          this.games = new Map((u.v.games || []).map(g => [g.event, g]));
        }
        const h = await loadBlob(ctx.storage.sql, 'tick');
        if (h) { this.opps.hot = h.v.oppsHot || []; this.opps.at = h.v.oppsAt || 0; this.tape.lastTs = h.v.tapeLastTs || this.tape.lastTs; Object.assign(this.st, h.v.st || {}); this.tape.total = h.v.tapeTotal || 0; }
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
      if (t - this.st.seriesAt > 6 * 3600) await run('series', () => this.loadSeries());
      await run('hot', () => this.sweepHot());
      await run('tape', () => this.pollTape());
      if (t - this.st.universeAt > 20 * 60) await run('universe', () => this.sweepUniverse());
      if (t - this.tape.lastArchive >= ARCHIVE_EVERY) await run('archive', () => this.archiveTape());
      await run('persist', () => saveBlob(this.ctx.storage.sql, 'tick', { oppsHot: this.opps.hot, oppsAt: this.opps.at, tapeLastTs: this.tape.lastTs, tapeTotal: this.tape.total,
        st: { hotAt: this.st.hotAt, hotCount: this.st.hotCount, tapeAt: this.st.tapeAt, tapeLastBatch: this.st.tapeLastBatch, seriesAt: this.st.seriesAt, quoteSnapAt: this.st.quoteSnapAt } }));
    } finally { this.busy = false; }
    // hand the fresh opportunities to Core while this instance is still awake (waitUntil also defers hibernation)
    this.ctx.waitUntil(this.env.CORE.get(this.env.CORE.idFromName('main')).feedReady().catch(e => this.err('feedReady', e)));
  }

  async loadSeries() {
    const d = await this.k.get('/series');
    for (const s of d.series || []) this.series.set(s.ticker, { cat: s.category, mult: s.fee_multiplier ?? 1, feeType: s.fee_type, freq: s.frequency, title: s.title });
    this.st.seriesAt = nowS();
  }
  mult(series) { return this.series.get(series)?.mult ?? 1; }

  async sweepHot() {
    const t = nowS(), seen = new Set();
    for await (const page of this.k.pages('/markets', 'markets', { status: 'open', mve_filter: 'exclude', min_close_ts: t, max_close_ts: t + HOT_S })) {
      for (const m of page) { const c = compactMarket(m); delete c.title; this.hot.set(c.t, c); seen.add(c.t); }
    }
    for (const k of this.hot.keys()) if (!seen.has(k)) this.hot.delete(k);
    // events we have not seen metadata for (the universe sweep fills most of them)
    const missing = [...new Set([...this.hot.values()].map(m => m.e))].filter(e => !this.eventMeta.has(e)).slice(0, 400);
    for (let i = 0; i < missing.length; i += 100) {
      const d = await this.k.get('/events', { tickers: missing.slice(i, i + 100).join(','), limit: 200 });
      for (const e of d.events || []) this.rememberEvent(e);
    }
    this.st.hotAt = t; this.st.hotCount = this.hot.size;
    this.opps.hot = this.structural(groupBy([...this.hot.values()], m => m.e), 'hot');
    try { this.opps.hot.push(...await this.researchSignals(t)); } catch (e) { this.err('research-signals', e); }
    this.opps.at = t;
    this.collectGames([...this.hot.values()]);
  }

  // Research-driven signals (CAL-SURFACE, LATE-FAV) on the hot set, computed here so the markets never leave this
  // object; only the resulting opportunities go to Core.
  async researchSignals(t) {
    if (!this.model || t - this.modelAt > 3600) {
      const o = await this.env.LAKE?.get('models/calibration_v1.json');
      if (o) { this.model = await o.json(); this.modelAt = t; }
    }
    if (!this.model) return [];
    const view = [];
    for (const m of this.hot.values()) {
      if (!(m.yb > 0) || !(m.ya > 0)) continue;
      const meta = this.eventMeta.get(m.e);
      view.push({ ...m, cat: meta?.cat || this.series.get(m.s)?.cat || null, etitle: meta?.title || null, mult: this.mult(m.s) });
    }
    const out = calSurface(view, this.model, t);
    const cands = lateFavCandidates(view, t).slice(0, 60);
    const need = cands.filter(m => { const c = this.ageCache.get(m.t); return !c || t - c.at > 600; }).slice(0, 25);
    for (const m of need) { try { this.ageCache.set(m.t, { lastTs: await this.lastTrade(m.t), at: t }); } catch (e) { /* skip */ } }
    const ages = {}; for (const m of cands) { const c = this.ageCache.get(m.t); if (c?.lastTs) ages[m.t] = t - c.lastTs; }
    for (const [k, c] of this.ageCache) if (t - c.at > 7200) this.ageCache.delete(k);
    out.push(...lateFav(cands, ages, this.model, t));
    return out;
  }

  rememberEvent(e) {
    const s = this.series.get(e.series_ticker);
    this.eventMeta.set(e.event_ticker, { e: e.event_ticker, s: e.series_ticker, title: e.title, sub: e.sub_title, mutex: !!e.mutually_exclusive, cat: e.category || s?.cat || null });
  }

  // Structural checks for a set of events: Map(event -> markets[])
  structural(byEvent, source) {
    const out = [];
    for (const [ev, ms] of byEvent) {
      const meta = this.eventMeta.get(ev); if (!meta || ms.length < 2) continue;
      const mult = this.mult(meta.s);
      const live = ms.filter(m => m.status === 'active' || m.status === 'open' || !m.status);
      const base = { event: ev, series: meta.s, title: meta.title, cat: meta.cat, source, close: Math.min(...live.map(m => m.close || Infinity)) };
      if (meta.mutex) {
        const r = mutexNoBasket(live, { n: 10, mult }); if (r) out.push({ sig: 'K-MUTEX-NO', ...base, ...r });
        if (isCompleteBracketSet(live)) { const y = exhaustiveYesBasket(live, { n: 10, mult }); if (y) out.push({ sig: 'K-BRACKET-YES', ...base, ...y }); }
      }
      for (const v of ladderViolations(live, { n: 10, mult }).slice(0, 3)) out.push({ sig: 'K-LADDER', ...base, ...v });
    }
    return out;
  }

  async sweepUniverse() {
    const t = nowS(); let events = 0, markets = 0; const opps = [];
    const prev = this.eventMeta; this.eventMeta = new Map();   // rebuilt from open events only
    const games = new Map();
    for await (const page of this.k.pages('/events', 'events', { status: 'open', with_nested_markets: true, limit: 200 }, 200)) {
      const by = new Map();
      for (const e of page) {
        this.rememberEvent(e); events++;
        const ms = (e.markets || []).map(m => { const c = compactMarket(m); delete c.title; return c; });
        markets += ms.length;
        if (ms.length >= 2) by.set(e.event_ticker, ms);
        if (LEAGUES[e.series_ticker] && ms.length === 2) games.set(e.event_ticker, this.gameOf(e.event_ticker, ms));
      }
      opps.push(...this.structural(by, 'universe'));
    }
    // drop metadata for events that are no longer open and not hot
    this.opps.universe = opps; this.st.universeAt = t; this.st.universeEvents = events; this.st.universeMarkets = markets;
    this.games = games;
    // keep metadata only for open events, then persist what a restart would otherwise have to re-scan
    for (const m of this.hot.values()) if (!this.eventMeta.has(m.e) && prev.has(m.e)) this.eventMeta.set(m.e, prev.get(m.e));
    await saveBlob(this.ctx.storage.sql, 'universe', { events: [...this.eventMeta.values()], series: [...this.series.entries()], opps, games: [...games.values()],
      st: { universeAt: t, universeEvents: events, universeMarkets: markets, seriesAt: this.st.seriesAt } });
  }

  gameOf(ev, list) {
    return { event: ev, series: list[0].s, date: kalshiEventDate(ev), exp: list[0].exp, teams: list.map(m => ({ ticker: m.t, code: m.t.split('-').pop(), name: m.sub })) };
  }
  // Refresh game events seen in the hot set; the universe sweep supplies the rest (game markets close days later).
  collectGames(ms) {
    const by = groupBy(ms.filter(m => LEAGUES[m.s]), m => m.e);
    for (const [ev, list] of by) if (list.length === 2) this.games.set(ev, this.gameOf(ev, list));
    const today = new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 10);
    for (const [ev, g] of this.games) if (g.date && g.date < today) this.games.delete(ev);
  }

  async pollTape() {
    const t = nowS(), from = this.tape.lastTs - 5;   // small overlap; trade ids de-duplicate
    let maxTs = this.tape.lastTs, n = 0;
    const newSeen = new Set();
    for await (const page of this.k.pages('/markets/trades', 'trades', { min_ts: from, max_ts: t }, 60)) {
      for (const tr of page) {
        const id = tr.trade_id; newSeen.add(id);
        if (this.tape.seen.has(id)) continue;
        const ts = Math.floor(Date.parse(tr.created_time) / 1000); if (ts > maxTs) maxTs = ts;
        const p = Number(tr.yes_price_dollars), c = Number(tr.count_fp ?? tr.count), ty = tr.taker_side === 'yes';
        this.tape.buf.push(`${ts},${tr.ticker},${p},${c},${ty ? 'y' : 'n'},${id}`); n++;
        if (tr.ticker.startsWith('KXMV')) continue;
        let f = this.flow.get(tr.ticker); if (!f) { f = { m: new Map(), lastP: p, lastTs: ts }; this.flow.set(tr.ticker, f); }
        const minute = Math.floor(ts / 60), b = f.m.get(minute) || [0, 0, 0, 0];
        b[0]++; b[1] += c; b[2] += ty ? c : -c; b[3] += p * c; f.m.set(minute, b);
        if (ts >= f.lastTs) { f.lastTs = ts; f.lastP = p; }
      }
    }
    this.tape.seen = newSeen; this.tape.lastTs = maxTs; this.tape.total += n; this.st.tapeAt = t; this.st.tapeLastBatch = n;
    // prune flow older than 24 h
    const cut = Math.floor((t - 86400) / 60);
    for (const [k, f] of this.flow) { for (const m of f.m.keys()) if (m < cut) f.m.delete(m); if (!f.m.size) this.flow.delete(k); }
  }

  flowStats(ticker, t = nowS()) {
    const f = this.flow.get(ticker); if (!f) return null;
    const m1 = Math.floor((t - 3600) / 60), m0 = Math.floor((t - 86400) / 60);
    let n1 = 0, v1 = 0, s1 = 0, n24 = 0, v24 = 0, s24 = 0;
    for (const [m, b] of f.m) { if (m >= m0) { n24 += b[0]; v24 += b[1]; s24 += b[2]; } if (m >= m1) { n1 += b[0]; v1 += b[1]; s1 += b[2]; } }
    return { n1, v1, s1, n24, v24, s24, lastP: f.lastP, lastTs: f.lastTs };
  }

  async archiveTape() {
    if (!this.env.LAKE || !this.tape.buf.length) { this.tape.lastArchive = nowS(); return; }
    // trade_id is kept so overlapping polls (the de-dup set does not survive hibernation) can be de-duplicated later
    const body = 'ts,ticker,yes_price,count,taker,trade_id\n' + this.tape.buf.join('\n') + '\n';
    const gz = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const d = new Date(this.tape.bufFrom * 1000).toISOString();
    await this.env.LAKE.put(`kalshi/trades/${d.slice(0, 10)}/${d.slice(11, 19).replace(/:/g, '')}.csv.gz`, gz, { httpMetadata: { contentType: 'application/gzip' } });
    this.tape.buf = []; this.tape.bufFrom = nowS(); this.tape.lastArchive = nowS();
    // hot-set quote snapshot every 10 minutes (spreads and depth are not recoverable from trades)
    if (nowS() - (this.st.quoteSnapAt || 0) < 600) return;
    this.st.quoteSnapAt = nowS();
    const snap = [...this.hot.values()].filter(m => m.yb || m.ya).map(m => [m.t, m.yb, m.ya, m.ybs, m.yas, m.last, m.v24, m.oi, m.close].join(',')).join('\n');
    const sgz = await new Response(new Blob(['ticker,yb,ya,ybs,yas,last,v24,oi,close\n' + snap]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const n = new Date().toISOString();
    await this.env.LAKE.put(`kalshi/quotes/${n.slice(0, 10)}/${n.slice(11, 19).replace(/:/g, '')}.csv.gz`, sgz, { httpMetadata: { contentType: 'application/gzip' } });
  }

  // ---- RPC for the Core object ----
  status() { return { ...this.st, signed: this.k.signed, http: this.k.stats, flowMarkets: this.flow.size, tapeTotal: this.tape.total, tapeBuffered: this.tape.buf.length, extra: this.extra.size, oppsHot: this.opps.hot.length, oppsUniverse: this.opps.universe.length, games: this.games.size, modelLoaded: !!this.model }; }
  opportunities() { return { at: this.opps.at, universeAt: this.st.universeAt, list: [...this.opps.hot, ...this.opps.universe] }; }
  gameEvents() { return [...this.games.values()]; }
  // Quotes for the requested tickers: from the hot set, else fetched now (batched, cached 50 s). Keeps twins and
  // open positions quoted even right after an eviction, before the next hot sweep.
  async quotes(tickers, maxAge = 90) {
    const t = nowS(), out = {}, missing = [];
    for (const x of tickers) {
      const m = this.hot.get(x) || this.extra.get(x);
      if (m && t - m.upd < maxAge) out[x] = { ...m, mult: this.mult(m.s), flow: this.flowStats(x) }; else missing.push(x);
    }
    for (let i = 0; i < Math.min(missing.length, 300); i += 100) {
      try {
        const d = await this.k.get('/markets', { tickers: missing.slice(i, i + 100).join(','), limit: 1000 });
        for (const m of d.markets || []) { const c = compactMarket(m); delete c.title; this.extra.set(c.t, c); out[c.t] = { ...c, mult: this.mult(c.s), flow: this.flowStats(c.t) }; }
      } catch (e) { this.err('quotes', e); }
    }
    for (const [k, m] of this.extra) if (t - m.upd > 3600) this.extra.delete(k);
    return out;
  }
  eventInfo(events) { const o = {}; for (const e of events) o[e] = this.eventMeta.get(e) || null; return o; }
  // Settlement lookup for the ledger: up to 100 tickers per call
  async settlements(tickers) {
    const out = {};
    for (let i = 0; i < tickers.length; i += 100) {
      const d = await this.k.get('/markets', { tickers: tickers.slice(i, i + 100).join(','), limit: 1000 });
      for (const m of d.markets || []) out[m.ticker] = { status: m.status, result: m.result || '', settled: ['settled', 'finalized', 'determined'].includes(m.status), yb: Number(m.yes_bid_dollars), ya: Number(m.yes_ask_dollars), last: Number(m.last_price_dollars), close: m.close_time };
    }
    return out;
  }
  async rules(tickers) {
    const out = {};
    for (let i = 0; i < tickers.length; i += 100) {
      const d = await this.k.get('/markets', { tickers: tickers.slice(i, i + 100).join(','), limit: 1000 });
      for (const m of d.markets || []) out[m.ticker] = { title: m.title, sub: m.yes_sub_title, primary: m.rules_primary || '', secondary: (m.rules_secondary || '').slice(0, 1200) };
    }
    return out;
  }
  async orderbook(ticker) { return this.k.get(`/markets/${ticker}/orderbook`, { depth: 10 }); }
  async lastTrade(ticker) {
    const f = this.flow.get(ticker); if (f) return f.lastTs;
    const d = await this.k.get('/markets/trades', { ticker, limit: 1 });
    const tr = (d.trades || [])[0]; return tr ? Math.floor(Date.parse(tr.created_time) / 1000) : null;
  }
}

function groupBy(xs, f) { const m = new Map(); for (const x of xs) { const k = f(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; }
