// Core Durable Object: finds mispriced NFL markets during games.
// One alarm loop. Off-hours it wakes every few minutes to keep the schedule and pregame prices; during games it ticks
// every 12 s: ESPN box score + Kalshi's live feed -> model -> Kalshi asks -> flags -> push alerts -> ledger.
import { DurableObject } from 'cloudflare:workers';
import { Kalshi } from './venues/kalshi.js';
import { cfg as espnCfg, scoreboard, summary, parseSummary, games as espnGames } from './venues/espn.js';
import { Model } from './nfl/model.js';
import { Priors, nameKey, sameName } from './nfl/priors.js';
import { KINDS, PROPS, isGameKind, parseMarket, quote, label } from './nfl/markets.js';
import { buildState, kickoffRow } from './nfl/state.js';
import { blendYes, sides, segment, honest, wantsAlert, RULE } from './nfl/chance.js';
import { CARD, price, pick, pays, stat, buyable, alertNote } from './nfl/cards.js';
import { agree, situationLine, whyLine, trialNote } from './nfl/words.js';
import { sequences, describe } from './nfl/goalline.js';
import { ExpectedPass, passHeavy, lowLine } from './nfl/tilt.js';
import { testAlerts } from './tests-once.js';
import { kalshiBook } from './lib/books.js';
import { generateVapid, sendPush, validSub } from './push.js';
import { json, nowS, sleep } from './lib/util.js';
import { blobTable, saveBlob, loadBlob } from './lib/blob.js';
import { archiveOld } from './archive.js';

export const TICK_MS = 12_000;
const WINDOW_MS = 240_000, PRE_S = 3 * 3600, SITE = 'https://game-pal.reloru.workers.dev';
const CODES = new Set('ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAC KC LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WAS'.split(' '));
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  // every flag, exactly as shown when it fired; only the settlement, follow-up price and final (the number he finished on) columns are written later
  `CREATE TABLE IF NOT EXISTS flags (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, game TEXT NOT NULL, ticker TEXT NOT NULL, side TEXT NOT NULL,
     kind TEXT NOT NULL, label TEXT NOT NULL, player TEXT, line REAL, cur REAL, ask REAL NOT NULL, size REAL, chance REAL NOT NULL, blend REAL NOT NULL, model REAL NOT NULL,
     state TEXT NOT NULL, ver TEXT NOT NULL, alert_ts INTEGER, alert_ask REAL, alert_chance REAL, ask60 REAL, result TEXT, hit INTEGER, settled_ts INTEGER, UNIQUE (ticker, side))`,
  `CREATE INDEX IF NOT EXISTS flags_open ON flags(hit) WHERE hit IS NULL`,
  // every priced market once per checkpoint (end of Q1, halftime, end of Q3): the model's overall calibration, flags or not
  `CREATE TABLE IF NOT EXISTS checks (ticker TEXT NOT NULL, cp TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, chance REAL NOT NULL, model REAL NOT NULL, mid REAL NOT NULL, y INTEGER, PRIMARY KEY (ticker, cp)) WITHOUT ROWID`,
  // goal-line sequences, reported as plays without any odds; upd = the quarterback ran in the following one too
  `CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, game TEXT NOT NULL, team TEXT NOT NULL, ord INTEGER NOT NULL, title TEXT NOT NULL, plays TEXT NOT NULL, line TEXT NOT NULL, upd INTEGER NOT NULL, sent INTEGER NOT NULL, UNIQUE (game, team, ord))`,
  // trial: 1st-quarter pass-heavy starts. lines = every passing-yards line on offer then, scored at settlement
  `CREATE TABLE IF NOT EXISTS trials (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, game TEXT NOT NULL, team TEXT NOT NULL, player TEXT NOT NULL, passes INTEGER NOT NULL, plays INTEGER NOT NULL, expected REAL NOT NULL, yards REAL NOT NULL,
     ticker TEXT, line REAL, ask REAL, lines TEXT NOT NULL, state TEXT NOT NULL, sent INTEGER NOT NULL, hit INTEGER, settled_ts INTEGER, UNIQUE (game, team))`,
  `CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, sub TEXT NOT NULL, ts INTEGER NOT NULL, ok_ts INTEGER, fails INTEGER NOT NULL DEFAULT 0)`,
];

