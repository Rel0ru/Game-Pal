// Player expectations built nightly by research/priors.py: {players: {"DAL|dakprescott": [pos, ...values]}, cols, base}.
const SUFFIX = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);
export function nameKey(s) {
  const w = String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/-/g, ' ').replace(/[^a-z ]/g, '').split(' ').filter(Boolean);
  if (w.length > 1 && SUFFIX.has(w[w.length - 1])) w.pop(); return w.join('');
}
// Play text says "D.Prescott", "Bi.Robinson" or "C.Rodriguez" (for a Jr.); sometimes the full name. full: box-score name.
export function sameName(short, full) {
  const m = /^([A-Z][A-Za-z]*)\.\s?(.+)$/.exec(short), [first, ...rest] = String(full).split(' ');
  return m ? first.toLowerCase().startsWith(m[1].toLowerCase()) && nameKey('x ' + m[2]) === nameKey('x ' + rest.join(' ')) : nameKey(short) === nameKey(full);
}
export class Priors {
  constructor(j) { this.built = j.built; this.cols = j.cols; this.players = j.players; this.base = j.base; this.habit = j.habit || {}; }
  // Unknown players (a debut) get the average for a receiver-type bench player; pos 4 = other
  get(pk) { const v = this.players[pk]; const row = v || [4, ...this.base[4]]; const o = { pos: row[0], known: !!v }; this.cols.forEach((c, i) => { o[c] = row[i + 1]; }); return o; }
}
