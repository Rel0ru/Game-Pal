import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';
import { parseSummary, situation } from '../src/venues/espn.js'; import { parseMarket, label } from '../src/nfl/markets.js'; import { agree, situationLine, whyLine, history } from '../src/nfl/words.js';
import { blendYes, sides, segment, honest, wantsAlert } from '../src/nfl/chance.js'; import { nameKey, sameName, Priors } from '../src/nfl/priors.js'; import { buildState } from '../src/nfl/state.js'; import { sequences, describe, goalLinePlays } from '../src/nfl/goalline.js'; import { passHeavy, lowLine, offense, ExpectedPass } from '../src/nfl/tilt.js'; import { trialNote } from '../src/nfl/words.js'; import { SAMPLES } from '../src/tests-once.js'; import { kalshiBook } from '../src/lib/books.js';
const D = JSON.parse(readFileSync(new URL('./replay/data.json', import.meta.url))), B = JSON.parse(readFileSync(new URL('../public/model/nfl_v1.json', import.meta.url))).blend, G = { key: D.key, home: 'LAR', away: 'DAL' };
const sum = (name, state = 'in') => ({ header: { id: 'e1', competitions: [{ status: { type: { state, name }, period: 2, displayClock: '0:00' }, competitors: D.competitors.map(c => ({ ...c, score: String(c.homeAway === 'home' ? D.hs : D.as) })) }] }, pickcenter: D.pickcenter, drives: { previous: D.drives }, boxscore: { players: D.players } });
test('ESPN halftime summary: box, score, line, and who receives the second-half kickoff', () => {
  const g = parseSummary(sum('STATUS_HALFTIME')), dak = Object.values(g.players).find(p => p.name === 'Dak Prescott');
  assert.deepEqual([g.home, g.away, g.hs, g.as, g.half], ['LAR', 'DAL', 7, 13, true]); assert.deepEqual([dak.car, dak.ruyd, dak.rutd, dak.td, dak.team], [5, 16, 2, 2, 'DAL']);
  assert.equal(g.spread, 3.5); assert.equal(g.ball, 'LAR');    // Dallas received the opening kickoff
  const S = buildState(g, g, new Priors({ cols: ['p_car'], players: {}, base: { 4: [0] } }), {}); assert.equal(S.t, 1800); assert.equal(S.rows.get('DAL|dakprescott').margin, 6); assert.equal(S.rows.get('DAL|dakprescott').spread, -3.5);
});
test('injury notes set and clear', () => {
  const s = sum('STATUS_IN_PROGRESS'), p = t => ({ id: 'x', type: { text: 'Rush' }, text: t, period: { number: 2 }, clock: { displayValue: '1:00' }, start: {}, end: {} });
  s.drives = { previous: [{ id: 'd', team: { id: '6' }, plays: [p('(Shotgun) D.Prescott sacked. DAL-D.Prescott was injured during the play.'), p('J.Williams up the middle for 2 yards. WSH-10-A.St. Brown was injured during the play.')] }] };
  assert.deepEqual(parseSummary(s).hurt, { 'DAL|D.Prescott': true, 'WAS|A.St. Brown': true });
  s.drives.previous[0].plays.push(p('Punt. ** Injury Update: DAL-D.Prescott has returned to the game.')); assert.deepEqual(parseSummary(s).hurt, { 'WAS|A.St. Brown': true });
});
test('after a score the other team is receiving', () => { const r = situation({}, { type: { text: 'Rushing Touchdown' }, scoringPlay: true, start: { team: { id: '1' } }, end: { team: { id: '1' }, yardsToEndzone: 0 } }, [], { 1: 'DAL', 2: 'LAR' }, false); assert.deepEqual(r, { ball: 'LAR', yl: 35, down: 0, togo: 0 }); });
test('Kalshi markets: line, player and team', () => {
  const by = Object.fromEntries(D.markets.map(m => [m.ticker, parseMarket(m, G)])), m = by['KXNFLRSHYDS-26DEC20DALLAR-DALDPRESCOTT4-20'];
  assert.deepEqual([m.kind, m.line, m.pk, label(m)], ['RUYD', 20, 'DAL|dakprescott', 'Dak Prescott 20+ rushing yards']); assert.equal(Object.values(by).filter(Boolean).length > 420, true);
  assert.equal(parseMarket({ ticker: 'KXNFLTD-26DEC20DALLAR-DALDALDST-1', event_ticker: 'x', yes_sub_title: 'DAL Cowboys D/ST: 1+', floor_strike: 0.5 }, G), null);
  assert.equal(label(parseMarket({ ticker: 'KXNFLTD-26DEC20DALLAR-DALA-1', event_ticker: 'x', yes_sub_title: 'A B: 1+', floor_strike: 0.5 }, G)), 'A B to score a touchdown');
});
test('names match across sources', () => { assert.equal(nameKey('Marvin Harrison Jr.'), nameKey('Marvin Harrison')); assert.equal(nameKey("Ja'Marr Chase"), 'jamarrchase'); assert.equal(nameKey('Amon-Ra St. Brown'), 'amonrastbrown'); assert.equal(nameKey('Kenneth Walker III'), 'kennethwalker'); });
test('feeds must agree before a flag', () => {
  const b = { hs: 7, as: 13, period: 3, clock: 600, half: false }, f = { home_points: 7, away_points: 13, quarter: 3, clock: '10:20' };
  assert.ok(agree(b, f).ok); for (const bad of [null, { ...f, home_points: 14 }, { ...f, quarter: 4 }, { ...f, clock: '05:00' }, { ...f, is_under_review: true }, { ...f, live_data_delayed: true }]) assert.ok(!agree(b, bad).ok);
});
test('chance: quarterback rushing trusts history, other props trust the price; gaps are halved', () => {
  assert.equal(segment('RUYD', 0), 'QBRUN'); assert.equal(segment('RUYD', 1), 'RUYD'); assert.equal(blendYes(undefined, .5, .5, .5), null);
  const qb = blendYes(B.coef.QBRUN, .61, .61, .465), rb = blendYes(B.coef.RUYD, .61, .61, .465); assert.ok(qb > .5 && qb < .58, qb); assert.ok(rb < .52, rb);
  assert.equal(honest(.6, .5, .5), .55); assert.equal(honest(.4, .5, .5), .4); const s = sides(.6, { ya: .5, yas: 10, yb: .48, ybs: 5 }, .5); assert.deepEqual(s.map(x => [x.side, x.ask, x.size]), [['yes', .5, 10], ['no', .52, 5]]);
  assert.ok(wantsAlert(.09, true, B)); assert.ok(!wantsAlert(.09, false, B)); assert.ok(wantsAlert(.15, false, B));
});
test('order book: a YES ask is a NO bid', () => { const b = kalshiBook({ orderbook_fp: { yes_dollars: [['0.4500', '10'], ['0.4600', '5']], no_dollars: [['0.5300', '7']] } }); assert.deepEqual(b.yesAsks[0], [0.47, 7]); assert.deepEqual(b.noAsks[0], [0.54, 5]); });
test('alert wording', () => {
  assert.equal(situationLine({ home: 'LAR', away: 'DAL', hs: 7, as: 13, half: true }), 'DAL 13, LAR 7, halftime'); assert.equal(situationLine({ home: 'LAR', away: 'DAL', hs: 7, as: 7, period: 3, clock: 65 }), 'DAL–LAR tied 7–7, 3rd 1:05');
  assert.equal(whyLine({ m: { kind: 'RUYD' }, row: { car: 5 }, cur: 16, need: 4 }), 'Has 16 rushing yards on 5 carries, needs 4 more.'); assert.equal(whyLine({ m: { kind: 'TD' }, row: {}, cur: 1, need: 1 }), 'Has 1 touchdown, needs 1 more.'); assert.match(history({ side: 'no', p: .8 }), /fell short 80%/);
  assert.equal(whyLine({ m: { kind: 'CAR' }, row: {}, cur: 1, need: 9 }), 'Has 1 carry, needs 9 more.'); assert.equal(whyLine({ m: { kind: 'RUYD' }, row: { car: 1 }, cur: 1, need: 3 }), 'Has 1 rushing yard on 1 carry, needs 3 more.');
});
test('core helpers: teams, ESPN day, and a gap that must hold a full minute at a steady price', async () => {
  const src = readFileSync(new URL('../src/core.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replace(/export class Core[\s\S]*?\n}\n/, '');   // Core itself needs workerd; tests/replay covers it
  const m = await import('data:text/javascript,' + encodeURIComponent(`const RULE = { holdS: 60, steady: 0.03 };\n${src}`));
  assert.deepEqual(m.splitTeams('26DEC24HOUPHI'), { away: 'HOU', home: 'PHI' }); assert.deepEqual(m.splitTeams('26DEC25GBCHI'), { away: 'GB', home: 'CHI' }); assert.deepEqual(m.splitTeams('26DEC25LARSEA'), { away: 'LAR', home: 'SEA' }); assert.equal(m.splitTeams('26DEC19TTUMIA'), null);
  assert.equal(m.espnDay('27JAN03NYGDAL'), '20270103'); assert.equal(m.espnDay('26DEC24HOUPHI'), '20261224');
  assert.equal(m.held([[0, .1, .5], [48, .12, .5]], 48), null); assert.equal(m.held([[0, .1, .5], [48, .12, .5], [60, .11, .5]], 60), .1);
  assert.equal(m.held([[0, .2, .5], [12, .09, .5], [72, .15, .51]], 72), .09);         // the opening reading ages out, the dip still counts
  assert.equal(m.held([[0, .1, .5], [60, .12, .58]], 60), null);                         // the price moved
  assert.ok(m.sameStat('RRYD', { rushing_yards: 4, receiving_yards: 45 }, 49)); assert.ok(!m.sameStat('TD', { touchdowns: 1 }, 0));
});
test('play-text names match box-score names', () => {
  for (const [a, b] of [['D.Prescott', 'Dak Prescott'], ['Bi.Robinson', 'Bijan Robinson'], ['C.Rodriguez', 'Chris Rodriguez Jr.'], ['A.St. Brown', 'Amon-Ra St. Brown'], ['Jalen Hurts', 'Jalen Hurts']]) assert.ok(sameName(a, b), `${a} ${b}`);
  for (const [a, b] of [['Bi.Robinson', 'Brian Robinson Jr.'], ['J.Williams', 'Jameson Willis'], ['D.Prescott', 'Tad Prescott']]) assert.ok(!sameName(a, b), `${a} ${b}`);
});
test('goal line: runner stopped, then the quarterback runs in the next carry there, through the 3rd quarter', () => {
  const plays = parseSummary(sum('STATUS_HALFTIME')).goal.filter(p => p.team === 'DAL'), full = w => ({ 'D.Prescott': 'Dak Prescott', 'J.Williams': 'Javonte Williams' })[w] || w, qb = w => full(w) === 'Dak Prescott';
  assert.deepEqual(sequences(plays.slice(0, 2), qb, full), [{ qb: 'D.Prescott', runner: 'J.Williams', next: false }]); const [hit] = sequences(plays, qb, full); assert.equal(hit.next, true);
  assert.equal(describe({ ...hit, next: false }, plays.slice(0, 2), full).title, 'Goal line: Dak Prescott ran it in after Javonte Williams was stopped');
  assert.deepEqual(describe(hit, plays, full), { title: 'Goal line update: Dak Prescott ran in the next one too', plays: ['Q2 11:19: Javonte Williams, no gain from the 1', 'Q2 10:36: Dak Prescott, touchdown from the 1', 'Q2 0:23: Dak Prescott, touchdown from the 1'] });
  assert.equal(sequences([plays[0], plays[1], { ...plays[2], who: 'Dak Prescott' }], qb, full)[0].next, true, 'two spellings of one name');
  assert.deepEqual(sequences(plays.slice(1), qb, full), [], 'no runner stopped first'); assert.deepEqual(sequences([plays[0], { ...plays[0], who: 'M.Davis', td: true }, plays[1]], qb, full), [], 'another runner had the next carry'); assert.deepEqual(sequences([plays[0], { ...plays[1], td: false }], qb, full), [], 'quarterback stopped');
  assert.equal(sequences([plays[0], { ...plays[1], q: 3 }], qb, full).length, 1); assert.deepEqual(sequences([plays[0], { ...plays[1], q: 4 }], qb, full), [], '4th quarter');
  const one = (type, text, down = 1) => goalLinePlays([{ team: { id: '1' }, plays: [{ type: { text: type }, text, period: { number: 1 }, clock: { displayValue: '9:00' }, start: { yardsToEndzone: 1, down, team: { id: '1' } } }] }], { 1: 'PHI' })[0];
  assert.deepEqual([one('Rushing Touchdown', 'Jalen Hurts 1 Yd Rush J.Elliott').who, one('Rushing Touchdown', 'Jalen Hurts 1 Yd Rush J.Elliott').td], ['Jalen Hurts', true]);
  assert.equal(one('Passing Touchdown', 'J.Allen pass short left to D.Moore for 1 yard, TOUCHDOWN. TWO-POINT CONVERSION ATTEMPT. J.Allen rushes left guard. ATTEMPT SUCCEEDS.').run, false); assert.equal(one('Penalty', 'D.Swift right guard for 1 yard, TOUCHDOWN NULLIFIED by Penalty. No Play.'), undefined); assert.equal(one('Rush', 'J.Hurts kneels to KC 2 for -1 yards.'), undefined);
});
test('trial: expected pass rate matches research, and the 1st-quarter rule', () => {
  const xp = new ExpectedPass(JSON.parse(readFileSync(new URL('../public/model/xp_v1.json', import.meta.url)))); for (const c of JSON.parse(readFileSync(new URL('./fixtures/xp_cases.json', import.meta.url)))) assert.ok(Math.abs(xp.rate({ ...c.x, q: c.x.qtr }) - c.p) < 2e-4);
  const p = (pass, t = 3000, q = 1) => ({ q, t, half: t - 1800, down: 1, togo: 10, yl: 60, diff: 0, home: 1, pass, qb: pass ? 'J.Love' : null }), L = { spread: 0, ou: 45 }, run = a => passHeavy(a, L, 0, xp);
  assert.equal(run(Array(11).fill(p(true))), null, 'needs 12 plays'); const h = run(Array(14).fill(p(true))); assert.equal(h.n, 12); assert.equal(h.passes, 12); assert.equal(h.qb, 'J.Love'); assert.ok(h.expected > 4 && h.expected < 8, h.expected);
  assert.equal(run([...Array(20)].map((_, i) => p(i % 2 === 0))), null, 'balanced'); assert.equal(run([...Array(11).fill(p(true)), p(false)]), null, 'must fire on a pass'); assert.equal(run(Array(14).fill(p(true, 2600, 2))), null, '2nd quarter');
});
test('trial: plays counted the way research counts them', () => {
  const pl = (type, text, o = {}) => ({ type: { text: type }, text, period: { number: 1 }, clock: { displayValue: '9:00' }, homeScore: 0, awayScore: 0, start: { down: 1, distance: 10, yardsToEndzone: 60, team: { id: '1' } }, ...o }), run = ps => offense([{ team: { id: '1' }, plays: ps }], { 1: 'GB', 2: 'PIT' }, '2');
  const out = run([pl('Rush', 'J.Jacobs up the middle for 3 yards'), pl('Pass Incompletion', '(Shotgun) J.Love pass incomplete deep left'), pl('Sack', 'J.Love sacked at PIT 40 for -6 yards'), pl('Rush', 'J.Love scrambles right end for 9 yards'), pl('Rush', 'J.Love kneels to GB 30 for -1 yards'), pl('Pass Incompletion', 'J.Love spiked the ball'), pl('Penalty', 'PENALTY on GB, False Start - No Play.'), pl('Timeout', 'Timeout #1 by GB'), pl('Punt', 'D.Whelan punts 44 yards')]);
  assert.deepEqual(out.map(p => p.pass), [false, true, true, true]); assert.equal(out[1].qb, 'J.Love');
  const sc = run([pl('Passing Touchdown', 'J.Love pass deep right to C.Watson for 40 yards, TOUCHDOWN.', { awayScore: 7 }), pl('Rush', 'J.Jacobs left end for 2 yards', { awayScore: 7 })]); assert.deepEqual(sc.map(p => p.diff), [0, 7], 'score before each play');
});
test('trial: the low line named, and its wording', () => {
  const l = (line, ask) => ({ line, ask }); assert.equal(lowLine([l(175, .94), l(200, .88), l(225, .79), l(250, .6)]).line, 200); assert.equal(lowLine([l(175, .97), l(225, .74), l(250, .66), l(275, .5)]).line, 250); assert.equal(lowLine([l(300, .4)]), null);
  const n = trialNote({ team: 'GB', qb: 'Jordan Love', yards: 72, passes: 11, n: 13, expected: 8.2, low: l(225, .84), line: 'GB 7, PIT 3, 1st 1:57' }); assert.equal(n.title, 'Trial: Jordan Love 225+ passing yards, YES at 84¢'); assert.equal(n.body, 'GB threw on 11 of its first 13 plays; about 8 is normal. Jordan Love has 72 passing yards. GB 7, PIT 3, 1st 1:57. Promising in testing, not proven.');
});
test('every alert kind starts with its label', () => { assert.deepEqual(SAMPLES.map(s => s.title.split(':')[0]), ['Price', 'Trial', 'Goal line']); for (const s of SAMPLES) assert.match(s.title, /test alert$/); });