export class Core extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.tickMs = +env.TICK_MS || TICK_MS; this.holdS = +env.HOLD_S || RULE.holdS;   // shortened only by tests/replay
    if (env.ESPN_BASE) espnCfg.base = env.ESPN_BASE; this.sql = ctx.storage.sql; this.k = new Kalshi(env, { rate: 14, burst: 30 });
    for (const s of SCHEMA) this.sql.exec(s); blobTable(this.sql); this.sql.exec('DROP TABLE IF EXISTS notes');      // the first goal-line table; it never held a row
    this.st = { boot: Date.now(), tickAt: 0, tickMs: 0, ticks: 0, scheduleAt: 0, settleAt: 0, errors: [] };
    this.games = {}; this.view = {}; this.cand = new Map(); this.model = null; this.priors = null; this.savedAt = 0; this.running = null; this.fee = {}; this.feeAt = 0; this.quoting = null;
    for (const [tb, col] of [['trials', 'chance'], ['trials', 'final'], ['flags', 'final']]) if (!this.sql.exec('SELECT 1 FROM pragma_table_info(?) WHERE name = ?', tb, col).toArray().length) this.sql.exec(`ALTER TABLE ${tb} ADD COLUMN ${col} REAL`);
    ctx.blockConcurrencyWhile(async () => {
      try { const b = await loadBlob(this.sql, 'games'); if (b) { this.games = b.v.games; this.view = b.v.view || {}; this.cand = new Map(b.v.cand || []); Object.assign(this.st, b.v.st, { boot: this.st.boot, errors: [] }); } } catch (e) { this.err('restore', e); }
    });
  }
  err(where, e) { this.st.errors.unshift({ at: new Date().toISOString(), where, msg: String(e?.message || e).slice(0, 300) }); this.st.errors.length = Math.min(this.st.errors.length, 25); console.error(where, e); }
  getMeta(k, d = null) { const r = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]; return r ? JSON.parse(r.v) : d; }
  setMeta(k, v) { this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v)); }
  async save() { this.savedAt = Date.now(); const { boot, errors, ...st } = this.st; await saveBlob(this.sql, 'games', { games: this.games, view: this.view, cand: [...this.cand], st }); }

  // Cron calls this every minute; it only makes sure the alarm loop is armed.
  async kick() { if (!this.running && !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 500); return true; }
  async alarm() {
    let next = 60_000; this.running = Date.now();
    try { next = await this.run(); } catch (e) { this.err('run', e); } finally { this.running = null; }
    await this.ctx.storage.setAlarm(Date.now() + next);
  }
  playing() { return Object.values(this.games).filter(g => g.phase === 'in'); }
  async run() {
    await this.housekeeping();
    const end = Date.now() + WINDOW_MS;
    while (this.playing().length && Date.now() < end) {
      const s = Date.now(); try { await this.tick(); } catch (e) { this.err('tick', e); }
      await this.settle(false); await sleep(Math.max(500, this.tickMs - (Date.now() - s)));
    }
    if (this.playing().length) return 200;
    const t = nowS(), soon = Object.values(this.games).some(g => g.phase === 'pre' && g.start - t < 600);
    const owed = Object.values(this.games).some(g => g.phase === 'post' && t - (g.endedAt || 0) < 7200) && this.sql.exec('SELECT 1 FROM flags WHERE hit IS NULL OR (final IS NULL AND player IS NOT NULL AND ts > ?1) UNION SELECT 1 FROM trials WHERE settled_ts IS NULL OR (final IS NULL AND ts > ?1) LIMIT 1', t - 86400).toArray().length > 0;
    return soon ? 15_000 : owed ? this.holdS * 1000 : Object.values(this.games).some(g => g.phase === 'pre' && g.start - t < PRE_S) ? 60_000 : 300_000;
  }
  async load() {
    const get = async p => { const r = await this.env.ASSETS.fetch(new URL(p, SITE)); if (!r.ok) throw new Error(`${p}: ${r.status}`); return r.json(); };
    if (!this.model) this.model = new Model(await get('/model/nfl_v1.json'));
    if (!this.xp) this.xp = new ExpectedPass(await get('/model/xp_v1.json'));
    if (!this.priors || nowS() - this.priorsAt > 6 * 3600) {
      let j = null; try { const o = await this.env.LAKE.get('nfl/priors.json'); if (o) j = await o.json(); if (j && !j.habit) j = null; } catch (e) { this.err('priors', e); }
      this.priors = new Priors(j || await get('/model/priors.json')); this.priorsAt = nowS();
    }
    this.st.model = this.model.version; this.st.priors = this.priors.built;
  }

  async housekeeping() {
    const t = nowS(), near = Object.values(this.games).some(g => g.phase !== 'post' && g.start - t < PRE_S);
    try { await this.load(); } catch (e) { this.err('load', e); }
    if (t - this.feeAt > 3600) { this.feeAt = t; try { await this.fees(); } catch (e) { this.err('fees', e); } }
    const due = Object.values(this.games).some(g => g.phase === 'pre' && g.start <= t && t - g.start < 4 * 3600);
    if (t - this.st.scheduleAt > (due ? 20 : near ? 120 : 1800)) { try { await this.schedule(); this.st.scheduleAt = t; } catch (e) { this.err('schedule', e); } }
    for (const g of Object.values(this.games)) if (g.phase === 'pre' && g.start - t < PRE_S && t - (g.pre?.at || 0) > (g.start - t < 1200 ? 120 : 600)) { try { await this.pregame(g); } catch (e) { this.err(`pregame ${g.key}`, e); } }
    await this.settle(true); await this.finals();
    try { await testAlerts(this); } catch (e) { this.err('test-alerts', e); }
    if (!near) { try { await archiveOld(this.sql, this.env.LAKE, m => this.setMeta('archive', m), this.getMeta('archive')); } catch (e) { this.err('archive', e); } }
    await this.save();
  }

  // Kalshi's NFL games (milestones), matched to ESPN's by teams. ESPN is asked one day at a time (it rejects ranges), and
  // only for days with a game that has no ESPN id yet or is about to start.
  async schedule() {
    const t = nowS(), d = await this.k.get('/milestones', { category: 'Sports', type: 'football_game', limit: 200, minimum_start_date: new Date((t - 9 * 3600) * 1000).toISOString().slice(0, 19) + 'Z' });
    for (const m of d.milestones || []) {
      const ev = [...(m.primary_event_tickers || []), ...(m.related_event_tickers || [])].find(e => e.startsWith('KXNFLGAME-')); if (!ev) continue;
      const key = ev.split('-')[1], pair = splitTeams(key), start = Math.floor(Date.parse(m.start_date) / 1000); if (!pair || start - t > 8 * 86400) continue;
      const g = this.games[key] ||= { key, ...pair, phase: 'pre', trk: {}, anchors: {}, mk: [], mkAt: 0, cps: {} }; Object.assign(g, { mid: m.id, title: m.title, start });
    }
    const ask = Object.values(this.games).filter(g => g.phase !== 'post' && (!g.espn || (g.phase === 'pre' && g.start - t < 900)));
    for (const day of new Set(ask.map(g => espnDay(g.key)))) {
      let es; try { es = espnGames(await scoreboard(day)); } catch (e) { this.err(`espn ${day}`, e); continue; }
      for (const g of ask) {
        const e = espnDay(g.key) === day && es.find(x => x.home === g.home && x.away === g.away); if (!e) continue; g.espn = e.id;
        if (e.state === 'in' && g.phase === 'pre') g.phase = 'in'; else if (e.state === 'post') this.finish(g);
      }
    }
    for (const [k, g] of Object.entries(this.games)) if (t - g.start > 30 * 3600) { delete this.games[k]; delete this.view[k]; }
  }
  finish(g) { g.phase = 'post'; g.endedAt = nowS(); g.mk = []; g.trk = {}; g.up = {}; }
  // Kalshi's fee multiplier for each prop series: 1 for all of them in 2026, but other sports have been cut to 0.5
  async fees() { await Promise.all(Object.keys(PROPS).map(async s => { const x = (await this.k.get(`/series/${s}`)).series?.fee_multiplier; if (x >= 0) this.fee[s] = x; })); }
  mult(ticker) { return this.fee[ticker.split('-')[0]] ?? 1; }

  async markets(g) {
    const raw = (await Promise.all(Object.keys(KINDS).map(s => this.k.get('/markets', { event_ticker: `${s}-${g.key}`, limit: 1000 }).catch(e => { this.err(`markets ${s}-${g.key}`, e); return {}; })))).flatMap(d => d.markets || []);
    g.mk = raw.map(m => { const p = parseMarket(m, g); if (p) p.u = m.custom_strike?.football_player || null; return p; }).filter(Boolean); g.mkAt = nowS(); return raw;
  }
  // Pregame ladder and betting line, refreshed until kickoff: the model's starting point for every player
  async pregame(g) {
    const raw = await this.markets(g), mids = {}; for (const m of raw) { const q = quote(m); if (q.yb > 0 && q.ya > 0 && q.ya < 1 && q.ya - q.yb <= 0.12) mids[m.ticker] = +((q.ya + q.yb) / 2).toFixed(4); }
    let line = {}; if (g.espn) { const s = parseSummary(await summary(g.espn)); line = { spread: s.spread, ou: s.ou }; if (s.state === 'in') g.phase = 'in'; }
    if (Object.keys(mids).length || !g.pre) g.pre = { at: nowS(), mids, spread: line.spread ?? g.pre?.spread ?? 0, ou: line.ou ?? g.pre?.ou ?? 45 };
  }
  anchors(g) {
    if (!this.model || !this.priors) return; const pre = g.pre || { spread: 0, ou: 45, mids: {} }, by = new Map();
    for (const m of g.mk) { const mid = pre.mids[m.t]; if (mid == null || isGameKind(m.kind)) continue; const k = `${m.pk}~${m.kind}`; if (!by.has(k)) by.set(k, []); by.get(k).push({ line: m.line, mid }); }
    for (const [k, ladder] of by) { const [pk, kind] = k.split('~'); g.anchors[k] = this.model.anchor(kind, kickoffRow(pk, g, pre, this.priors), ladder); }
    g.anchored = true;
  }

  async tick() {
    const s = Date.now(), t = nowS(), live = this.playing(); await this.load();
    let feeds = {}; try { const d = await this.k.get(`/live_data/batch?include_player_stats=true&${live.map(g => 'milestone_ids=' + g.mid).join('&')}`); for (const x of d.live_datas || []) feeds[x.milestone_id] = x.details; } catch (e) { this.err('kalshi-live', e); }
    const res = await Promise.all(live.map(async g => { try { return await this.game(g, feeds[g.mid], t); } catch (e) { this.err(`game ${g.key}`, e); g.espnFails = (g.espnFails || 0) + 1; return null; } }));
    const fresh = res.flatMap(r => r || []);
    if (fresh.length) await this.fire(fresh, t);
    await this.feedWatch(live, t); this.follow(t);
    this.st.tickAt = t; this.st.tickMs = Date.now() - s; this.st.ticks++;
    if (Date.now() - this.savedAt > 45_000 || fresh.length) await this.save();
    if (t - (this.st.archiveAt || 0) >= 60) { this.st.archiveAt = t; await this.archive(t); }
  }

  // One game, one tick. Returns candidates whose gap has held for a minute.
  async game(g, feed, t) {
    const b = parseSummary(await summary(g.espn)); g.espnFails = 0; g.okAt = t;
    if (b.state === 'post') { this.finish(g); this.view[g.key] = { ...this.view[g.key], at: t, state: b.state, hs: b.hs, as: b.as, rows: [], line: 'Final' }; return []; }
    if (t - g.mkAt > 600) await this.markets(g);
    if (!g.anchored) this.anchors(g);
    const pre = g.pre || { spread: b.spread || 0, ou: b.ou || 45, mids: {} }, S = buildState(b, pre, this.priors, g.trk), ok = agree(b, feed), stats = feed?.player_stats || {};
    if (ok.ok) { await this.goalLine(g, b, t); await this.passHeavy(g, b, S, pre, t); }
    const want = g.mk.filter(m => S.t > 0 && (isGameKind(m.kind) || (S.rows.has(m.pk) && this.model.current(m.kind, S.rows.get(m.pk)) < m.line)));
    const qs = await this.quotes(want.map(m => m.t)), up = g.up ||= {}, rows = [], out = [], hurtNames = Object.keys(b.hurt).map(k => k.split('|'));
    for (const m of want) {
      const q = qs[m.t], shown = ['yes', 'no'].map(s => up[`${m.t}|${s}`]).filter(Boolean); if (q) for (const u of shown) Object.assign(u, { q, qAt: Date.now() }); if (!buyable(q)) continue;
      const mid = (q.ya + q.yb) / 2, row = isGameKind(m.kind) ? S.side(m.team || b.home) : S.rows.get(m.pk);
      const hurt = !isGameKind(m.kind) && hurtNames.some(([tm, w]) => tm === row.team && sameName(w, row.name)); if (!isGameKind(m.kind)) row.hurt = hurt ? 1 : 0;
      const E = this.estimate(g, m, row, mid); if (!E) continue; const { cur, need, p, pRaw, coef, yes } = E, B = this.model.blend;
      const best = sides(yes, q, B.keep).sort((x, y) => y.gap - x.gap)[0]; if (!best) continue;
      rows.push({ t: m.t, l: label(m), k: m.kind, pk: m.pk || null, cur, line: m.line, yb: q.yb, ya: q.ya, p: +pRaw.toFixed(4), yes: +yes.toFixed(4), side: best.side, ask: best.ask, ch: +best.chance.toFixed(4), gap: +(best.chance - best.ask).toFixed(4), hurt });
      const sure = ok.ok && !hurt && (isGameKind(m.kind) || !m.u || !stats[m.u] || sameStat(m.kind, stats[m.u], cur));      // both feeds tell the same story
      for (const u of shown) { Object.assign(u, { cur, p, pRaw }); if (hurt || !price(u, q, t, B.keep, this.holdS)) { delete up[`${u.t}|${u.side}`]; continue; } if (sure) u.okAt = t; u.h = [...u.h.filter(x => t - x[0] <= this.holdS), [t, mid]]; }
      const key = `${m.t}|${best.side}`, pass = sure && coef && best.gap >= B.listGap && best.ask >= RULE.minAsk && best.ask <= RULE.maxAsk;
      if (!pass) { this.cand.delete(key); continue; }
      const h = this.cand.get(key) || []; h.push([t, +best.gap.toFixed(4), +mid.toFixed(4)]); this.cand.set(key, h);
      const heldGap = held(h, t, this.holdS); if (heldGap != null) out.push({ g, b, m, row, cur, need, S, side: best.side, blend: best.blend, p: best.side === 'yes' ? pRaw : 1 - pRaw, key, heldGap, card: { t: m.t, side: best.side, name: m.name, stat: stat(m), pk: m.pk, kind: m.kind, line: m.line, cur, p, pRaw, coef, url: kalshiUrl(m, best.side), q, qAt: Date.now(), okAt: t, h: h.map(x => [x[0], x[2]]) } });
    }
    const on = new Set(want.map(m => m.t)); for (const [k, u] of Object.entries(up)) if (!on.has(u.t) || t - u.okAt > this.holdS) delete up[k];      // line cleared, or the feeds haven't agreed for a minute
    this.view[g.key] = { at: t, state: b.state, home: g.home, away: g.away, hs: b.hs, as: b.as, line: situationLine(b), paused: ok.ok ? null : ok.why, rows: rows.sort((x, y) => y.gap - x.gap).slice(0, 400) };
    this.checkpoint(g, b, rows, t); return out;
  }
  // One market's numbers: history (p anchored to the pregame prices, pRaw plain) and its blend with the price. null: line already cleared
  estimate(g, m, row, mid) {
    const cur = isGameKind(m.kind) ? (m.kind === 'MARGIN' ? row.margin : m.kind === 'TOTAL' ? row.tot : row.pts) : this.model.current(m.kind, row), need = m.line - cur; if (m.kind !== 'MARGIN' && need <= 0) return null;
    const pRaw = this.model.predict(m.kind, row, need), r = g.anchors[`${m.pk}~${m.kind}`], p = r ? this.model.predict(m.kind, row, need, r) : pRaw, coef = this.model.blend.coef[segment(m.kind, row.pos)];
    return { cur, need, p, pRaw, coef, yes: blendYes(coef, p, pRaw, mid) ?? mid };
  }
  // Goal-line sequences (src/nfl/goalline.js): one notice each, and one update if he runs in the next one too
  async goalLine(g, b, t) {
    for (const tm of [g.home, g.away]) {
      const plays = b.goal.filter(p => p.team === tm); if (plays.length < 2) continue;
      const box = Object.values(b.players).filter(p => p.team === tm), find = w => box.find(p => sameName(w, p.name)), isQB = w => { const p = find(w); return !!p && (this.priors.get(`${tm}|${nameKey(p.name)}`).pos === 0 || p.patt >= 5); };
      for (const [ord, hit] of sequences(plays, isQB, w => find(w)?.name || w).entries()) {
        const old = this.sql.exec('SELECT id, upd FROM notices WHERE game = ? AND team = ? AND ord = ?', g.key, tm, ord).toArray()[0]; if (old && (old.upd || !hit.next)) continue;
        const n = describe(hit, plays, w => find(w)?.name || w), line = situationLine(b), P = JSON.stringify(n.plays);
        const id = old ? old.id : this.sql.exec('INSERT INTO notices (ts, game, team, ord, title, plays, line, upd, sent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING id', t, g.key, tm, ord, n.title, P, line, hit.next ? 1 : 0).toArray()[0].id;
        if (old) this.sql.exec('UPDATE notices SET ts = ?, title = ?, plays = ?, line = ?, upd = 1 WHERE id = ?', t, n.title, P, line, id);
        const sent = await this.push({ title: n.title, body: `${n.plays.join('\n')}\n${line}`, url: SITE, tag: `gl|${g.key}|${tm}|${ord}|${hit.next ? 1 : 0}` }); this.sql.exec('UPDATE notices SET sent = sent + ? WHERE id = ?', sent, id);
      }
    }
  }
  // Trial (src/nfl/tilt.js): a team comes out pass-heavy in the 1st quarter. Names one low passing-yards line for its quarterback.
  async passHeavy(g, b, S, pre, t) {
    if (!(S.t > 2580)) return;      // the 1st quarter and two minutes more, in case the last play decided it
    for (const tm of [g.home, g.away]) {
      const plays = b.q1.filter(p => p.team === tm); if (plays.length < 12 || this.sql.exec('SELECT 1 FROM trials WHERE game = ? AND team = ?', g.key, tm).toArray().length) continue;
      const hit = passHeavy(plays, { spread: tm === g.home ? pre.spread : -pre.spread, ou: pre.ou }, this.priors.habit[tm] || 0, this.xp); if (!hit) continue;
      const throwers = Object.values(b.players).filter(p => p.team === tm && p.patt > 0).sort((x, y) => y.patt - x.patt), qb = throwers.find(p => hit.qb && sameName(hit.qb, p.name)) || throwers[0]; if (!qb || Object.keys(b.hurt).some(k => k.startsWith(tm + '|') && sameName(k.split('|')[1], qb.name))) continue;
      const ms = g.mk.filter(m => m.kind === 'PAYD' && m.pk === `${tm}|${nameKey(qb.name)}` && m.line > qb.payd), q = await this.quotes(ms.map(m => m.t));
      const lines = ms.map(m => ({ t: m.t, line: m.line, ask: q[m.t]?.ya, spread: q[m.t] ? q[m.t].ya - q[m.t].yb : 1, m })).filter(l => l.ask > 0.05 && l.ask <= 0.97 && l.spread <= RULE.maxSpread).sort((x, y) => x.line - y.line), low = lowLine(lines);
      if (low) { const x = q[low.t], E = this.estimate(g, low.m, S.rows.get(low.m.pk), (x.ya + x.yb) / 2); low.chance = honest(E.yes, low.ask, this.model.blend.keep); low.mult = this.mult(low.t); }
      const id = this.sql.exec('INSERT INTO trials (ts, game, team, player, passes, plays, expected, yards, ticker, line, ask, chance, lines, state, sent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING id', t, g.key, tm, qb.name, hit.passes, hit.n, hit.expected, qb.payd, low?.t || null, low?.line || null, low?.ask || null, low?.chance ?? null, JSON.stringify(lines.map(l => ({ t: l.t, line: l.line, ask: l.ask }))), situationLine(b)).toArray()[0].id;
      const note = trialNote({ team: tm, low }); if (lines.length) this.sql.exec('UPDATE trials SET sent = ? WHERE id = ?', await this.push({ ...note, url: low ? kalshiUrl(low.m, 'yes') : SITE, tag: `tr|${g.key}|${tm}` }), id);
    }
  }
  async quotes(tickers) {
    const out = {}, jobs = []; for (let i = 0; i < tickers.length; i += 100) jobs.push(this.k.get('/markets', { tickers: tickers.slice(i, i + 100).join(','), limit: 1000 }).then(d => { for (const m of d.markets || []) out[m.ticker] = quote(m); }).catch(e => this.err('quotes', e)));
    await Promise.all(jobs); return out;
  }

  // Check each candidate on a fresh order book, put its card up, log it if it's a new flag, and alert on the ones big enough:
  // one per player and stat, naming the line most likely to hit.
  async fire(c, t) {
    const B = this.model.blend, rowOf = x => this.sql.exec('SELECT id, alert_ts FROM flags WHERE ticker = ? AND side = ?', x.m.t, x.side).toArray()[0];
    c = c.map(x => ({ ...x, old: rowOf(x) })).filter(x => !x.old || !x.g.up[x.key] || (!x.old.alert_ts && wantsAlert(x.heldGap, x.b.half, B))); if (!c.length) return;
    const books = {}; for (let i = 0; i < c.length; i += 100) { const d = await this.k.get(`/markets/orderbooks?${c.slice(i, i + 100).map(x => 'tickers=' + x.m.t).join('&')}`); for (const o of d.orderbooks || []) books[o.ticker] = kalshiBook(o); }
    const groups = new Map();
    for (const x of c) {
      const bk = books[x.m.t], top = bk && (x.side === 'yes' ? bk.yesAsks : bk.noAsks)[0], ask = top?.[0], gap = ask ? x.blend - ask : -1;
      if (gap < B.listGap) { this.cand.delete(x.key); continue; }
      x.g.up[x.key] ||= x.card;
      const chance = honest(x.blend, ask, B.keep), state = { t: x.S.t, line: situationLine(x.b), why: whyLine(x), need: x.need, size: Math.floor(top[1]) };
      const id = x.old?.id ?? this.sql.exec(`INSERT INTO flags (ts, game, ticker, side, kind, label, player, line, cur, ask, size, chance, blend, model, state, ver) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        t, x.g.key, x.m.t, x.side, x.m.kind, label(x.m), x.m.pk || null, x.m.line, x.cur, ask, top[1], chance, x.blend, x.p, JSON.stringify(state), this.model.version).toArray()[0].id;
      if (x.old?.alert_ts || !wantsAlert(Math.min(gap, x.heldGap), x.b.half, B)) continue;
      const k = `${x.g.key}|${x.m.pk || ''}|${x.m.kind}|${x.side}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push({ id, ask, chance, x });
    }
    for (const [k, list] of groups) {
      if (t - this.getMeta(`al|${k}`, 0) < 1200) continue;    // same player and stat: at most one alert per 20 minutes
      list.sort((a, b) => b.chance - a.chance); const f = list[0], note = { ...alertNote({ m: f.x.m, side: f.x.side, chance: f.chance, ask: f.ask, mult: this.mult(f.x.m.t) }), url: kalshiUrl(f.x.m, f.x.side), tag: k };
      const sent = await this.push(note); this.st.lastAlert = { ts: t, sent, ...note };
      this.setMeta(`al|${k}`, t); this.st.alerts = (this.st.alerts || 0) + 1; this.st.delivered = (this.st.delivered || 0) + sent;
      for (const y of list) this.sql.exec('UPDATE flags SET alert_ts = ?, alert_ask = ?, alert_chance = ? WHERE id = ?', t, y.ask, y.chance, y.id);
    }
  }
  // The cards on the Live page. Prices are re-read when they are more than 3 seconds old, so a card follows the price between ticks.
  async cards() {
    const t = nowS(), up = this.playing().flatMap(g => Object.values(g.up || {})).filter(u => t - u.okAt <= CARD.grace); if (!up.length || !this.model) return [];
    if (up.some(u => Date.now() - u.qAt > CARD.quoteMs)) {
      this.quoting ||= this.quotes([...new Set(up.map(u => u.t))]).then(q => { for (const u of up) if (q[u.t]) Object.assign(u, { q: q[u.t], qAt: Date.now() }); }).finally(() => { this.quoting = null; });
      await Promise.race([this.quoting, sleep(2000)]);
    }
    return pick(up.filter(u => Date.now() - u.qAt < CARD.grace * 1000).flatMap(u => { const c = price(u, u.q, t, this.model.blend.keep, this.holdS); return c ? [{ id: `${u.t}|${u.side}`, name: u.name, stat: u.stat, pk: u.pk, kind: u.kind, side: u.side, cur: u.cur, line: u.line, chance: c.chance, pays: pays(c.ask, this.mult(u.t)), url: u.url }] : []; }));
  }
  async vapid() { let v = this.getMeta('vapid'); if (!v) { v = await generateVapid(); this.setMeta('vapid', v); } return v; }
  async push(payload, only) {
    const v = await this.vapid(), subs = this.sql.exec('SELECT endpoint, sub FROM subs').toArray().filter(s => !only || s.endpoint === only); let sent = 0;
    await Promise.all(subs.map(async s => {
      try {
        const r = await sendPush(JSON.parse(s.sub), payload, v, SITE);
        if (r.status === 404 || r.status === 410) this.sql.exec('DELETE FROM subs WHERE endpoint = ?', s.endpoint);
        else if (r.status < 300) { sent++; this.sql.exec('UPDATE subs SET ok_ts = ?, fails = 0 WHERE endpoint = ?', nowS(), s.endpoint); }
        else { this.err('push', `HTTP ${r.status} ${r.text}`); this.sql.exec('UPDATE subs SET fails = fails + 1 WHERE endpoint = ?', s.endpoint); }
      } catch (e) { this.err('push', e); }
    }));
    return sent;
  }
  // The price a minute after the alert: whether a person could still have bought it
  follow(t) {
    for (const f of this.sql.exec('SELECT id, game, ticker, side FROM flags WHERE ask60 IS NULL AND hit IS NULL AND ts <= ? AND ts > ?', t - this.holdS, t - 3 * this.holdS).toArray()) {
      const r = this.view[f.game]?.rows.find(x => x.t === f.ticker); if (r) this.sql.exec('UPDATE flags SET ask60 = ? WHERE id = ?', f.side === 'yes' ? r.ya : +(1 - r.yb).toFixed(4), f.id);
    }
  }
  // Tell the user once when alerts cannot work during a game, and once when they work again.
  async feedWatch(live, t) {
    const bad = live.filter(g => t - (g.okAt || t) > 180).map(g => `${g.away}–${g.home}`), was = this.st.feed || null; live.forEach(g => { g.okAt ??= t; });
    if (bad.length && !was) { this.st.feed = bad.join(', '); await this.push({ title: 'Alerts paused', body: `Live stats have stopped for ${this.st.feed}. Alerts resume when they return.`, url: SITE, tag: 'feed' }); }
    else if (!bad.length && was) { this.st.feed = null; await this.push({ title: 'Alerts running again', body: `Live stats are back for ${was}.`, url: SITE, tag: 'feed' }); }
  }
  checkpoint(g, b, rows, t) {
    const cp = b.half ? 'HALF' : b.period === 2 ? 'Q1' : b.period === 4 ? 'Q3' : null; if (!cp || g.cps[cp]) return; g.cps[cp] = t;
    for (const r of rows) if (r.yb > 0) this.sql.exec('INSERT OR IGNORE INTO checks (ticker, cp, ts, kind, chance, model, mid) VALUES (?, ?, ?, ?, ?, ?, ?)', r.t, cp, t, r.k, r.yes, r.p, +((r.ya + r.yb) / 2).toFixed(4));
  }
  async archive(t) {
    const live = Object.entries(this.view).filter(([, v]) => v.at >= t - 60 && v.rows?.length); if (!live.length || !this.env.LAKE) return;
    const d = new Date(t * 1000).toISOString(), gz = await new Response(new Blob([JSON.stringify(Object.fromEntries(live))]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    try { await this.env.LAKE.put(`nfl/eval/${d.slice(0, 10)}/${d.slice(11, 19).replace(/:/g, '')}.json.gz`, gz); } catch (e) { this.err('eval-archive', e); }
  }
  // Results for flags and checkpoint rows, from Kalshi's settlement
  async settle(full) {
    const t = nowS(); if (t - this.st.settleAt < this.holdS * (full ? 2 : 10)) return; this.st.settleAt = t;
    try {
      const open = new Set(this.sql.exec('SELECT ticker FROM flags WHERE hit IS NULL').toArray().map(r => r.ticker));
      if (full) for (const r of this.sql.exec('SELECT DISTINCT ticker FROM checks WHERE y IS NULL AND ts < ? LIMIT 1500', t - 3600).toArray()) open.add(r.ticker);
      const tr = this.sql.exec('SELECT id, ticker, lines FROM trials WHERE settled_ts IS NULL').toArray().map(r => ({ ...r, lines: JSON.parse(r.lines) })); for (const r of tr) for (const l of r.lines) open.add(l.t);
      if (!open.size) return; const qs = await this.quotes([...open]);
      for (const [k, q] of Object.entries(qs)) if (q.result === 'yes' || q.result === 'no') {
        this.sql.exec('UPDATE flags SET result = ?, hit = CASE WHEN side = ? THEN 1 ELSE 0 END, settled_ts = ? WHERE ticker = ? AND hit IS NULL', q.result, q.result, t, k);
        this.sql.exec('UPDATE checks SET y = ? WHERE ticker = ? AND y IS NULL', q.result === 'yes' ? 1 : 0, k);
      }
      for (const r of tr) if (r.lines.every(l => ['yes', 'no'].includes(qs[l.t]?.result))) this.sql.exec('UPDATE trials SET lines = ?, hit = ?, settled_ts = ? WHERE id = ?', JSON.stringify(r.lines.map(l => ({ ...l, hit: qs[l.t].result === 'yes' ? 1 : 0 }))), r.ticker ? (qs[r.ticker].result === 'yes' ? 1 : 0) : null, t, r.id);
    } catch (e) { this.err('settle', e); }
  }

  // The number each player finished on, from ESPN's final box score, for every settled flag and trial of the past week.
  // One that contradicts Kalshi's result is read again every half hour for a day, in case the box score gets corrected.
  async finals() {
    const t = nowS(); if (!this.model || t - (this.st.finalsAt || 0) < this.holdS * 2) return; this.st.finalsAt = t;
    const again = t - (this.st.recheckAt || 0) >= 1800, week = t - 7 * 86400; if (again) this.st.recheckAt = t;
    const rows = [...this.sql.exec("SELECT id, ts, game, player AS pk, kind, line, result = 'yes' AS yes, final FROM flags WHERE hit IS NOT NULL AND player IS NOT NULL AND ts > ?", week).toArray().map(r => ({ ...r, tb: 'flags' })),
      ...this.sql.exec('SELECT id, ts, game, team, player, line, hit AS yes, final FROM trials WHERE settled_ts IS NOT NULL AND ts > ?', week).toArray().map(r => ({ ...r, tb: 'trials', kind: 'PAYD', pk: `${r.team}|${nameKey(r.player)}` }))]
      .filter(r => this.games[r.game]?.phase !== 'in' && (r.final == null || (again && r.line != null && t - r.ts < 86400 && (r.final >= r.line) !== !!r.yes)));
    for (const [key, list] of Map.groupBy(rows, r => r.game)) {
      try {
        const tm = splitTeams(key), id = this.games[key]?.espn || (tm && espnGames(await scoreboard(espnDay(key))).find(x => x.home === tm.home && x.away === tm.away)?.id); if (!id) continue;
        const b = parseSummary(await summary(id)); if (b.state !== 'post') continue;
        const box = new Map(Object.values(b.players).map(p => [`${p.team}|${nameKey(p.name)}`, p]));
        for (const r of list) if (box.has(r.pk)) this.sql.exec(`UPDATE ${r.tb} SET final = ? WHERE id = ?`, this.model.current(r.kind, box.get(r.pk)), r.id);
      } catch (e) { this.err(`finals ${key}`, e); }
    }
  }

  // ---------- API ----------
  record() {
    const flags = this.sql.exec('SELECT * FROM flags ORDER BY id DESC LIMIT 500').toArray().map(f => ({ ...f, state: JSON.parse(f.state), pays: pays(f.ask, this.mult(f.ticker)), pays60: f.ask60 ? pays(f.ask60, this.mult(f.ticker)) : null }));
    const alerts = this.sql.exec('SELECT count(*) AS n, sum(hit IS NOT NULL) AS done, sum(hit) AS hits, avg(CASE WHEN hit IS NOT NULL THEN alert_chance END) AS chance, avg(CASE WHEN hit IS NOT NULL THEN alert_ask END) AS ask FROM flags WHERE alert_ts IS NOT NULL').toArray()[0];
    const all = this.sql.exec('SELECT count(*) AS n, sum(hit IS NOT NULL) AS done, sum(hit) AS hits, avg(CASE WHEN hit IS NOT NULL THEN chance END) AS chance, avg(CASE WHEN hit IS NOT NULL THEN ask END) AS ask, avg(CASE WHEN hit IS NOT NULL THEN model END) AS model FROM flags').toArray()[0];
    const buckets = this.sql.exec('SELECT CAST(chance * 10 AS INTEGER) AS b, count(*) AS n, avg(chance) AS said, avg(ask) AS ask, avg(model) AS model, avg(hit) AS hit FROM flags WHERE hit IS NOT NULL GROUP BY b ORDER BY b').toArray();
    const checks = this.sql.exec('SELECT CAST(min(chance, 0.9999) * 10 AS INTEGER) AS b, count(*) AS n, avg(chance) AS said, avg(mid) AS price, avg(y) AS hit FROM checks WHERE y IS NOT NULL GROUP BY b ORDER BY b').toArray();
    const trials = this.sql.exec('SELECT * FROM trials ORDER BY id DESC').toArray().map(r => ({ ...r, lines: JSON.parse(r.lines), pays: r.ask ? pays(r.ask, this.mult(r.ticker)) : null }));
    const notices = this.sql.exec('SELECT ts, game, title, plays, line FROM notices ORDER BY id DESC LIMIT 50').toArray().map(n => ({ ...n, plays: JSON.parse(n.plays) }));
    return { flags, all, alerts, buckets, checks, trials, notices };
  }
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p === '/api/status') return json({ build: this.env.BUILD || null, buildN: +this.env.BUILD_N || null, now: nowS(), st: this.st, playing: this.playing().map(g => g.key), next: Object.values(this.games).filter(g => g.phase === 'pre').sort((a, b) => a.start - b.start).slice(0, 4).map(g => ({ key: g.key, title: g.title, start: g.start, espn: !!g.espn, pregameAt: g.pre?.at || null, markets: g.mk.length })), kalshi: this.k.stats, model: this.st.model || null, priorsBuilt: this.st.priors || null, subs: this.sql.exec('SELECT count(*) AS n FROM subs').toArray()[0].n, archive: this.getMeta('archive'), tests: this.getMeta('tests') });
      if (p === '/api/live') {
        const next = Object.values(this.games).filter(g => g.phase === 'pre').sort((a, b) => a.start - b.start).slice(0, 5).map(g => ({ key: g.key, home: g.home, away: g.away, start: g.start }));
        const live = this.playing().map(g => ({ away: g.away, home: g.home, ok: !this.view[g.key]?.paused }));
        return json({ build: this.env.BUILD || null, now: nowS(), tickAt: this.st.tickAt, live, feed: this.st.feed || null, cards: await this.cards(), next });
      }
      if (p === '/api/board') return json({ now: nowS(), games: this.view });      // every live comparison, for checking the model
      if (p === '/api/record') return json(this.record());
      if (p === '/api/push/key') return json({ key: (await this.vapid()).pub });
      if (p === '/api/push/subscribe' && req.method === 'POST') {
        const s = await req.json(); if (!validSub(s)) return json({ error: 'not a push subscription' }, 400);
        const n = this.sql.exec('SELECT count(*) AS n FROM subs WHERE endpoint != ?', s.endpoint).toArray()[0].n; if (n >= 10) return json({ error: 'too many devices' }, 429);
        this.sql.exec('INSERT INTO subs (endpoint, sub, ts) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET sub = excluded.sub, fails = 0', s.endpoint, JSON.stringify({ endpoint: s.endpoint, keys: s.keys }), nowS());
        const sent = await this.push({ title: 'Alerts are on', body: 'Game-Pal will notify you here when a live NFL price looks wrong.', url: SITE, tag: 'hello' }, s.endpoint); return json({ ok: sent === 1 }, sent === 1 ? 200 : 502);
      }
      if (p === '/api/push/unsubscribe' && req.method === 'POST') { const { endpoint } = await req.json(); return json({ removed: this.sql.exec('DELETE FROM subs WHERE endpoint = ? RETURNING 1', String(endpoint)).toArray().length }); }
      return json({ error: 'not found' }, 404);
    } catch (e) { this.err('fetch ' + p, e); return json({ error: 'internal error' }, 500); }
  }
}
export function splitTeams(key) { const s = key.replace(/^\d{2}[A-Z]{3}\d{2}/, ''); for (const i of [2, 3]) { const away = s.slice(0, i), home = s.slice(i); if (CODES.has(away) && CODES.has(home)) return { away, home }; } return null; }
// "26DEC24HOUPHI" -> "20261224"
export const espnDay = key => `20${key.slice(0, 2)}${String('JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC'.indexOf(key.slice(2, 5)) / 3 + 1).padStart(2, '0')}${key.slice(5, 7)}`;
const STAT = { TD: s => s.touchdowns, RUYD: s => s.rushing_yards, REYD: s => s.receiving_yards, REC: s => s.receptions, RRYD: s => (s.rushing_yards || 0) + (s.receiving_yards || 0), PAYD: s => s.passing_yards, PATD: s => s.passing_touchdowns, PATT: s => s.passing_attempts, PCMP: s => s.passing_completions, CAR: s => s.rushing_attempts };
export const sameStat = (kind, s, cur) => (STAT[kind](s) || 0) === cur;
// The gap a candidate kept for a full minute at a steady price, or null. h: [[ts, gap, mid], ...], oldest first.
export function held(h, t, hold = RULE.holdS) {
  while (h.length > 1 && t - h[1][0] >= hold) h.shift();
  if (t - h[0][0] < hold) return null;
  const now = h[h.length - 1]; if (Math.abs(now[2] - h[0][2]) > RULE.steady) return null;
  return Math.min(...h.map(x => x[1]));
}
// Opens the market in the Kalshi app or site with the side already chosen
export const kalshiUrl = (m, side) => `https://kalshi.com/markets/${m.series.toLowerCase()}/nfl/${m.event.toLowerCase()}?marketTicker=${m.t}&op_market_ticker=${m.t}&op_side=BUY&op_order_side=${side}&orderSide=${side}`;
