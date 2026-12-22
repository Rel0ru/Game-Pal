import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';
import { parseSummary, situation } from '../src/venues/espn.js'; import { parseMarket, label } from '../src/nfl/markets.js'; import { agree, situationLine, whyLine, history } from '../src/nfl/words.js';
import { blendYes, sides, segment, honest, wantsAlert } from '../src/nfl/chance.js'; import { nameKey, sameName, Priors } from '../src/nfl/priors.js'; import { buildState } from '../src/nfl/state.js'; import { takeover, describe, goalLinePlays } from '../src/nfl/goalline.js'; import { kalshiBook } from '../src/lib/books.js';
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
test('goal line: runner stopped, then the quarterback runs in the next two, by halftime', () => {
  const plays = parseSummary(sum('STATUS_HALFTIME')).goal.filter(p => p.team === 'DAL'), qb = w => w === 'D.Prescott' || w === 'Jalen Hurts', full = w => ({ 'D.Prescott': 'Dak Prescott', 'J.Williams': 'Javonte Williams' })[w];
  const hit = takeover(plays, qb); assert.deepEqual(hit, { qb: 'D.Prescott', runner: 'J.Williams' });
  assert.deepEqual(describe(hit, plays, full), { title: 'Dak Prescott ran in two at the goal line after Javonte Williams was stopped', plays: ['Q2 11:19: Javonte Williams, no gain from the 1', 'Q2 10:36: Dak Prescott, touchdown from the 1', 'Q2 0:23: Dak Prescott, touchdown from the 1'] });
  assert.equal(takeover(plays.slice(1), qb), null, 'no runner stopped first'); assert.equal(takeover(plays.slice(0, 2), qb), null, 'only one'); assert.equal(takeover([...plays.slice(0, 2), { ...plays[0], who: 'M.Davis' }, plays[2]], qb), null, 'a handoff in between');
  assert.equal(takeover(plays.map(p => (p.c === '0:23' ? { ...p, q: 3 } : p)), qb), null, 'second one after halftime'); assert.equal(takeover([plays[0], plays[1], { ...plays[2], td: false }], qb), null, 'second one stopped');
  const one = (type, text, down = 1) => goalLinePlays([{ team: { id: '1' }, plays: [{ type: { text: type }, text, period: { number: 1 }, clock: { displayValue: '9:00' }, start: { yardsToEndzone: 1, down, team: { id: '1' } } }] }], { 1: 'PHI' })[0];
  assert.deepEqual([one('Rushing Touchdown', 'Jalen Hurts 1 Yd Rush J.Elliott').who, one('Rushing Touchdown', 'Jalen Hurts 1 Yd Rush J.Elliott').td], ['Jalen Hurts', true]);
  assert.equal(one('Passing Touchdown', 'J.Allen pass short left to D.Moore for 1 yard, TOUCHDOWN. TWO-POINT CONVERSION ATTEMPT. J.Allen rushes left guard. ATTEMPT SUCCEEDS.').run, false); assert.equal(one('Penalty', 'D.Swift right guard for 1 yard, TOUCHDOWN NULLIFIED by Penalty. No Play.'), undefined); assert.equal(one('Rush', 'J.Hurts kneels to KC 2 for -1 yards.'), undefined);
});
