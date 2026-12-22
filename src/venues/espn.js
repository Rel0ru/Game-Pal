// ESPN's public game summary: the primary source for the box score, clock, ball position and injury notes.
// parseSummary() turns one summary into the neutral game shape used by src/nfl/state.js.
export const cfg = { base: 'https://site.api.espn.com' };   // replaced by ESPN_BASE in the replay (tests/replay)
import { goalLinePlays } from '../nfl/goalline.js';
import { offense } from '../nfl/tilt.js';
const BASE = () => `${cfg.base}/apis/site/v2/sports/football/nfl`;
export const TEAM = { WSH: 'WAS', JAX: 'JAC', LA: 'LAR' };   // ESPN / nflverse code -> Kalshi code
export const code = t => TEAM[t] || t;

export async function getJson(url, ms = 8000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) { await r.body?.cancel(); throw new Error(`ESPN HTTP ${r.status}`); }
  return r.json();
}
export const scoreboard = dates => getJson(`${BASE()}/scoreboard${dates ? `?dates=${dates}` : ''}`);
export const summary = id => getJson(`${BASE()}/summary?event=${encodeURIComponent(id)}`);

// "DAL" -> [{id, home, away, start, state}] for matching to Kalshi's games by teams and day
export function games(sb) {
  return (sb.events || []).map(e => {
    const c = e.competitions[0], h = c.competitors.find(x => x.homeAway === 'home'), a = c.competitors.find(x => x.homeAway === 'away');
    return { id: e.id, home: code(h.team.abbreviation), away: code(a.team.abbreviation), start: Math.floor(Date.parse(e.date) / 1000), state: e.status?.type?.state };
  });
}

const clockS = s => { const m = /^(\d+):(\d+)/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };
const n = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const INJ = /\b([A-Z]{2,3})-(?:\d+-)?([A-Z][A-Za-z.'\- ]*?\.[A-Za-z.'\- ]+?) (was injured|has returned)/g;

export function parseSummary(d) {
  const c = d.header.competitions[0], st = c.status, H = c.competitors.find(x => x.homeAway === 'home'), A = c.competitors.find(x => x.homeAway === 'away');
  const home = code(H.team.abbreviation), away = code(A.team.abbreviation), byId = { [H.id]: home, [A.id]: away };
  const drives = [...(d.drives?.previous || [])]; const cur = d.drives?.current;
  if (cur && !drives.some(x => x.id === cur.id)) drives.push(cur);
  const plays = drives.flatMap(x => x.plays || []), last = plays[plays.length - 1] || null;
  const state = st?.type?.state || 'pre', half = st?.type?.name === 'STATUS_HALFTIME';
  const period = st?.period || last?.period?.number || (state === 'pre' ? 1 : 0), clock = clockS(st?.displayClock) ?? clockS(last?.clock?.displayValue) ?? 900;
  const g = { source: 'espn', state, half, period, clock: half ? 0 : clock, home, away, hs: n(H.score), as: n(A.score), players: {}, hurt: {}, lastText: last?.text || '', lastAt: last?.wallclock ? Math.floor(Date.parse(last.wallclock) / 1000) : null, plays: plays.length, goal: goalLinePlays(drives, byId), q1: offense(drives, byId, H.id).filter(p => p.q === 1), ...situation(g0(home, away), last, drives, byId, half) };
  for (const t of d.boxscore?.players || []) {
    const tm = code(t.team.abbreviation);
    for (const s of t.statistics || []) {
      const ix = Object.fromEntries((s.labels || []).map((l, i) => [l, i]));
      for (const a of s.athletes || []) {
        const p = g.players[a.athlete.id] ||= { espn: a.athlete.id, name: a.athlete.displayName, team: tm, car: 0, ruyd: 0, rutd: 0, tgt: 0, rec: 0, reyd: 0, retd: 0, patt: 0, pcmp: 0, payd: 0, patd: 0, sk: 0, xtd: 0 };
        const v = l => n(a.stats?.[ix[l]]);
        if (s.name === 'passing') { const [cm, at] = String(a.stats?.[ix['C/ATT']] || '0/0').split('/'); p.pcmp = n(cm); p.patt = n(at); p.payd = v('YDS'); p.patd = v('TD'); p.sk = n(String(a.stats?.[ix.SACKS] || '0').split('-')[0]); }
        else if (s.name === 'rushing') { p.car = v('CAR'); p.ruyd = v('YDS'); p.rutd = v('TD'); }
        else if (s.name === 'receiving') { p.rec = v('REC'); p.reyd = v('YDS'); p.retd = v('TD'); p.tgt = v('TGTS'); }
        else if (s.name === 'kickReturns' || s.name === 'puntReturns') p.xtd += v('TD');
      }
    }
  }
  for (const p of Object.values(g.players)) p.td = p.rutd + p.retd + p.xtd;
  // injury notes in play text, keyed "DAL|D.Prescott"; a return note clears it
  for (const p of plays) for (const m of String(p.text || '').matchAll(INJ)) { const k = `${code(m[1])}|${m[2]}`; if (m[3] === 'was injured') g.hurt[k] = true; else delete g.hurt[k]; }
  const pc = (d.pickcenter || [])[0]; if (pc) { g.spread = pc.spread != null ? -n(pc.spread) : null; g.ou = pc.overUnder ?? null; }   // spread > 0: home favored, as in nflverse
  return g;
}
const g0 = () => ({ ball: null, yl: 65, down: 0, togo: 0 });

// Who has the ball and where, as nflverse describes the state before the next play. Kickoffs: receiving team, 35, no down.
export function situation(s, last, drives, byId, half) {
  const teams = Object.values(byId), other = t => teams.find(x => x !== t) || null, first = byId[drives[0]?.team?.id];
  if (!last) return s;
  if (half) return { ball: other(first), yl: 35, down: 0, togo: 0 };
  const e = last.end || {}, tm = byId[e.team?.id] || byId[last.start?.team?.id] || null, type = last.type?.text || '';
  if (last.scoringPlay || /extra point|two.?point|field goal good/i.test(type)) return { ball: other(tm), yl: 35, down: 0, togo: 0 };
  return { ball: tm, yl: e.yardsToEndzone > 0 && e.yardsToEndzone < 100 ? e.yardsToEndzone : 65, down: e.down > 0 ? e.down : 0, togo: e.down > 0 ? n(e.distance) : 0 };
}
