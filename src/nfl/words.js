// Feed agreement, and the plain-English lines in the record and in Trial alerts.
import { noun, isGameKind } from './markets.js';
import { alertNote } from './cards.js';
const clockS = s => { const m = /^(\d+):(\d+)/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };

// ESPN and Kalshi's own live feed must tell the same story before anything is flagged: a touchdown one feed has and
// the other lacks would otherwise look like a bargain. b: parsed ESPN game; f: Kalshi live_data details.
export function agree(b, f) {
  if (!f) return { ok: false, why: 'waiting for Kalshi\u2019s live feed' };
  if (f.live_data_delayed) return { ok: false, why: 'Kalshi\u2019s live feed is delayed' };
  if (f.is_under_review || f.pending_try || f.result_pending) return { ok: false, why: 'play under review' };
  if (f.home_points !== b.hs || f.away_points !== b.as) return { ok: false, why: 'feeds disagree on the score' };
  if (!b.half && f.quarter && f.quarter !== b.period) return { ok: false, why: 'feeds disagree on the quarter' };
  const c = clockS(f.clock); if (!b.half && c != null && Math.abs(c - b.clock) > 75) return { ok: false, why: 'feeds disagree on the clock' };
  return { ok: true };
}
const ORD = ['', '1st', '2nd', '3rd', '4th'];
export function situationLine(b) {
  const score = b.as === b.hs ? `${b.away}\u2013${b.home} tied ${b.as}\u2013${b.hs}` : b.as > b.hs ? `${b.away} ${b.as}, ${b.home} ${b.hs}` : `${b.home} ${b.hs}, ${b.away} ${b.as}`;
  return `${score}, ${b.half ? 'halftime' : b.period > 4 ? 'overtime' : `${ORD[b.period] || ''} ${Math.floor(b.clock / 60)}:${String(b.clock % 60).padStart(2, '0')}`}`;
}
// x: candidate {m, row, cur, need}
export function whyLine(x) {
  if (isGameKind(x.m.kind)) return '';
  const r = x.row, vol = x.m.kind === 'RUYD' ? ` on ${r.car} carries` : x.m.kind === 'REYD' || x.m.kind === 'REC' ? ` on ${r.tgt} targets` : x.m.kind === 'PAYD' ? ` on ${r.patt} throws` : '';
  return `Has ${x.cur} ${noun(x.m.kind, x.cur)}${vol.replace(/^ on 1 carries$/, ' on 1 carry').replace(/^( on 1) (\w+)s$/, '$1 $2')}, needs ${x.need} more.`;
}
// Trial alert: the low passing-yards line, worded like every other bet. low: {m, ask, chance, mult} or null
export function trialNote({ team, low }) {
  if (!low) return { title: `Trial: ${team} came out pass-heavy`, body: 'No low passing-yards line is on offer.' };
  const n = alertNote({ ...low, side: 'yes' }); return { ...n, title: `Trial: ${n.title}` };
}
