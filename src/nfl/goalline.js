// One thing worth telling the owner as it happens: a runner is stopped inside the 5, then the quarterback runs in the
// team's next two carries there, all by halftime. It reports the plays and nothing else. Only two such games were found
// from 2013 to week 15 of 2026 (Eagles in the 2022 season's Super Bowl, Cowboys at Rams), too few for any rate or verdict.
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
// plays: one team's list. isQB: short name -> boolean. Returns {qb, runner} or null.
export function takeover(plays, isQB) {
  const r = plays.filter(p => p.run);
  for (let i = 0; i + 2 < r.length; i++) {
    const [stop, a, b] = [r[i], r[i + 1], r[i + 2]];
    if (!isQB(stop.who) && !stop.td && a.td && b.td && a.who === b.who && isQB(a.who) && b.q <= 2) return { qb: a.who, runner: stop.who };
  }
  return null;
}
const gained = p => (p.td ? 'touchdown' : p.yds === 0 ? 'no gain' : p.yds < 0 ? `lost ${-p.yds}` : `gained ${p.yds}`);
export const playLine = (p, full) => `Q${p.q} ${p.c}: ${p.run ? `${full(p.who)}, ${gained(p)} from the ${p.yl}` : p.text}`;
export function describe(hit, plays, full) { return { title: `${full(hit.qb)} ran in two at the goal line after ${full(hit.runner)} was stopped`, plays: plays.map(p => playLine(p, full)) }; }
