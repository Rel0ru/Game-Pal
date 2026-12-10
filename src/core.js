// Core Durable Object (SQLite): the signal ledger, cross-venue twins, paper trading, risk limits and the audit log.
// It pulls in-memory state from the two feed objects once a minute and is the only place anything is persisted.
import { DurableObject } from 'cloudflare:workers';
import { SIGNALS, signalList } from './signals/catalog.js';
import { crossVenue } from './signals/arb.js';
import { calSurface, lateFav, lateFavCandidates } from './signals/stat.js';
import { matchGames, cryptoTwins, alignPm } from './match.js';
import { DEFAULT_LIMITS, sanitizeLimits, checkOrder, etDay, sizeForLimit } from './risk.js';
import { kalshiBook, walk } from './lib/books.js';
import { parseBook } from './venues/pmus.js';
import { kalshiFee, pmFee } from './lib/fees.js';
import { json, nowS } from './lib/util.js';
import { blobTable, saveBlob, loadBlob } from './lib/blob.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS emissions (id INTEGER PRIMARY KEY AUTOINCREMENT, sig TEXT NOT NULL, ver INTEGER NOT NULL,
     dkey TEXT NOT NULL UNIQUE, first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
     title TEXT, event TEXT, cat TEXT, close_ts INTEGER, legs TEXT NOT NULL, size INTEGER NOT NULL, cost REAL NOT NULL,
     payoff_min REAL, edge REAL, model_p REAL, best_edge REAL, context TEXT, status TEXT NOT NULL DEFAULT 'open',
     resolved_ts INTEGER, payoff REAL, pnl REAL, outcome TEXT)`,
  `CREATE INDEX IF NOT EXISTS em_sig ON emissions(sig, first_ts)`,
  `CREATE INDEX IF NOT EXISTS em_status ON emissions(status)`,
  `CREATE TABLE IF NOT EXISTS twins (k TEXT NOT NULL, pm TEXT NOT NULL, inverted INTEGER NOT NULL, family TEXT, confidence TEXT,
     note TEXT, first_ts INTEGER, last_ts INTEGER, PRIMARY KEY (k, pm))`,
  `CREATE TABLE IF NOT EXISTS strategies (id TEXT PRIMARY KEY, sig TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'off',
     max_contracts INTEGER NOT NULL DEFAULT 10, min_edge REAL NOT NULL DEFAULT 0, live_approved_ts INTEGER, notes TEXT)`,
  `CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, strategy TEXT, emission_id INTEGER,
     group_id TEXT, mode TEXT NOT NULL, venue TEXT, market TEXT, side TEXT, limit_px REAL, qty REAL, status TEXT NOT NULL,
     fill_qty REAL, fill_px REAL, fee REAL, reason TEXT, risk TEXT, latency_ms INTEGER)`,
  `CREATE INDEX IF NOT EXISTS ord_ts ON orders(ts)`,
  `CREATE TABLE IF NOT EXISTS positions (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT, strategy TEXT, mode TEXT, venue TEXT,
     market TEXT, side TEXT, qty REAL NOT NULL, cost REAL NOT NULL, opened_ts INTEGER, status TEXT NOT NULL DEFAULT 'open',
     settled_ts INTEGER, payoff REAL, pnl REAL)`,
  `CREATE INDEX IF NOT EXISTS pos_status ON positions(status)`,
  `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT, msg TEXT)`,
];
// Paper trading starts on for the guaranteed-payoff structures (the machine-speed candidates); research signals
// are recorded in the ledger only, for hand trading, until their forward record justifies a strategy.
const DEFAULT_STRATEGIES = [
  ['paper-xv-arb', 'XV-ARB', 'paper', 10], ['paper-k-ladder', 'K-LADDER', 'paper', 10],
  ['paper-k-mutex', 'K-MUTEX-NO', 'paper', 10], ['paper-k-bracket', 'K-BRACKET-YES', 'paper', 10],
  ['paper-cal-surface', 'CAL-SURFACE', 'off', 10], ['paper-late-fav', 'LATE-FAV', 'off', 10],
];

export class Core extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    for (const s of SCHEMA) this.sql.exec(s);
    for (const [id, sig, mode, n] of DEFAULT_STRATEGIES) this.sql.exec('INSERT OR IGNORE INTO strategies (id, sig, mode, max_contracts) VALUES (?, ?, ?, ?)', id, sig, mode, n);
    this.live = new Map();     // dkey -> latest opportunity seen this minute (for /api/opps)
    this.liveAt = 0;
    this.gapBuf = [];          // twin quote rows for R2 (H009 lead-lag research)
    this.gapFrom = nowS();
    this.model = null; this.modelAt = 0;
    this.ageCache = new Map(); // ticker -> {age, at}
    this.st = { boot: Date.now(), tickAt: 0, tickMs: 0, errors: [], twins: 0, resolveAt: 0, matchAt: 0, gapArchiveAt: nowS() };
    this.busy = false;
    blobTable(this.sql);
    ctx.blockConcurrencyWhile(async () => {
      try {
        const v = await loadBlob(this.sql, 'view');
        if (v) { this.live = new Map(v.v.live); this.liveAt = v.v.liveAt; this.twinView = v.v.twins; this.st.tickAt = v.v.liveAt; this.st.restored = true; }
      } catch (e) { this.err('restore', e); }
    });
  }
  err(where, e) { this.st.errors.unshift({ at: new Date().toISOString(), where, msg: String(e?.message || e).slice(0, 300) }); this.st.errors.length = Math.min(this.st.errors.length, 25); }
  audit(kind, msg) { this.sql.exec('INSERT INTO audit (ts, kind, msg) VALUES (?, ?, ?)', nowS(), kind, String(msg).slice(0, 2000)); }
  getMeta(k, d = null) { const r = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]; return r ? JSON.parse(r.v) : d; }
  setMeta(k, v) { this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v)); }
  limits() { return { ...DEFAULT_LIMITS, ...(this.getMeta('limits') || {}) }; }
  kfeed() { return this.env.KFEED.get(this.env.KFEED.idFromName('main')); }
  pfeed() { return this.env.PFEED.get(this.env.PFEED.idFromName('main')); }

  async kick() {
    const a = await this.ctx.storage.getAlarm(); if (!a) await this.ctx.storage.setAlarm(Date.now() + 5000);
    await Promise.all([this.kfeed().kick(), this.pfeed().kick()]);
    return true;
  }
  async alarm() {
    try { await this.tick(); } catch (e) { this.err('tick', e); }
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async loadModel() {
    if (this.model && nowS() - this.modelAt < 3600) return this.model;
    try { const o = await this.env.LAKE?.get('models/calibration_v1.json'); if (o) { this.model = await o.json(); this.modelAt = nowS(); } }
    catch (e) { this.err('model', e); }
    return this.model;
  }

  async tick() {
    if (this.busy) return; this.busy = true;
    const t0 = Date.now(), t = nowS();
    try {
      const kf = this.kfeed(), pf = this.pfeed();
      const opps = [];
      // 1. structural opportunities found by the Kalshi feed
      try { const o = await kf.opportunities(); opps.push(...o.list); } catch (e) { this.err('kalshi-opps', e); }
      // 2. twins: re-match games every 10 minutes; crypto windows every tick
      if (t - this.st.matchAt > 600) { try { await this.matchTwins(); } catch (e) { this.err('match', e); } }
      try { opps.push(...await this.crossVenueOpps(t)); } catch (e) { this.err('xv', e); }
      // 3. research-driven signals on the hot set
      try {
        const model = await this.loadModel();
        const hot = await kf.hotMarkets();
        opps.push(...calSurface(hot, model, t));
        const cands = lateFavCandidates(hot, t).slice(0, 60);
        const ages = await this.tradeAges(cands.map(m => m.t), t, kf);
        opps.push(...lateFav(cands, ages, model, t));
      } catch (e) { this.err('research-signals', e); }
      // 4. ledger + paper trading
      const fresh = this.ingest(opps, t);
      for (const em of fresh) { try { await this.paper(em); } catch (e) { this.err('paper', e); } }
      // 5. settlement every 10 minutes
      if (t - this.st.resolveAt > 600) { try { await this.resolve(); } catch (e) { this.err('resolve', e); } this.st.resolveAt = t; }
      if (t - this.st.gapArchiveAt > 600) { try { await this.archiveGaps(); } catch (e) { this.err('gap-archive', e); } }
      this.st.tickAt = t; this.st.tickMs = Date.now() - t0; this.st.lastOpps = opps.length; this.st.lastNew = fresh.length;
      try { await saveBlob(this.sql, 'view', { live: [...this.live.entries()], liveAt: this.liveAt, twins: this.twinView || [] }); } catch (e) { this.err('save-view', e); }
    } finally { this.busy = false; }
  }

  // Age of each market's last trade, from the trades endpoint (cached 10 min). Only used for LATE-FAV candidates.
  async tradeAges(tickers, t, kf) {
    const out = {};
    const need = tickers.filter(x => { const c = this.ageCache.get(x); return !c || t - c.at > 600; }).slice(0, 25);
    for (const x of need) {
      try { const d = await kf.lastTrade(x); this.ageCache.set(x, { lastTs: d, at: t }); } catch (e) { /* skip */ }
    }
    for (const x of tickers) { const c = this.ageCache.get(x); if (c && c.lastTs) out[x] = t - c.lastTs; }
    return out;
  }

  async matchTwins() {
    const [kg, pg] = await Promise.all([this.kfeed().gameEvents(), this.pfeed().games()]);
    if (!kg.length || !pg.length) return;   // a feed is still loading: try again next tick
    const tw = matchGames(kg, pg), t = nowS();
    for (const x of tw) this.sql.exec(`INSERT INTO twins (k, pm, inverted, family, confidence, note, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(k, pm) DO UPDATE SET last_ts = excluded.last_ts, confidence = excluded.confidence`, x.k, x.pm, x.inverted ? 1 : 0, x.family, x.confidence, x.note, t, t);
    this.st.matchAt = t; this.st.lastMatched = tw.length;
  }

  activeTwins(t) {
    const games = this.sql.exec('SELECT * FROM twins WHERE last_ts > ?', t - 3600).toArray().map(r => ({ ...r, inverted: !!r.inverted }));
    return [...games, ...cryptoTwins(t)];
  }

  async crossVenueOpps(t) {
    const twins = this.activeTwins(t);
    this.st.twins = twins.length;
    const pf = this.pfeed(), kf = this.kfeed();
    await pf.setWanted([...new Set(twins.map(x => x.pm))]);
    const [kq, pq] = await Promise.all([kf.quotes(twins.map(x => x.k)), pf.quotes(twins.map(x => x.pm))]);
    const out = [];
    this.twinView = [];
    for (const tw of twins) {
      const k = kq[tw.k], p0 = pq[tw.pm]; const p = alignPm(p0 ? { slug: tw.pm, ...p0 } : null, tw.inverted);
      this.twinView.push({ ...tw, kq: k ? { yb: k.yb, ya: k.ya, ybs: k.ybs, yas: k.yas, close: k.close, sub: k.sub } : null, pq: p ? { bid: p.bid, ask: p.ask, bs: p.bs, as: p.as, t: p.t } : null });
      if (!k || !p) continue;
      this.gapBuf.push([t, tw.k, tw.pm, k.yb, k.ya, p.bid, p.ask].join(','));
      const base = { event: k.e, series: k.s, title: tw.note, cat: tw.family, close: k.close };
      if (tw.confidence === 'rules-checked') {
        for (const r of crossVenue(k, p, { n: 10, mult: k.mult })) {
          // express the PM leg in PM's own terms (long/short side) when the twin is inverted
          r.legs = r.legs.map(l => l.venue === 'pmus' && tw.inverted ? { ...l, side: l.side === 'yes' ? 'no' : 'yes', note: 'PM side inverted vs Kalshi YES' } : l);
          out.push({ sig: 'XV-ARB', ...base, ...r });
        }
      }
      if (k.yb > 0 && k.ya > 0 && p.bid > 0 && p.ask > 0) {
        const km = (k.yb + k.ya) / 2, pm = (p.bid + p.ask) / 2, gap = pm - km;
        if (Math.abs(gap) >= 0.04 && !out.some(o => o.sig === 'XV-ARB' && o.legs[0].market === tw.k)) {
          // buy the cheaper venue's YES-equivalent at its ask
          const leg = gap > 0 ? { venue: 'kalshi', market: tw.k, side: 'yes', price: k.ya, fee: kalshiFee(k.ya, 10, k.mult) }
            : { venue: 'pmus', market: tw.pm, side: tw.inverted ? 'no' : 'yes', price: p.ask, fee: pmFee(p.ask, 10) };
          out.push({ sig: 'XV-GAP', ...base, legs: [leg], size: 10, cost: +(leg.price * 10 + leg.fee).toFixed(4), modelP: null, edge: null,
            context: { kMid: +km.toFixed(4), pmMid: +pm.toFixed(4), gap: +gap.toFixed(4), confidence: tw.confidence } });
        }
      }
    }
    return out;
  }

  dkey(o, t) {
    const legs = o.legs.map(l => `${l.venue}:${l.market}:${l.side}`).sort().join('|');
    return `${o.sig}|${legs}|${etDay(t)}`;   // one ledger entry per opportunity per trading day
  }

  // Write new opportunities to the ledger (entry fields are never edited afterwards); refresh persistence fields of
  // ones already recorded at most every 10 minutes. Returns the emissions created this tick.
  ingest(opps, t) {
    const fresh = []; const seenNow = new Map();
    for (const o of opps) {
      const def = SIGNALS[o.sig]; if (!def) continue;
      const dkey = this.dkey(o, t); seenNow.set(dkey, o);
      const row = this.sql.exec('SELECT id, last_ts, best_edge FROM emissions WHERE dkey = ?', dkey).toArray()[0];
      if (!row) {
        const r = this.sql.exec(`INSERT INTO emissions (sig, ver, dkey, first_ts, last_ts, title, event, cat, close_ts, legs, size, cost, payoff_min, edge, model_p, best_edge, context)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, o.sig, def.v, dkey, t, t, o.title || null, o.event || null, o.cat || null, o.close || null,
          JSON.stringify(o.legs), o.size, o.cost, o.payoffMin ?? null, o.edge ?? null, o.modelP ?? null, o.edge ?? null, JSON.stringify({ ...(o.context || {}), kind: o.kind, dir: o.dir, strikes: o.strikes, source: o.source })).toArray()[0];
        fresh.push({ id: r.id, ...o });
      } else if (t - row.last_ts >= 600) {
        this.sql.exec('UPDATE emissions SET last_ts = ?, seen = seen + 1, best_edge = max(coalesce(best_edge, -1e9), ?) WHERE id = ?', t, o.edge ?? -1e9, row.id);
      }
    }
    this.live = seenNow; this.liveAt = t;
    return fresh;
  }

  // ---------- paper trading ----------
  riskState(t) {
    const exp = this.sql.exec(`SELECT coalesce(sum(cost), 0) AS c FROM positions WHERE status = 'open'`).toArray()[0].c;
    const day = etDay(t);
    const settled = this.sql.exec(`SELECT settled_ts, pnl FROM positions WHERE status = 'settled' AND settled_ts > ?`, t - 2 * 86400).toArray()
      .filter(r => etDay(r.settled_ts) === day).reduce((a, r) => a + (r.pnl || 0), 0);
    const orders = this.sql.exec(`SELECT count(DISTINCT group_id) AS n FROM orders WHERE ts > ? AND status IN ('filled', 'partial')`, t - 3600).toArray()[0].n;
    return { exposureUsd: exp, todayPnlUsd: settled, ordersLastHour: orders };
  }

  async paper(em) {
    const strat = this.sql.exec(`SELECT * FROM strategies WHERE sig = ? AND mode IN ('paper', 'live')`, em.sig).toArray()[0];
    if (!strat) return;
    if (strat.mode === 'live') { this.audit('live-blocked', `${strat.id}: live trading is not enabled in this build; emission ${em.id} handled as paper`); }
    const t = nowS(), t0 = Date.now(), group = `g${em.id}-${t}`, limits = this.limits();
    // re-quote every leg from a fresh order book, at a limit no worse than the emitted price
    const legs = [];
    for (const l of em.legs) {
      let asks = [];
      if (l.venue === 'kalshi') { const b = kalshiBook(await this.kfeed().orderbook(l.market)); asks = l.side === 'yes' ? b.yesAsks : b.noAsks; }
      else { const b = parseBook(await this.pfeed().book(l.market)); asks = l.side === 'yes' ? (b?.asks || []) : (b?.bids || []).map(([p, q]) => [+(1 - p).toFixed(4), q]); }
      legs.push({ ...l, asks });
    }
    const latency = Date.now() - t0;
    const perSet = em.legs.reduce((a, l) => a + l.price + (l.fee / Math.max(1, em.size)), 0);
    let want = Math.min(strat.max_contracts, em.size, sizeForLimit(perSet, strat.max_contracts, limits));
    // fillable size = the smallest leg's depth within its limit
    const fills = legs.map(l => walk(l.asks, want, l.price));
    const qty = Math.floor(Math.min(...fills.map(f => f.qty)));
    const fee = (l, q, px) => (l.venue === 'kalshi' ? kalshiFee(px, q) : pmFee(px, q));
    const cost = qty ? legs.reduce((a, l, i) => a + walk(l.asks, qty, l.price).notional + fee(l, qty, walk(l.asks, qty, l.price).avg), 0) : 0;
    const risk = checkOrder({ costUsd: cost || perSet * Math.max(1, want) }, this.riskState(t), limits);
    let status, reason = null;
    if (want < 1) { status = 'rejected'; reason = `one set costs $${perSet.toFixed(2)}, above the per-order limit`; }
    else if (!risk.ok) { status = 'rejected'; reason = risk.reasons.join('; '); }
    else if (qty < 1) { status = 'missed'; reason = `quote gone after ${latency} ms: no depth at or better than the emitted price on ${legs.filter((l, i) => fills[i].qty < 1).map(l => l.market).join(', ')}`; }
    else status = qty < want ? 'partial' : 'filled';
    for (const l of legs) {
      const f = qty >= 1 && status !== 'rejected' ? walk(l.asks, qty, l.price) : { qty: 0, avg: null };
      const fe = f.qty ? fee(l, f.qty, f.avg) : 0;
      this.sql.exec(`INSERT INTO orders (ts, strategy, emission_id, group_id, mode, venue, market, side, limit_px, qty, status, fill_qty, fill_px, fee, reason, risk, latency_ms)
        VALUES (?, ?, ?, ?, 'paper', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, t, strat.id, em.id, group, l.venue, l.market, l.side, l.price, want, status, f.qty, f.avg, fe, reason, JSON.stringify(risk), latency);
      if (f.qty) this.sql.exec(`INSERT INTO positions (group_id, strategy, mode, venue, market, side, qty, cost, opened_ts) VALUES (?, ?, 'paper', ?, ?, ?, ?, ?, ?)`,
        group, strat.id, l.venue, l.market, l.side, f.qty, f.notional + fe, t);
    }
    this.audit('paper-order', `${strat.id} emission ${em.id}: ${status}${reason ? ' — ' + reason : ''} (qty ${qty}/${want}, ${latency} ms)`);
  }

  // ---------- settlement ----------
  async resolve() {
    const open = this.sql.exec(`SELECT id, legs, sig, cost, size FROM emissions WHERE status = 'open' AND (close_ts IS NULL OR close_ts < ?) LIMIT 400`, nowS() + 60).toArray();
    const pos = this.sql.exec(`SELECT * FROM positions WHERE status = 'open'`).toArray();
    const kt = new Set(), pt = new Set();
    for (const e of open) for (const l of JSON.parse(e.legs)) (l.venue === 'kalshi' ? kt : pt).add(l.market);
    for (const p of pos) (p.venue === 'kalshi' ? kt : pt).add(p.market);
    if (!kt.size && !pt.size) return;
    const ks = kt.size ? await this.kfeed().settlements([...kt]) : {};
    const ps = {};
    for (const slug of [...pt].slice(0, 60)) {
      try { const s = await this.pfeed().settlement(slug); if (s) ps[slug] = s; } catch (e) { /* not settled */ }
    }
    const payout = (venue, market, side) => {
      if (venue === 'kalshi') {
        const s = ks[market]; if (!s || !s.settled) return null;
        if (s.result === 'yes') return side === 'yes' ? 1 : 0;
        if (s.result === 'no') return side === 'no' ? 1 : 0;
        return null;   // scalar/void: leave open for manual review
      }
      const s = ps[market]; const px = s && (s.settlementPx?.value ?? s.settlementPrice?.value ?? s.price?.value ?? s.settlement?.value);
      if (px == null) return null; const v = Number(px); return side === 'yes' ? v : 1 - v;
    };
    const t = nowS();
    for (const e of open) {
      const legs = JSON.parse(e.legs); const pays = legs.map(l => payout(l.venue, l.market, l.side));
      if (pays.some(x => x === null)) continue;
      const payoff = pays.reduce((a, x) => a + x, 0) * e.size;
      this.sql.exec(`UPDATE emissions SET status = 'resolved', resolved_ts = ?, payoff = ?, pnl = ?, outcome = ? WHERE id = ?`, t, payoff, payoff - e.cost, JSON.stringify(pays), e.id);
    }
    for (const p of pos) {
      const x = payout(p.venue, p.market, p.side); if (x === null) continue;
      const pay = x * p.qty;
      this.sql.exec(`UPDATE positions SET status = 'settled', settled_ts = ?, payoff = ?, pnl = ? WHERE id = ?`, t, pay, pay - p.cost, p.id);
    }
  }

  async archiveGaps() {
    if (this.env.LAKE && this.gapBuf.length) {
      const d = new Date(this.gapFrom * 1000).toISOString();
      const body = 'ts,kalshi,pm,k_yb,k_ya,pm_bid,pm_ask\n' + this.gapBuf.join('\n') + '\n';
      const gz = await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
      await this.env.LAKE.put(`twins/quotes/${d.slice(0, 10)}/${d.slice(11, 19).replace(/:/g, '')}.csv.gz`, gz);
    }
    this.gapBuf = []; this.gapFrom = nowS(); this.st.gapArchiveAt = nowS();
  }

  // ---------- read models for the API ----------
  signalStats() {
    const rows = this.sql.exec(`SELECT sig, count(*) AS n, sum(status = 'resolved') AS resolved, sum(CASE WHEN status = 'resolved' THEN pnl END) AS pnl,
      sum(CASE WHEN status = 'resolved' THEN cost END) AS cost, sum(CASE WHEN status = 'resolved' AND pnl > 0 THEN 1 ELSE 0 END) AS wins,
      min(first_ts) AS since, max(first_ts) AS last FROM emissions GROUP BY sig`).toArray();
    const by = Object.fromEntries(rows.map(r => [r.sig, r]));
    return signalList().map(s => {
      const r = by[s.id] || { n: 0, resolved: 0, pnl: 0, cost: 0, wins: 0 };
      return { ...s, forward: { emitted: r.n, resolved: r.resolved || 0, wins: r.wins || 0, pnl: +(r.pnl || 0).toFixed(2), cost: +(r.cost || 0).toFixed(2),
        returnPerDollar: r.cost ? +((r.pnl || 0) / r.cost).toFixed(4) : null, since: r.since || null, last: r.last || null } };
    });
  }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname, t = nowS();
    try {
      if (p === '/api/status') {
        const [k, pm] = await Promise.all([this.kfeed().status().catch(e => ({ error: String(e) })), this.pfeed().status().catch(e => ({ error: String(e) }))]);
        const counts = this.sql.exec(`SELECT count(*) AS n, sum(status = 'open') AS open FROM emissions`).toArray()[0];
        return json({ build: this.env.BUILD || null, buildN: +this.env.BUILD_N || null, core: { ...this.st, emissions: counts, liveOpps: this.live.size, modelLoaded: !!this.model }, kalshi: k, pmus: pm, limits: this.limits() });
      }
      if (p === '/api/opps') {
        const stats = Object.fromEntries(this.signalStats().map(s => [s.id, s.forward]));
        const list = [...this.live.entries()].map(([dkey, o]) => {
          const row = this.sql.exec('SELECT id, first_ts, seen FROM emissions WHERE dkey = ?', dkey).toArray()[0];
          return { ...o, id: row?.id, firstTs: row?.first_ts, seen: row?.seen, record: stats[o.sig] };
        }).sort((a, b) => (b.perContract ?? -1) - (a.perContract ?? -1));
        return json({ at: this.liveAt, list });
      }
      if (p === '/api/signals') return json({ signals: this.signalStats() });
      if (p === '/api/emissions') {
        const sig = url.searchParams.get('sig'), lim = Math.min(500, +url.searchParams.get('limit') || 100);
        const rows = (sig ? this.sql.exec('SELECT * FROM emissions WHERE sig = ? ORDER BY id DESC LIMIT ?', sig, lim) : this.sql.exec('SELECT * FROM emissions ORDER BY id DESC LIMIT ?', lim)).toArray();
        return json({ rows: rows.map(r => ({ ...r, legs: JSON.parse(r.legs), context: r.context ? JSON.parse(r.context) : null, outcome: r.outcome ? JSON.parse(r.outcome) : null })) });
      }
      if (p === '/api/twins') return json({ at: this.st.tickAt, twins: this.twinView || [] });
      if (p === '/api/paper') {
        const strategies = this.sql.exec('SELECT * FROM strategies ORDER BY id').toArray();
        const orders = this.sql.exec('SELECT * FROM orders ORDER BY id DESC LIMIT 200').toArray();
        const positions = this.sql.exec(`SELECT * FROM positions ORDER BY id DESC LIMIT 200`).toArray();
        const totals = this.sql.exec(`SELECT strategy, count(*) AS n, sum(cost) AS cost, sum(coalesce(pnl, 0)) AS pnl, sum(status = 'open') AS open FROM positions GROUP BY strategy`).toArray();
        return json({ limits: this.limits(), risk: this.riskState(t), strategies, orders, positions, totals, liveTrading: { enabled: false, reason: 'The Kalshi key is read-only and live order code is not built. Live mode needs a trading key and your approval.' } });
      }
      if (p === '/api/audit') return json({ rows: this.sql.exec('SELECT * FROM audit ORDER BY id DESC LIMIT 200').toArray() });
      if (p === '/api/export/emissions.csv') {
        const rows = this.sql.exec('SELECT id, sig, ver, first_ts, last_ts, seen, title, event, cat, close_ts, size, cost, payoff_min, edge, model_p, status, resolved_ts, payoff, pnl, legs FROM emissions ORDER BY id').toArray();
        const head = Object.keys(rows[0] || { id: 1 });
        const esc = v => v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
        return new Response([head.join(','), ...rows.map(r => head.map(h => esc(r[h])).join(','))].join('\n'), { headers: { 'content-type': 'text/csv' } });
      }
      // ---- admin (the Worker checks the token before forwarding) ----
      if (p === '/api/admin/limits' && req.method === 'POST') {
        const body = await req.json(); const before = this.limits(); const after = sanitizeLimits(body, before);
        this.setMeta('limits', after); this.audit('limits', `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
        return json({ limits: after });
      }
      if (p === '/api/admin/strategy' && req.method === 'POST') {
        const { id, mode, max_contracts } = await req.json();
        const s = this.sql.exec('SELECT * FROM strategies WHERE id = ?', id).toArray()[0];
        if (!s) return json({ error: 'unknown strategy' }, 404);
        if (mode && !['off', 'paper'].includes(mode)) return json({ error: 'live mode requires a trading key and explicit approval; not available in this build' }, 400);
        const n = max_contracts != null ? Math.max(1, Math.min(1000, Math.floor(+max_contracts))) : s.max_contracts;
        this.sql.exec('UPDATE strategies SET mode = ?, max_contracts = ? WHERE id = ?', mode || s.mode, n, id);
        this.audit('strategy', `${id}: mode ${s.mode} -> ${mode || s.mode}, max ${s.max_contracts} -> ${n}`);
        return json({ ok: true });
      }
      if (p === '/api/admin/tick' && req.method === 'POST') { await this.tick(); return json({ ok: true, st: this.st }); }
      return json({ error: 'not found' }, 404);
    } catch (e) { this.err('fetch ' + p, e); return json({ error: String(e.message || e) }, 500); }
  }
}
