// The live runner must give the same probabilities as the research code that was tested against real prices.
import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';
import { Model } from '../src/nfl/model.js'; import { Priors, nameKey } from '../src/nfl/priors.js'; import { buildState } from '../src/nfl/state.js';
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url))), model = new Model(read('../public/model/nfl_v1.json'));
test('trees: every model matches LightGBM', () => { for (const c of read('./fixtures/model_cases.json')) assert.ok(Math.abs(model.raw(c.kind, Float32Array.from(c.x)) - c.p) < 2e-4, `${c.kind}: ${model.raw(c.kind, Float32Array.from(c.x))} vs ${c.p}`); });
test('Dallas at Rams, play by play: features and probabilities match research', () => {
  const F = read('./fixtures/game.json'), players = Object.fromEntries(Object.entries(F.names).map(([id, [n, tm]]) => [`${tm}|${nameKey(n)}`, F.priors[id]])), pri = new Priors({ built: 'test', cols: F.cols, players, base: {} }), trk = {}; let n = 0, sinceOff = 0, worst = 0;
  for (const p of F.plays) {
    const box = {}; for (const [id, v] of Object.entries(p.box)) { const o = { espn: id, name: F.names[id][0], team: F.names[id][1], sk: 0, xtd: 0 }; F.stats.forEach((s, i) => { o[s] = v[i]; }); box[id] = o; }
    // sacks are the only team plays not in the counters: give each quarterback his team's difference
    for (const tm of [F.home, F.away]) { const mine = Object.values(box).filter(o => o.team === tm), have = mine.reduce((a, o) => a + o.car + o.patt, 0), q = mine.find(o => o.patt); if (q) q.sk = Math.max(0, p.tplays[tm] - have); }
    const S = buildState({ state: 'in', half: false, period: 4 - Math.floor((p.t - 1e-9) / 900), clock: p.t % 900 || (p.t ? 900 : 0), home: F.home, away: F.away, hs: p.hs, as: p.as, ball: p.ball, yl: p.yl, down: p.down, togo: p.togo, players: box }, F, pri, trk);
    assert.equal(S.t, p.t);
    for (const [id, want] of Object.entries(p.want)) {
      const r = S.rows.get(`${F.names[id][1]}|${nameKey(F.names[id][0])}`); assert.ok(r, F.names[id][0]); if (p.hurt.includes(id)) r.hurt = 1;
      if (Math.abs(r.since - p.since[id]) > 1) sinceOff++;
      F.kinds.forEach((k, i) => { const e = Math.abs(model.predict(k, r, F.need[k]) - want[i]); worst = Math.max(worst, e); n++; assert.ok(e < 0.06, `${F.names[id][0]} ${k} t=${p.t}: off by ${e.toFixed(3)}`); });
    }
  }
  assert.ok(n > 5000, `${n} comparisons`); assert.ok(sinceOff / (n / 4) < 0.05, `since differs in ${sinceOff} of ${n / 4}`); console.log(`${n} probabilities compared, largest difference ${worst.toFixed(4)}`);
});
