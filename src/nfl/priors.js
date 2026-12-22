// Player expectations built nightly by research/priors.py: {players: {"DAL|dakprescott": [pos, ...values]}, cols, base}.
export const nameKey = s => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/-/g, ' ').replace(/[^a-z ]/g, '').trim().replace(/\s+(jr|sr|ii|iii|iv|v)$/, '').replace(/ /g, '');
export class Priors {
  constructor(j) { this.built = j.built; this.cols = j.cols; this.players = j.players; this.base = j.base; }
  // Unknown players (a debut) get the average for a receiver-type bench player; pos 4 = other
  get(pk) { const v = this.players[pk]; const row = v || [4, ...this.base[4]]; const o = { pos: row[0], known: !!v }; this.cols.forEach((c, i) => { o[c] = row[i + 1]; }); return o; }
}
