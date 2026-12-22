// Reports one goal-line sequence as plain plays, with no odds: a runner is stopped inside the 5 and the quarterback runs in
// the team's next carry there, through the 3rd quarter. An update follows if he runs in the one after that too. It happened
// in 224 team-games from 2013 to week 15 of 2026 (19 of them in 2026); the update in 12.
const RUN = /([A-Z][A-Za-z]*\.\s?[A-Z][A-Za-z.'’-]+(?: [A-Z][A-Za-z'’-]+)?) (?:up the middle|left (?:end|tackle|guard)|right (?:end|tackle|guard)|scrambles|rushe[sd]|to [A-Z]{2,3} \d|for (?:no gain|-?\d))/;

const SCORE = /^(.+?) -?\d+ Yds? (?:Run|Rush)\b/;      // how ESPN words some touchdowns: "Jalen Hurts 1 Yd Rush J.Elliott"

// ESPN plays that started inside the 5, oldest first: [{team, q, c, yl, run, who, td, yds, text}]
export function goalLinePlays(drives, byId) {
  const out = [];
  for (const d of drives) for (const p of d.plays || []) {
    const yl = p.start?.yardsToEndzone, type = p.type?.text || '', raw = p.text || ''; if (!(yl >= 1 && yl <= 5) || !(p.start.down > 0)) continue;
    if (/penalty|timeout|warning|period|field goal|punt|kick/i.test(type) || /No Play|NULLIFIED/i.test(raw) || /kneels|spike/i.test(raw)) continue;
    const text = raw.split(/TWO-POINT|extra point/i)[0], pass = / pass |sacked/i.test(text), m = pass ? null : SCORE.exec(text) || RUN.exec(text.replace(/^.*reported in as eligible\.\s*/i, ''));
    out.push({ team: byId[p.start.team?.id] || byId[d.team?.id] || null, q: p.period?.number || 0, c: p.clock?.displayValue || '', yl, run: !!m, who: m ? m[1].replace(/\.\s/, '.') : null, td: !!m && /rushing touchdown/i.test(type), yds: Number(p.statYardage) || 0, text: text.replace(/\s*\([^()]*\)\.?\s*$/, '').trim() });
  }
  return out;
}
// plays: one team's list. isQB: short name -> boolean. Every sequence so far: [{qb, runner, next}]; next = he ran in the
// following carry there as well. full: short name -> box-score name (ESPN may write "J.Allen" once and "Josh Allen" next).
export function sequences(plays, isQB, full = w => w) {
  const r = plays.filter(p => p.run), out = [];
  for (let i = 0; i + 1 < r.length; i++) {
    const [stop, a, b] = [r[i], r[i + 1], r[i + 2]];
    if (!isQB(stop.who) && !stop.td && isQB(a.who) && a.td && a.q <= 3) out.push({ qb: a.who, runner: stop.who, next: !!b && b.td && full(b.who) === full(a.who) });
  }
  return out;
}
const gained = p => (p.td ? 'touchdown' : p.yds === 0 ? 'no gain' : p.yds < 0 ? `lost ${-p.yds}` : `gained ${p.yds}`);
export const playLine = (p, full) => `Q${p.q} ${p.c}: ${p.run ? `${full(p.who)}, ${gained(p)} from the ${p.yl}` : p.text}`;
export function describe(hit, plays, full) { return { title: hit.next ? `Goal line update: ${full(hit.qb)} ran in the next one too` : `Goal line: ${full(hit.qb)} ran it in after ${full(hit.runner)} was stopped`, plays: plays.map(p => playLine(p, full)) }; }
