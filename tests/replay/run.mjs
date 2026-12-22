// End-to-end rehearsal: runs the real Worker locally against a mock Kalshi + ESPN that replays one game's kickoff prices
// and halftime with the actual quotes, player data as of that kickoff, and a clock ten times faster than live. Checks that
// an alert fires and settles, that Prescott 20+ rushing yards tops the board, that his 3+ touchdowns line is not
// flagged on odds, and that the goal-line sequence is reported with its three plays. About a minute.
// Usage: node tests/replay/run.mjs
import http from 'node:http'; import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'; import { spawn, execFileSync } from 'node:child_process'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
const D = JSON.parse(readFileSync(new URL('./data.json', import.meta.url))), T0 = Date.now() + 12_000, PRE = 20, END = 50, PORT = 8791, APP = 8792, sleep = ms => new Promise(r => setTimeout(r, ms));
const el = () => (Date.now() - T0) / 1000, phase = () => (el() < PRE ? 'pre' : el() < END ? 'in' : 'post'), hits = {};
const q = t => (phase() === 'pre' ? D.pre[t] : D.half[Math.min(D.half.length - 1, Math.max(0, Math.floor((el() - PRE) / 60)))][t]) || null;
const market = m => { const p = q(m.ticker), done = phase() === 'post'; return { ...m, status: done ? 'finalized' : 'active', result: done ? D.results[m.ticker] || '' : '', yes_bid_dollars: String(p?.[0] ?? 0), yes_ask_dollars: String(p?.[1] ?? 1), yes_bid_size_fp: '500.00', yes_ask_size_fp: '800.00', close_time: '2026-12-30T00:00:00Z' }; };
const st = () => ({ type: { state: phase(), name: { pre: 'STATUS_SCHEDULED', in: 'STATUS_HALFTIME', post: 'STATUS_FINAL' }[phase()] }, period: phase() === 'pre' ? 0 : 2, displayClock: '0:00' });
const comp = () => D.competitors.map(c => ({ ...c, score: phase() === 'pre' ? '0' : String(c.homeAway === 'home' ? D.hs : D.as) }));
const route = u => {
  const p = u.pathname, a = u.searchParams; hits[p] = (hits[p] || 0) + 1;
  if (p.endsWith('/milestones')) return { milestones: [{ id: 'm1', title: 'Replay', start_date: new Date(T0 + PRE * 1000).toISOString(), primary_event_tickers: ['KXNFLGAME-' + D.key], details: {} }] };
  if (p.endsWith('/live_data/batch')) return { live_datas: [{ milestone_id: 'm1', details: { home_points: D.hs, away_points: D.as, quarter: 2, clock: '00:00', player_stats: D.stats } }] };
  if (p.endsWith('/markets/orderbooks')) return { orderbooks: a.getAll('tickers').map(t => { const x = q(t) || [0, 1]; return { ticker: t, orderbook_fp: { yes_dollars: x[0] ? [[String(x[0]), '500.00']] : [], no_dollars: x[1] < 1 ? [[(1 - x[1]).toFixed(4), '800.00']] : [] } }; }) };
  if (p.endsWith('/markets')) { const tk = a.get('tickers')?.split(','), ev = a.get('event_ticker'); return { markets: D.markets.filter(m => (tk ? tk.includes(m.ticker) : m.event_ticker === ev)).map(market) }; }
  if (p.endsWith('/scoreboard')) return { events: [{ id: 'e1', date: new Date(T0 + PRE * 1000).toISOString(), status: st(), competitions: [{ competitors: comp() }] }] };
  if (p.endsWith('/summary')) return { header: { id: 'e1', competitions: [{ status: st(), competitors: comp() }] }, pickcenter: D.pickcenter, drives: phase() === 'pre' ? {} : { previous: D.drives }, boxscore: { players: phase() === 'pre' ? [] : D.players } };
  return null;
};
const srv = http.createServer((req, res) => { const r = route(new URL(req.url, 'http://x')); res.writeHead(r ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(r || {})); }).listen(PORT);
const dir = mkdtempSync(join(tmpdir(), 'gp-replay-')); writeFileSync(join(dir, 'priors.json'), JSON.stringify(D.priors)); execFileSync('npx', ['-y', 'wrangler@4.172.1', 'r2', 'object', 'put', 'game-pal-lake/nfl/priors.json', '--file', join(dir, 'priors.json'), '--local', '--persist-to', dir], { stdio: 'ignore' });
const wr = spawn('npx', ['-y', 'wrangler@4.172.1', 'dev', '--port', String(APP), '--persist-to', dir, '--var', `KALSHI_BASE:http://127.0.0.1:${PORT}`, `ESPN_BASE:http://127.0.0.1:${PORT}`, 'TICK_MS:2500', 'HOLD_S:10'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true }); let log = ''; wr.stdout.on('data', x => { log += x; }); wr.stderr.on('data', x => { log += x; });
const api = async (p, o) => (await fetch(`http://127.0.0.1:${APP}${p}`, o)).json();
const stop = code => { try { process.kill(-wr.pid); } catch { /* gone */ } srv.close(); rmSync(dir, { recursive: true, force: true }); process.exit(code); };
try {
  for (let i = 0; ; i++) { try { await api('/api/status'); break; } catch { if (i > 60) throw new Error('wrangler did not start\n' + log.slice(-2000)); await sleep(500); } }
  await fetch(`http://127.0.0.1:${APP}/cdn-cgi/handler/scheduled`); let board = null, note = [];
  for (;;) {
    await sleep(4000); const s = await api('/api/status'), l = await api('/api/live'); process.stdout.write(`${Math.round(el())}s ${phase()} ticks=${s.st.ticks} ${s.st.tickMs}ms flags=${l.flags.length} alerts=${s.st.alerts || 0} errors=${s.st.errors.length}\n`);
    note = l.notes; const rows = l.games[D.key]?.rows; if (rows?.length) board = rows;
    const rec = await api('/api/record');
    if ((phase() === 'post' && rec.all.n && rec.all.done === rec.all.n) || el() > END + 45) {
      console.log(JSON.stringify(s.st.errors.slice(0, 5))); for (const f of rec.flags) console.log(`${f.label} | ${f.side} ${f.ask} chance ${f.chance.toFixed(3)} history ${f.model.toFixed(3)} | minute later ${f.ask60} | ${f.alert_ts ? 'ALERTED' : ''} | ${f.hit ? 'hit' : 'miss'} | ${f.state.why} ${f.state.line}`);
      console.log('alerts', JSON.stringify(rec.alerts), 'checks', JSON.stringify(rec.checks.map(c => [c.b, c.n]))); console.log(JSON.stringify(s.st.lastAlert));
      const at = t => board.findIndex(r => r.t.endsWith(t)), dak = board[at('RSHYDS-26DEC20DALLAR-DALDPRESCOTT4-20')], td = board[at('NFLTD-26DEC20DALLAR-DALDPRESCOTT4-3')]; for (const r of board.slice(0, 5)) console.log(`board: ${r.l} ${r.side} ask ${r.ask} history ${r.p} chance ${r.ch}`); console.log(`3+ touchdowns: ask ${td.ask} history ${td.p} chance ${td.ch}`);
      const checks = { 'an alert fired and settled': rec.alerts.n > 0 && rec.all.done === rec.all.n, 'Prescott 20+ rushing yards is among the five widest gaps': board.indexOf(dak) < 5 && dak.side === 'yes', 'Prescott 3+ touchdowns is not flagged on odds': !rec.flags.some(f => f.ticker.endsWith('DALDPRESCOTT4-3')), 'the goal-line sequence is reported once, with its plays': note.length === 1 && note[0].plays.length === 3 && note[0].title.startsWith('Dak Prescott ran in two'), 'no errors': !s.st.errors.length }; console.log(JSON.stringify(note));
      for (const [k, v] of Object.entries(checks)) console.log(v ? 'ok  ' : 'FAIL', k); const pass = Object.values(checks).every(Boolean); console.log(pass ? 'PASS' : 'FAIL'); stop(pass ? 0 : 1);
    }
  }
} catch (e) { console.error(e, log.slice(-3000)); stop(1); }
