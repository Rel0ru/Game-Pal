// The trial switch: a team that comes out far more pass-heavy than it normally is for the same down, distance, field
// position, score and clock, in the 1st quarter. Same rule as research/tendency.py and q1_pass.py; the expected pass rate is
// research/xpass.py's model plus the team's own habit (nightly, research/priors.py).
import { compile, sum } from './model.js';
export const TILT = { z: 1.4, minPlays: 12, low: [0.80, 0.95], next: [0.65, 0.80] };
const clockS = s => { const m = /^(\d+):(\d+)/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : 0; };

// Real offensive plays in order: runs, passes, sacks and scrambles. No kneels, spikes, penalties or two-point tries.
export function offense(drives, byId, homeId) {
  const out = []; let hs = 0, as = 0;
  for (const d of drives) for (const p of d.plays || []) {
    const type = p.type?.text || '', raw = p.text || '', before = [hs, as]; hs = p.homeScore ?? hs; as = p.awayScore ?? as;
    const s = p.start || {}; if (!(s.down > 0) || !(s.yardsToEndzone > 0)) continue;
    if (/penalty|timeout|warning|period|end of|field goal|punt|kick|coin/i.test(type) || /No Play|NULLIFIED/i.test(raw)) continue;
    const text = raw.split(/TWO-POINT|extra point/i)[0]; if (/ kneels|spiked/i.test(text) || / punts |field goal/i.test(text)) continue;
    const id = s.team?.id || d.team?.id, pass = /\bpass(?:ed)?\b|sacked|scrambles/i.test(text), q = p.period?.number || 0, c = clockS(p.clock?.displayValue), home = id === homeId, m = /([A-Z][A-Za-z]*\.\s?[A-Z][A-Za-z.'’-]+(?: [A-Z][A-Za-z'’-]+)?) (?:pass|sacked|scrambles)/.exec(text) || /pass from (.+?)(?: \(|$)/i.exec(text);
    out.push({ team: byId[id] || null, q, t: (4 - q) * 900 + c, half: (q <= 2 ? 2 - q : 4 - q) * 900 + c, down: s.down, togo: s.distance || 0, yl: s.yardsToEndzone, diff: home ? before[0] - before[1] : before[1] - before[0], home: home ? 1 : 0, pass, qb: m ? m[1] : null });
  }
  return out;
}
export class ExpectedPass {
  constructor(j) { this.f = j.features; this.trees = compile(j.trees); }
  rate(p) { return Math.min(0.98, Math.max(0.02, sum(this.trees, Float32Array.from(this.f, k => p[k === 'qtr' ? 'q' : k])))); }
}
// plays: one team's, oldest first; line: {spread, ou} with spread > 0 when this team is favored. Returns the first moment the
// 1st-quarter tilt is big enough, or null: {n, passes, expected, qb}
export function passHeavy(plays, line, habit, xp) {
  let S = 0, V = 0, n = 0, passes = 0, qb = null;
  for (const p of plays) {
    if (p.q !== 1 || !(p.t > 2700)) break;
    const e = Math.min(0.97, Math.max(0.05, xp.rate({ ...p, spread: line.spread, ou: line.ou }) + habit)); n++; S += (p.pass ? 1 : 0) - e; V += e * (1 - e); if (p.pass) { passes++; qb = p.qb || qb; }
    if (n >= TILT.minPlays && p.pass && S / Math.sqrt(V) >= TILT.z) return { n, passes, expected: passes - S, qb };
  }
  return null;
}
// The low passing-yards line to name: the highest one asking 80-95 cents, else the highest at 65-80. lines: [{line, ask, ...}]
export function lowLine(lines) {
  for (const [lo, hi] of [TILT.low, TILT.next]) { const z = lines.filter(l => l.ask >= lo && l.ask <= hi).sort((a, b) => b.line - a.line); if (z.length) return z[0]; }
  return null;
}
