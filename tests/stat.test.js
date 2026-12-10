import test from 'node:test';
import assert from 'node:assert/strict';
import { horizonBucket, calSurface, timeToClose } from '../src/signals/stat.js';
test('horizon buckets', () => { assert.equal(horizonBucket(600), '10m'); assert.equal(horizonBucket(7200), '1h'); assert.equal(horizonBucket(40000), '6h'); assert.equal(horizonBucket(-1), null); });
test('early-close markets use expected expiration', () => {
  assert.equal(timeToClose({ close: 10000, exp: 4000, early: true }, 1000), 3000);
  assert.equal(timeToClose({ close: 10000, exp: 4000, early: false }, 1000), 9000);
});
test('calSurface buys the underpriced side only past the threshold', () => {
  const model = { live_horizons: ['10m', '1h'], global: {}, surface: { Crypto: { '1h': { 16: [0.95, 100] } } } };
  const m = { t: 'T', e: 'E', s: 'S', cat: 'Crypto', yb: 0.81, ya: 0.83, ybs: 50, yas: 50, close: 1000 + 3600, mult: 1 };
  const r = calSurface([m], model, 1000);
  assert.equal(r.length, 1); assert.equal(r[0].legs[0].side, 'yes'); assert.ok(r[0].perContract > 0.1);
  const none = calSurface([{ ...m, ya: 0.94, yb: 0.93 }], model, 1000);
  assert.equal(none.length, 0);
});
