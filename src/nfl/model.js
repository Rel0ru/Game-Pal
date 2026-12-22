// The in-game model: gradient-boosted trees trained by research/train.py and packed by research/export.py.
// predict() returns P(final stat clears the line | what the box score shows now).
const sigmoid = z => 1 / (1 + Math.exp(-z));
export const logit = p => { const q = Math.min(0.9999, Math.max(0.0001, p)); return Math.log(q / (1 - q)); };
const clipLogit = p => { const q = Math.min(0.995, Math.max(0.005, p)); return Math.log(q / (1 - q)); };

export const compile = trees => trees.map(([F, T, L, R, V]) => ({ F: Uint8Array.from(F), T: Float32Array.from(T), L: Int16Array.from(L), R: Int16Array.from(R), V: Float32Array.from(V) }));
export function sum(trees, x) {
  let z = 0;
  for (const t of trees) {
    if (!t.F.length) { z += t.V[0]; continue; }
    let i = 0; while (i >= 0) i = x[t.F[i]] <= t.T[i] ? t.L[i] : t.R[i];
    z += t.V[~i];
  }
  return z;
}

export class Model {
  constructor(json) {
    this.version = json.version; this.blend = json.blend; this.rgrid = json.rgrid; this.m = {};
    for (const [k, m] of Object.entries(json.models)) {
      this.m[k] = { features: m.features, scale: new Set(m.scale), cur: m.cur,
        trees: compile(m.trees) };
    }
  }
  // x: feature values in the model's own order
  raw(kind, x) { return sigmoid(sum(this.m[kind].trees, x)); }
  // row: named features; r scales the player's expected-volume features (the pregame anchor)
  predict(kind, row, need, r = 1) {
    const m = this.m[kind], x = new Float32Array(m.features.length);
    for (let i = 0; i < x.length; i++) {
      const f = m.features[i]; const v = f === 'need' ? need : row[f];
      if (v === undefined || v === null || Number.isNaN(v)) throw new Error(`model ${kind}: missing feature ${f}`);
      x[i] = m.scale.has(f) ? v * r : v;
    }
    return this.raw(kind, x);
  }
  current(kind, row) { return this.m[kind].cur.reduce((a, c) => a + row[c], 0); }

  // The factor on a player's expected volume that makes the kickoff model agree with Kalshi's pregame ladder.
  // ladder: [{line, mid}]; row: the player's kickoff features. Same search as research/backtest.py anchor().
  anchor(kind, row, ladder) {
    if (!ladder.length) return null;
    let best = null, bestE = Infinity;
    for (const r of this.rgrid) {
      let e = 0.02 * Math.log(r) ** 2;
      for (const { line, mid } of ladder) e += mid * (1 - mid) * (clipLogit(this.predict(kind, row, line, r)) - clipLogit(mid)) ** 2;
      if (e < bestE) { bestE = e; best = r; }
    }
    return best;
  }
}
