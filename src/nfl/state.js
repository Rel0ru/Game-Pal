// Turns the neutral game shape (from ESPN, or Kalshi's own feed when ESPN is down) into model features.
// Definitions mirror research/states.py; tests/parity.test.js holds the two together.
import { nameKey } from './priors.js';
const TOUCH = p => p.car + p.tgt + p.patt;
export const secondsLeft = g => (g.state === 'pre' ? 3600 : g.half ? 1800 : g.period > 4 ? 0 : (4 - g.period) * 900 + g.clock);

// trk: persisted per game {pk: [touches, teamPlaysAtLastTouch]}; returns {t, rows: Map(pk -> features), game(kind)}
export function buildState(g, pre, priors, trk) {
  const t = secondsLeft(g), sum = {}, rows = new Map(), P = Object.values(g.players);
  for (const tm of [g.home, g.away]) sum[tm] = { car: 0, tgt: 0, patt: 0, plays: 0 };
  for (const p of P) { const s = sum[p.team]; if (!s) continue; s.car += p.car; s.tgt += p.tgt; s.patt += p.patt; s.plays += p.car + p.patt + p.sk; }
  const side = tm => { const h = tm === g.home; return { t, margin: h ? g.hs - g.as : g.as - g.hs, ball: g.ball === tm ? 1 : 0, yl: g.yl, down: g.down, togo: g.togo, tot: g.hs + g.as, spread: h ? pre.spread : -pre.spread, ou: pre.ou, pts: h ? g.hs : g.as }; };
  for (const p of P) {
    const s = sum[p.team], n = TOUCH(p); if (!s || n < 1) continue;
    const pk = `${p.team}|${nameKey(p.name)}`, last = trk[pk];
    if (!last || last[0] !== n) trk[pk] = [n, s.plays];
    const short = `${p.team}|${p.name[0]}.${p.name.split(' ').slice(1).join('')}`;
    rows.set(pk, { ...side(p.team), tplays: s.plays, since: Math.max(0, s.plays - trk[pk][1]), hurt: 0, ...pick(p), tcar: s.car, ttgt: s.tgt, tpatt: s.patt, ...priors.get(pk), name: p.name, team: p.team, short });
  }
  return { t, rows, side, sum };
}
const pick = p => ({ car: p.car, ruyd: p.ruyd, rutd: p.rutd, tgt: p.tgt, rec: p.rec, reyd: p.reyd, retd: p.retd, patt: p.patt, pcmp: p.pcmp, payd: p.payd, patd: p.patd, td: p.td });
// A player's kickoff row, for anchoring his expected volume to the pregame ladder
export function kickoffRow(pk, g, pre, priors) {
  const h = pk.startsWith(g.home + '|'), z = { car: 0, ruyd: 0, rutd: 0, tgt: 0, rec: 0, reyd: 0, retd: 0, patt: 0, pcmp: 0, payd: 0, patd: 0, td: 0 };
  return { t: 3600, margin: 0, ball: 0, yl: 35, down: 0, togo: 0, tot: 0, spread: h ? pre.spread : -pre.spread, ou: pre.ou, pts: 0, tplays: 0, since: 0, hurt: 0, ...z, tcar: 0, ttgt: 0, tpatt: 0, ...priors.get(pk) };
}
