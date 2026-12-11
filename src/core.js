// Core Durable Object (SQLite): the signal ledger, cross-venue twins, paper trading, risk limits and the audit log.
// It pulls in-memory state from the two feed objects once a minute and is the only place anything is persisted.
import { DurableObject } from 'cloudflare:workers';
import { SIGNALS, signalList } from './signals/catalog.js';
import { crossVenue } from './signals/arb.js';
import { matchGames, cryptoTwins, alignPm } from './match.js';
import { DEFAULT_LIMITS, sanitizeLimits, checkOrder, etDay, sizeForLimit } from './risk.js';
import { kalshiBook, walk } from './lib/books.js';
import { parseBook } from './venues/pmus.js';
import { kalshiFee, pmFee } from './lib/fees.js';
import { json, nowS } from './lib/util.js';
import { blobTable, saveBlob, loadBlob } from './lib/blob.js';
import { rulesRelation } from './ai.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS emissions (id INTEGER PRIMARY KEY AUTOINCREMENT, sig TEXT NOT NULL, ver INTEGER NOT NULL,
     dkey TEXT NOT NULL UNIQUE, first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 1,
     title TEXT, event TEXT, cat TEXT, close_ts INTEGER, legs TEXT NOT NULL, size INTEGER NOT NULL, cost REAL NOT NULL,
     payoff_min REAL, edge REAL, model_p REAL, best_edge REAL, context TEXT, status TEXT NOT NULL DEFAULT 'open',
     resolved_ts INTEGER, payoff REAL, pnl REAL, outcome TEXT, checked_ts INTEGER)`,
  `CREATE INDEX IF NOT EXISTS em_sig ON emissions(sig, first_ts)`,
  `CREATE INDEX IF NOT EXISTS em_status ON emissions(status)`,
  `CREATE TABLE IF NOT EXISTS twins (k TEXT NOT NULL, pm TEXT NOT NULL, inverted INTEGER NOT NULL, family TEXT, confidence TEXT,
     note TEXT, first_ts INTEGER, last_ts INTEGER, exp INTEGER, PRIMARY KEY (k, pm))`,
  `CREATE TABLE IF NOT EXISTS strategies (id TEXT PRIMARY KEY, sig TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'off',
     max_contracts INTEGER NOT NULL DEFAULT 10, min_edge REAL NOT NULL DEFAULT 0, max_days REAL NOT NULL DEFAULT 7,
     live_approved_ts INTEGER, notes TEXT)`,
  `CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, strategy TEXT, emission_id INTEGER,
     group_id TEXT, mode TEXT NOT NULL, venue TEXT, market TEXT, side TEXT, limit_px REAL, qty REAL, status TEXT NOT NULL,
     fill_qty REAL, fill_px REAL, fee REAL, reason TEXT, risk TEXT, latency_ms INTEGER)`,
  `CREATE INDEX IF NOT EXISTS ord_ts ON orders(ts)`,
  `CREATE TABLE IF NOT EXISTS positions (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT, strategy TEXT, mode TEXT, venue TEXT,
     market TEXT, side TEXT, qty REAL NOT NULL, cost REAL NOT NULL, opened_ts INTEGER, status TEXT NOT NULL DEFAULT 'open',
     settled_ts INTEGER, payoff REAL, pnl REAL)`,
  `CREATE INDEX IF NOT EXISTS pos_status ON positions(status)`,
  `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT, msg TEXT)`,
  `CREATE TABLE IF NOT EXISTS ai_checks (k TEXT PRIMARY KEY, verdict TEXT NOT NULL, ts INTEGER NOT NULL)`,
];
// Paper trading starts on for the guaranteed-payoff structures (the machine-speed candidates); research signals
// are recorded in the ledger only, for hand trading, until their forward record justifies a strategy.
const MIGRATIONS = [['twins', 'exp', 'INTEGER'], ['emissions', 'checked_ts', 'INTEGER'], ['strategies', 'max_days', 'REAL NOT NULL DEFAULT 7']];
// Signals whose payoff is guaranteed at the emitted prices. Their record only means something if those prices could
// actually be traded, so each new emission is re-checked against fresh order books and voided when it could not fill.
const GUARANTEED = new Set(['K-LADDER', 'K-MUTEX-NO', 'K-BRACKET-YES', 'XV-ARB']);
// Research signals are found on listing quotes that can be a minute old; each new emission is re-quoted on a fresh
// order book and its entry set to that ask, so the forward record is priced at what could actually be paid.
const RESEARCH = new Set(['CAL-SURFACE', 'LATE-FAV']);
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
    // additive column migrations for tables created by earlier builds (CREATE TABLE IF NOT EXISTS does not add columns)
    for (const [table, col, type] of MIGRATIONS) {
      const have = this.sql.exec(`PRAGMA table_info(${table})`).toArray().some(r => r.name === col);
      if (!have) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
    for (const [id, sig, mode, n] of DEFAULT_STRATEGIES) this.sql.exec('INSERT OR IGNORE INTO strategies (id, sig, mode, max_contracts) VALUES (?, ?, ?, ?)', id, sig, mode, n);
    this.live = new Map();     // dkey -> latest opportunity seen this minute (for /api/opps)
    this.liveAt = 0;
    this.gapBuf = [];          // twin quote rows for R2 (H009 lead-lag research)
    this.gapFrom = nowS();
    this.st = { boot: Date.now(), tickAt: 0, tickMs: 0, errors: [], twins: 0, resolveAt: 0, matchAt: 0, gapArchiveAt: nowS() };
    this.busy = false;
    blobTable(this.sql);
    ctx.blockConcurrencyWhile(async () => {
      try {
        const v = await loadBlob(this.sql, 'view');
        if (v) { this.live = new Map(v.v.live); this.liveAt = v.v.liveAt; this.twinView = v.v.twins; this.st.tickAt = v.v.liveAt; this.st.restored = true; }
        // schedules survive hibernation, or every wake-up would re-match ~1000 twins and re-scan settlements
        Object.assign(this.st, this.getMeta('times', {}));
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
  // The Kalshi feed calls this at the end of each of its ticks; the alarm is a fallback if the feed stalls.
  async feedReady() { if (nowS() - (this.st.tickAt || 0) >= 30) await this.tick(); return true; }
  async alarm() {
    try { if (nowS() - (this.st.tickAt || 0) >= 50) await this.tick(); } catch (e) { this.err('tick', e); }
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async tick() {
    if (this.busy) return; this.busy = true;
    const t0 = Date.now(), t = nowS();
    this.st.tickAt = t;   // claim the slot so a concurrent feedReady/alarm does not start a second tick
    try {
      const kf = this.kfeed(), pf = this.pfeed();
      const opps = [];
      // 1. structural opportunities found by the Kalshi feed
      try { const o = await kf.opportunities(); opps.push(...o.list); } catch (e) { this.err('kalshi-opps', e); }
      // 2. twins: re-match games every 10 minutes; crypto windows every tick
      if (t - (this.st.matchAt || 0) > 600) { try { await this.matchTwins(); } catch (e) { this.err('match', e); } }
      try { opps.push(...await this.crossVenueOpps(t)); } catch (e) { this.err('xv', e); }
      try { await this.aiCheckTwins((this.twinView || []).filter(x => x.kq && x.pq)); } catch (e) { this.err('ai-twins', e); }
      // (research-driven signals are computed inside KalshiFeed and arrive with the structural list above)
      // 4. ledger + paper trading
      const fresh = this.ingest(opps, t);
      try { await this.refreshMarks(); } catch (e) { this.err('marks', e); }
      for (const em of fresh) {
        try {
          if (GUARANTEED.has(em.sig)) { const v = await this.verify(em); if (!v.ok) continue; }
          if (RESEARCH.has(em.sig)) { const ok = await this.requote(em); if (!ok) continue; }
          await this.paper(em);
        } catch (e) { this.err('paper', e); }
      }
      // 5. settlement every 10 minutes
      if (t - (this.st.resolveAt || 0) > 600) { try { await this.resolve(); } catch (e) { this.err('resolve', e); } this.st.resolveAt = t; this.saveTimes(); }
      try { await this.archiveGaps(); } catch (e) { this.err('gap-archive', e); }   // every tick: memory does not survive hibernation
      this.st.tickAt = t; this.st.tickMs = Date.now() - t0; this.st.lastOpps = opps.length; this.st.lastNew = fresh.length;
      try { await saveBlob(this.sql, 'view', { live: [...this.live.entries()], liveAt: this.liveAt, twins: this.twinView || [] }); } catch (e) { this.err('save-view', e); }
    } finally { this.busy = false; }
  }

  async matchTwins() {
    const [kg, pg] = await Promise.all([this.kfeed().gameEvents(), this.pfeed().games()]);
    if (!kg.length || !pg.length) return;   // a feed is still loading: try again next tick
    const tw = matchGames(kg, pg), t = nowS();
    const exp = Object.fromEntries(kg.flatMap(g => g.teams.map(tm => [tm.ticker, g.exp || null])));
    for (const x of tw) this.sql.exec(`INSERT INTO twins (k, pm, inverted, family, confidence, note, first_ts, last_ts, exp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(k, pm) DO UPDATE SET last_ts = excluded.last_ts, exp = excluded.exp,
        confidence = CASE WHEN twins.confidence = 'ai-checked' THEN twins.confidence ELSE excluded.confidence END
      WHERE twins.last_ts < excluded.last_ts - 3600 OR (twins.confidence IS NOT excluded.confidence AND twins.confidence != 'ai-checked')`, x.k, x.pm, x.inverted ? 1 : 0, x.family, x.confidence, x.note, t, t, exp[x.k] ?? null);
    this.st.matchAt = t; this.st.lastMatched = tw.length; this.saveTimes();
  }
  saveTimes() { this.setMeta('times', { matchAt: this.st.matchAt || 0, resolveAt: this.st.resolveAt || 0, lastMatched: this.st.lastMatched || 0 }); }

  // Name-match twins get an AI comparison of Kalshi's rules with the PM market description. Only an "equivalent" verdict
  // with no listed differences upgrades the pair to 'ai-checked', which lets it feed XV-ARB. At most 6 per tick, cached.
  async aiCheckTwins(twins) {
    const todo = twins.filter(x => x.confidence === 'name-match' && !x.family.startsWith('updown'))
      .filter(x => !this.sql.exec('SELECT 1 FROM ai_checks WHERE k = ?', `twin|${x.k}|${x.pm}`).toArray().length).slice(0, 6);
    if (!todo.length) return;
    const rules = await this.kfeed().rules(todo.map(x => x.k));
    for (const x of todo) {
      try {
        const pm = await this.pfeed().market(x.pm); const desc = pm?.market?.description;
        const k = rules[x.k]; if (!k || !desc) continue;
        // A = Kalshi YES; B = the PM side mapped to it, named explicitly (the long side, or the short side when inverted)
        const side = (pm.market.marketSides || []).find(s => !!s.long === !x.inverted);
        const who = side?.team?.name || side?.description;
        if (!who) continue;
        const pmText = `Contract B pays $1 if ${who} wins, under these market rules: ${desc}`;
        const v = await this.aiRelation(`twin|${x.k}|${x.pm}`, `${k.title}. ${k.primary}\n${k.secondary}`, pmText);
        if (!v.error && v.relation === 'equivalent' && !v.differences) {
          this.sql.exec(`UPDATE twins SET confidence = 'ai-checked' WHERE k = ? AND pm = ?`, x.k, x.pm);
          this.audit('ai-twin', `${x.k} ↔ ${x.pm}: equivalent — ${v.reason}`);
        } else this.audit('ai-twin', `${x.k} ↔ ${x.pm}: ${v.error || v.relation}${v.differences ? ' — ' + v.differences : ''}`);
      } catch (e) { this.err('ai-twin', e); }
    }
  }

  activeTwins(t) {
    const games = this.sql.exec('SELECT * FROM twins WHERE last_ts > ?', t - 3 * 3600).toArray().map(r => ({ ...r, inverted: !!r.inverted }));
    return [...games, ...cryptoTwins(t)];
  }

  async crossVenueOpps(t) {
    const all = this.activeTwins(t);
    // quote every minute only what can move soon: crypto windows and games within ~36 h (Kalshi expected expiration)
    const near = x => x.family.startsWith('updown') || !x.exp || x.exp - t < 36 * 3600;
    const twins = all.filter(near);
    this.st.twins = all.length; this.st.twinsQuoted = twins.length;
    const pf = this.pfeed(), kf = this.kfeed();
    await pf.setWanted([...new Set(twins.map(x => x.pm))]);
    // fast-moving twins (crypto windows, games likely in play: expected end within 4 h) get Kalshi quotes <= 15 s old
    const fast = x => x.family.startsWith('updown') || (x.exp && x.exp - t < 4 * 3600);
    const crypto = twins.filter(fast).map(x => x.k), games = twins.filter(x => !fast(x)).map(x => x.k);
    const [kq1, kq2, pq1, pq2] = await Promise.all([kf.quotes(crypto, 15), kf.quotes(games), pf.quotes(twins.filter(fast).map(x => x.pm), 15), pf.quotes(twins.filter(x => !fast(x)).map(x => x.pm))]);
    const kq = { ...kq1, ...kq2 }, pq = { ...pq1, ...pq2 };
    const out = [];
    this.twinView = [];
    for (const tw of twins) {
      const k = kq[tw.k], p0 = pq[tw.pm]; const p = alignPm(p0 ? { slug: tw.pm, ...p0 } : null, tw.inverted);
      this.twinView.push({ ...tw, kq: k ? { yb: k.yb, ya: k.ya, ybs: k.ybs, yas: k.yas, close: k.close, sub: k.sub } : null, pq: p ? { bid: p.bid, ask: p.ask, bs: p.bs, as: p.as, t: p.t } : null });
      if (!k || !p) continue;
      this.gapBuf.push([t, tw.k, tw.pm, k.yb, k.ya, p.bid, p.ask].join(','));
      const base = { event: k.e, series: k.s, title: tw.note, cat: tw.family, close: k.close };
      if (tw.confidence === 'rules-checked' || tw.confidence === 'ai-checked') {
        // hand trades pay at least the app Tier 1 coefficient; a market with a higher coefficient charges that
        const theta = Math.max(0.11, p0.fee || 0);
        for (const r of crossVenue(k, p, { n: 10, mult: k.mult, theta })) {
          // express the PM leg in PM's own terms (long/short side) when the twin is inverted
          r.legs = r.legs.map(l => l.venue === 'pmus' && tw.inverted ? { ...l, side: l.side === 'yes' ? 'no' : 'yes', note: 'PM side inverted vs Kalshi YES' } : l);
          out.push({ sig: 'XV-ARB', ...base, ...r });
        }
      }
      // a mid only means something when the book is tight (both spreads <= 6 cents) and the two quotes are
      // near-simultaneous (taken within 20 s of each other); asynchronous quotes on fast markets fake disagreement
      const skew = Math.abs((k.upd || 0) - (p.t || 0));
      if (k.yb > 0 && k.ya > 0 && p.bid > 0 && p.ask > 0 && k.ya - k.yb <= 0.06 + 1e-9 && p.ask - p.bid <= 0.06 + 1e-9 && skew <= 20) {
        const km = (k.yb + k.ya) / 2, pm = (p.bid + p.ask) / 2, gap = pm - km;
        if (Math.abs(gap) >= 0.04 && !out.some(o => o.sig === 'XV-ARB' && o.legs[0].market === tw.k)) {
          // buy the cheaper venue's YES-equivalent at its ask
          const leg = gap > 0 ? { venue: 'kalshi', market: tw.k, side: 'yes', price: k.ya, fee: kalshiFee(k.ya, 10, k.mult) }
            : { venue: 'pmus', market: tw.pm, side: tw.inverted ? 'no' : 'yes', price: p.ask, fee: pmFee(p.ask, 10, Math.max(0.11, p0.fee || 0)) };
          out.push({ sig: 'XV-GAP', ...base, legs: [leg], size: 10, cost: +(leg.price * 10 + leg.fee).toFixed(4), modelP: null, edge: null,
            context: { kMid: +km.toFixed(4), pmMid: +pm.toFixed(4), gap: +gap.toFixed(4), kSpread: +(k.ya - k.yb).toFixed(4), pmSpread: +(p.ask - p.bid).toFixed(4), quoteSkewS: skew, confidence: tw.confidence } });
        }
      }
    }
    return out;
  }

  dkey(o, t) {
    const legs = o.legs.map(l => `${l.venue}:${l.market}:${l.side}`).sort().join('|');
    // one ledger entry per opportunity per trading day; guaranteed-payoff structures get an hourly bucket so a pair
    // voided on stale quotes is re-verified when it reappears later
    return GUARANTEED.has(o.sig) ? `${o.sig}|${legs}|${etDay(t)}|${Math.floor(t / 3600)}` : `${o.sig}|${legs}|${etDay(t)}`;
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

  async freshAsks(l) {
    if (l.venue === 'kalshi') { const b = kalshiBook(await this.kfeed().orderbook(l.market)); return l.side === 'yes' ? b.yesAsks : b.noAsks; }
    const b = parseBook(await this.pfeed().book(l.market));
    return l.side === 'yes' ? (b?.asks || []) : (b?.bids || []).map(([p, q]) => [+(1 - p).toFixed(4), q]);
  }
  // Fresh-book check for a guaranteed-payoff emission: every leg must have at least one contract at or better than the
  // emitted price. Unexecutable emissions are voided with the reason, so they never count as wins.
  // Cached AI verdict for a pair of rule texts.
  async aiRelation(key, rulesA, rulesB) {
    const hit = this.sql.exec('SELECT verdict, ts FROM ai_checks WHERE k = ?', key).toArray()[0];
    if (hit) { const v = JSON.parse(hit.verdict); if (!v.error || nowS() - hit.ts < 6 * 3600) return v; }
    const v = await rulesRelation(this.env, rulesA, rulesB);
    // failures are cached too (retried after 6 h) so one bad pair cannot use every tick's AI budget
    this.sql.exec('INSERT OR REPLACE INTO ai_checks (k, verdict, ts) VALUES (?, ?, ?)', key, JSON.stringify(v), nowS());
    return v;
  }
  // K-LADDER pays only if the unlikely contract's YES implies the likely contract's YES. Ask the rules, not the strikes.
  async ladderRulesOk(em) {
    const [likely, unlikely] = [em.legs.find(l => l.side === 'yes'), em.legs.find(l => l.side === 'no')];
    if (!likely || !unlikely) return { ok: false, reason: 'unexpected legs' };
    const r = await this.kfeed().rules([likely.market, unlikely.market]);
    const A = r[likely.market], B = r[unlikely.market];
    if (!A || !B) return { ok: false, reason: 'rules unavailable' };
    const v = await this.aiRelation(`ladder|${likely.market}|${unlikely.market}`, `${A.primary}\n${A.secondary}`, `${B.primary}\n${B.secondary}`);
    if (v.error) return { ok: false, reason: 'AI check failed: ' + v.error, verdict: v };
    return { ok: (v.relation === 'B_implies_A' || v.relation === 'equivalent') && v.same_underlying, verdict: v,
      reason: `rules: ${v.relation}${v.same_underlying ? '' : ', different underlying'} — ${v.reason}` };
  }
  async verify(em) {
    if (em.sig === 'K-LADDER') {
      const rc = await this.ladderRulesOk(em);
      if (!rc.ok) {
        const row = this.sql.exec('SELECT context FROM emissions WHERE id = ?', em.id).toArray()[0];
        const ctx = { ...(row?.context ? JSON.parse(row.context) : {}), rulesCheck: rc };
        this.sql.exec(`UPDATE emissions SET context = ?, status = 'void', resolved_ts = ?, outcome = ? WHERE id = ?`, JSON.stringify(ctx), nowS(), JSON.stringify({ reason: rc.reason }), em.id);
        this.audit('rules-check', `emission ${em.id} voided: ${rc.reason}`);
        return { ok: false };
      }
    }
    const t0 = Date.now(), legs = [];
    for (const l of em.legs) { const asks = await this.freshAsks(l); const f = walk(asks, em.size, l.price); legs.push({ market: l.market, side: l.side, emitted: l.price, best: asks[0]?.[0] ?? null, fillable: f.qty }); }
    const ms = Date.now() - t0, ok = legs.every(l => l.fillable >= 1);
    const row = this.sql.exec('SELECT context FROM emissions WHERE id = ?', em.id).toArray()[0];
    const ctx = { ...(row?.context ? JSON.parse(row.context) : {}), verify: { ok, ms, legs } };
    if (ok) this.sql.exec('UPDATE emissions SET context = ? WHERE id = ?', JSON.stringify(ctx), em.id);
    else this.sql.exec(`UPDATE emissions SET context = ?, status = 'void', resolved_ts = ?, outcome = ? WHERE id = ?`, JSON.stringify(ctx), nowS(),
      JSON.stringify({ reason: `not executable on fresh books ${ms} ms later` }), em.id);
    return { ok, ms, legs };
  }

  async requote(em) {
    const l = em.legs[0], t0 = Date.now();
    const asks = await this.freshAsks(l), best = asks[0]?.[0] ?? null;
    const row = this.sql.exec('SELECT context FROM emissions WHERE id = ?', em.id).toArray()[0];
    const ctx = { ...(row?.context ? JSON.parse(row.context) : {}), listingAsk: l.price, freshAsk: best, requoteMs: Date.now() - t0 };
    const f = best != null ? walk(asks, em.size, 0.99) : { qty: 0 };
    let reason = null;
    if (best == null || f.qty < 1) reason = 'no ask on a fresh order book';
    const n = Math.max(1, Math.floor(f.qty || 0)), avg = f.avg ?? best;
    const fee = best != null ? kalshiFee(avg, n) : 0;
    const per = em.modelP != null && best != null ? em.modelP - avg - fee / n : null;
    if (!reason && em.sig === 'CAL-SURFACE' && !(per >= 0.03)) reason = `fresh ask ${(avg * 100).toFixed(1)}c leaves ${per == null ? '?' : (per * 100).toFixed(1)}c per contract, below the 3c threshold`;
    if (!reason && avg >= 0.99) reason = 'fresh ask at 99c or more';
    if (reason) {
      this.sql.exec(`UPDATE emissions SET context = ?, status = 'void', resolved_ts = ?, outcome = ? WHERE id = ?`, JSON.stringify(ctx), nowS(), JSON.stringify({ reason }), em.id);
      return false;
    }
    const legs = [{ ...l, price: +avg.toFixed(4), fee }];
    this.sql.exec('UPDATE emissions SET legs = ?, size = ?, cost = ?, edge = ?, best_edge = ?, context = ? WHERE id = ?',
      JSON.stringify(legs), n, +(avg * n + fee).toFixed(4), per == null ? null : +(per * n).toFixed(4), per == null ? null : +(per * n).toFixed(4), JSON.stringify(ctx), em.id);
    return true;
  }

  // ---------- paper trading ----------
  // Daily loss = today's settled P&L + open positions marked at the bid of the side held (cost if no quote).
  riskState(t) {
    const open = this.sql.exec(`SELECT venue, market, side, qty, cost FROM positions WHERE status = 'open'`).toArray();
    const exp = open.reduce((a, p) => a + p.cost, 0);
    const day = etDay(t);
    const settled = this.sql.exec(`SELECT settled_ts, pnl FROM positions WHERE status = 'settled' AND settled_ts > ?`, t - 2 * 86400).toArray()
      .filter(r => etDay(r.settled_ts) === day).reduce((a, r) => a + (r.pnl || 0), 0);
    let marks = 0;
    for (const p of open) {
      const q = this.marks?.[p.venue + ':' + p.market];
      const bid = q ? (p.side === 'yes' ? q.bid : (q.ask != null ? 1 - q.ask : null)) : null;
      marks += bid != null ? bid * p.qty - p.cost : 0;
    }
    const orders = this.sql.exec(`SELECT count(DISTINCT group_id) AS n FROM orders WHERE ts > ? AND status IN ('filled', 'partial')`, t - 3600).toArray()[0].n;
    return { exposureUsd: exp, todayPnlUsd: settled + marks, settledTodayUsd: settled, openMarksUsd: marks, ordersLastHour: orders };
  }
  async refreshMarks() {
    const open = this.sql.exec(`SELECT DISTINCT venue, market FROM positions WHERE status = 'open'`).toArray();
    const kt = open.filter(p => p.venue === 'kalshi').map(p => p.market), pt = open.filter(p => p.venue === 'pmus').map(p => p.market);
    const [kq, pq] = await Promise.all([kt.length ? this.kfeed().quotes(kt) : {}, pt.length ? this.pfeed().quotes(pt) : {}]);
    const m = {};
    for (const [k, q] of Object.entries(kq)) m['kalshi:' + k] = { bid: q.yb || null, ask: q.ya || null };
    for (const [k, q] of Object.entries(pq)) m['pmus:' + k] = { bid: q.bid, ask: q.ask };
    this.marks = m;
  }

  async paper(em) {
    const strat = this.sql.exec(`SELECT * FROM strategies WHERE sig = ? AND mode IN ('paper', 'live')`, em.sig).toArray()[0];
    if (!strat) return;
    const t1 = nowS();
    if (em.close && em.close - t1 > strat.max_days * 86400) {
      this.audit('paper-skip', `${strat.id} emission ${em.id}: closes in ${Math.round((em.close - t1) / 86400)} days, above the strategy's ${strat.max_days}-day cap`);
      return;
    }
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
    // rotate through unresolved rows (least recently checked first) so stuck rows cannot starve newer ones
    const open = this.sql.exec(`SELECT id, legs, sig, cost, size, close_ts FROM emissions WHERE status = 'open' AND (close_ts IS NULL OR close_ts < ?)
      ORDER BY coalesce(checked_ts, 0) LIMIT 300`, nowS() + 60).toArray();
    const tNow = nowS();
    for (const e of open) this.sql.exec('UPDATE emissions SET checked_ts = ? WHERE id = ?', tNow, e.id);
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
      // GET /v1/markets/{slug}/settlement -> {"slug": ..., "settlement": 1}: the long side's payout (404 until settled)
      const s = ps[market]; const raw = s && (typeof s.settlement === 'object' ? s.settlement?.value : s.settlement);
      if (raw == null) return null; const v = Number(raw); if (!isFinite(v)) return null; return side === 'yes' ? v : 1 - v;
    };
    const t = nowS();
    for (const e of open) {
      const legs = JSON.parse(e.legs); const pays = legs.map(l => payout(l.venue, l.market, l.side));
      if (pays.some(x => x === null)) {
        if (e.close_ts && t - e.close_ts > 30 * 86400) this.sql.exec(`UPDATE emissions SET status = 'void', resolved_ts = ?, outcome = ? WHERE id = ?`, t, JSON.stringify({ reason: 'unsettled 30 days after close (scalar, voided or unreadable)' }), e.id);
        continue;
      }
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
    const rows = this.sql.exec(`SELECT sig, count(*) AS n, sum(status = 'void') AS voided, sum(status = 'resolved') AS resolved, sum(CASE WHEN status = 'resolved' THEN pnl END) AS pnl,
      sum(CASE WHEN status = 'resolved' THEN cost END) AS cost, sum(CASE WHEN status = 'resolved' AND pnl > 0 THEN 1 ELSE 0 END) AS wins,
      min(first_ts) AS since, max(first_ts) AS last, count(DISTINCT event) AS events,
      count(DISTINCT CASE WHEN status = 'resolved' THEN event END) AS resolved_events, ver FROM emissions GROUP BY sig, ver`).toArray();
    // per-event return: sum pnl / sum cost within each event, then the share of events that made money
    const ev = this.sql.exec(`SELECT sig, ver, event, sum(pnl) AS pnl FROM emissions WHERE status = 'resolved' GROUP BY sig, ver, event`).toArray().filter(r => SIGNALS[r.sig] && r.ver === SIGNALS[r.sig].v);
    const evWins = {}; for (const r of ev) { evWins[r.sig] = evWins[r.sig] || [0, 0]; evWins[r.sig][0]++; if (r.pnl > 0) evWins[r.sig][1]++; }
    // the record shown is the current version's; earlier versions stay in the ledger and are counted separately
    const by = {}, prior = {};
    for (const r of rows) { if (SIGNALS[r.sig] && r.ver === SIGNALS[r.sig].v) by[r.sig] = r; else prior[r.sig] = (prior[r.sig] || 0) + r.n; }
    return signalList().map(s => {
      const r = by[s.id] || { n: 0, resolved: 0, pnl: 0, cost: 0, wins: 0 };
      return { ...s, forward: { version: s.v, priorVersionEmissions: prior[s.id] || 0, emitted: r.n, voided: r.voided || 0, events: r.events || 0, resolved: r.resolved || 0, resolvedEvents: r.resolved_events || 0,
        eventsProfitable: (evWins[s.id] || [0, 0])[1], wins: r.wins || 0, pnl: +(r.pnl || 0).toFixed(2), cost: +(r.cost || 0).toFixed(2),
        returnPerDollar: r.cost ? +((r.pnl || 0) / r.cost).toFixed(4) : null, since: r.since || null, last: r.last || null } };
    });
  }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname, t = nowS();
    try {
      if (p === '/api/status') {
        const [k, pm] = await Promise.all([this.kfeed().status().catch(e => ({ error: String(e) })), this.pfeed().status().catch(e => ({ error: String(e) }))]);
        const counts = this.sql.exec(`SELECT count(*) AS n, sum(status = 'open') AS open FROM emissions`).toArray()[0];
        return json({ build: this.env.BUILD || null, buildN: +this.env.BUILD_N || null, core: { ...this.st, emissions: counts, liveOpps: this.live.size }, kalshi: k, pmus: pm, limits: this.limits() });
      }
      if (p === '/api/opps') {
        const stats = Object.fromEntries(this.signalStats().map(s => [s.id, s.forward]));
        // voided emissions (not executable on fresh books, or failed the rules check) are not live opportunities
        const list = [...this.live.entries()].map(([dkey, o]) => {
          const row = this.sql.exec('SELECT id, first_ts, seen, status FROM emissions WHERE dkey = ?', dkey).toArray()[0];
          return { ...o, id: row?.id, firstTs: row?.first_ts, seen: row?.seen, status: row?.status, record: stats[o.sig] };
        }).filter(o => o.status !== 'void').sort((a, b) => (b.perContract ?? -1) - (a.perContract ?? -1));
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
        const { id, mode, max_contracts, max_days } = await req.json();
        const s = this.sql.exec('SELECT * FROM strategies WHERE id = ?', id).toArray()[0];
        if (!s) return json({ error: 'unknown strategy' }, 404);
        if (mode && !['off', 'paper'].includes(mode)) return json({ error: 'live mode requires a trading key and explicit approval; not available in this build' }, 400);
        const n = max_contracts != null ? Math.max(1, Math.min(1000, Math.floor(+max_contracts))) : s.max_contracts;
        const md = max_days != null && isFinite(+max_days) ? Math.max(0.01, Math.min(3650, +max_days)) : s.max_days;
        this.sql.exec('UPDATE strategies SET mode = ?, max_contracts = ?, max_days = ? WHERE id = ?', mode || s.mode, n, md, id);
        this.audit('strategy', `${id}: mode ${s.mode} -> ${mode || s.mode}, max contracts ${s.max_contracts} -> ${n}, max days ${s.max_days} -> ${md}`);
        return json({ ok: true });
      }
      if (p === '/api/admin/tick' && req.method === 'POST') { await this.tick(); return json({ ok: true, st: this.st }); }
      return json({ error: 'not found' }, 404);
    } catch (e) { this.err('fetch ' + p, e); return json({ error: e instanceof Error ? e.message : 'internal error' }, 500); }
  }
}
