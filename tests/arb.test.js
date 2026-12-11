import test from 'node:test';
import assert from 'node:assert/strict';
import { mutexNoBasket, exhaustiveYesBasket, ladderViolations, crossVenue, isCompleteBracketSet, underlyingKey } from '../src/signals/arb.js';
import { kalshiFee, pmFee, roundHalfEvenCents } from '../src/lib/fees.js';

test('fees: Kalshi quadratic rounds up to 1e-4, PM rounds half-even to the cent', () => {
  assert.equal(kalshiFee(0.5, 1), 0.0175);
  assert.equal(kalshiFee(0.5, 10), 0.175);
  assert.equal(kalshiFee(0.05, 1), 0.0034);   // 0.003325 -> 0.0034
  assert.equal(kalshiFee(0.5, 10, 1, true, false), 0);
  assert.equal(roundHalfEvenCents(0.025), 0.02);
  assert.equal(roundHalfEvenCents(0.035), 0.04);
  assert.equal(pmFee(0.5, 1), 0.03);           // 0.11 * .25 = 0.0275 -> 0.03
  assert.equal(pmFee(0.5, 10, 0.0695), 0.17);  // 0.17375 -> 0.17
});

test('mutex NO basket: sum of YES bids above 1 plus fees locks a profit', () => {
  const ms = [{ t: 'A', yb: 0.45, ybs: 100 }, { t: 'B', yb: 0.40, ybs: 100 }, { t: 'C', yb: 0.30, ybs: 100 }];
  const r = mutexNoBasket(ms, { n: 10 });
  assert.ok(r); assert.equal(r.legs.length, 3); assert.equal(r.payoffMin, 20);
  // cost = 10*(0.55+0.60+0.70) + fees; edge = 10*(1.15 - 1) - fees
  const fees = r.legs.reduce((a, l) => a + l.fee, 0);
  assert.ok(Math.abs(r.edge - (1.5 - fees)) < 1e-6);
  assert.equal(mutexNoBasket([{ t: 'A', yb: 0.5 }, { t: 'B', yb: 0.45 }], { n: 10 }), null);
});

test('mutex NO basket shrinks to available depth', () => {
  const r = mutexNoBasket([{ t: 'A', yb: 0.6, ybs: 3 }, { t: 'B', yb: 0.6, ybs: 100 }], { n: 10 });
  assert.equal(r.size, 3);
});

test('exhaustive YES basket', () => {
  assert.ok(exhaustiveYesBasket([{ t: 'A', ya: 0.40 }, { t: 'B', ya: 0.50 }], { n: 10 }));
  assert.equal(exhaustiveYesBasket([{ t: 'A', ya: 0.50 }, { t: 'B', ya: 0.50 }], { n: 10 }), null);
});

test('ladder violation on above-X strikes', () => {
  const ms = [
    { t: 'X50', st: 'greater', fl: 50, yb: 0.58, ya: 0.60, ybs: 50, yas: 50 },
    { t: 'X55', st: 'greater', fl: 55, yb: 0.66, ya: 0.70, ybs: 50, yas: 50 },   // priced above X50: violation
    { t: 'X60', st: 'greater', fl: 60, yb: 0.30, ya: 0.32, ybs: 50, yas: 50 },
  ];
  const v = ladderViolations(ms, { n: 10 });
  assert.equal(v.length, 1);
  assert.deepEqual(v[0].legs.map(l => [l.market, l.side]), [['X50', 'yes'], ['X55', 'no']]);
  assert.ok(v[0].edge > 0);
});

test('ladder: different underlyings in one event are separate ladders', () => {
  const ms = [
    { t: 'KXNCAAMBSPREAD-26DEC09WVUPITT-PITT3', st: 'greater', fl: 3.5, yb: 0.0, ya: 0.01, yas: 50 },
    { t: 'KXNCAAMBSPREAD-26DEC09WVUPITT-WVU4', st: 'greater', fl: 4.5, yb: 0.96, ya: 0.97, ybs: 50 },
  ];
  assert.equal(ladderViolations(ms, { n: 10 }).length, 0);
});

test('ladder: different players (same numeric suffix shape) are separate ladders', () => {
  const ms = [{ t: 'E-20', u: '|p=a|a: +', st: 'greater', fl: 19.5, yb: 0, ya: 0.07, yas: 50 }, { t: 'E-25', u: '|p=b|b: +', st: 'greater', fl: 24.5, yb: 0.81, ya: 0.83, ybs: 50 }];
  assert.equal(ladderViolations(ms, { n: 10 }).length, 0);
});

test('ladder violation on below-X strikes', () => {
  const ms = [{ t: 'B50', st: 'less', cap: 50, yb: 0.50, ya: 0.52 }, { t: 'B55', st: 'less', cap: 55, yb: 0.40, ya: 0.42 }];
  const v = ladderViolations(ms, { n: 10 });
  assert.equal(v.length, 1);
  assert.deepEqual(v[0].legs.map(l => [l.market, l.side]), [['B55', 'yes'], ['B50', 'no']]);
});

test('cross venue picks the profitable direction', () => {
  const r = crossVenue({ t: 'K', yb: 0.40, ya: 0.42, ybs: 100, yas: 100 }, { slug: 'P', bid: 0.55, ask: 0.57, bs: 100, as: 100 }, { n: 10 });
  assert.equal(r.length, 1); assert.equal(r[0].dir, 'k_yes_pm_no');
  assert.equal(crossVenue({ t: 'K', yb: 0.50, ya: 0.52 }, { slug: 'P', bid: 0.50, ask: 0.52 }).length, 0);
});

test('exact-value markets mislabeled as "less" are not thresholds', () => {
  const ms = [{ t: 'S-5.0', st: 'less', fl: 5, cap: 5, yb: 0.67, ya: 0.72, ybs: 19, yas: 195 }, { t: 'S-6.0', st: 'less', fl: 6, cap: 6, yb: 0.01, ya: 0.02, ybs: 1, yas: 252 }];
  assert.equal(ladderViolations(ms, { n: 10 }).length, 0);
});

test('integer partition with exact values and tails is complete', () => {
  const ms = [{ st: 'less', cap: 2 }, ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ st: 'exact', fl: n, cap: n })), { st: 'greater', fl: 9 }];
  assert.equal(isCompleteBracketSet(ms), true);
  const gap = ms.filter(m => m.fl !== 5);           // drop "exactly 5": no longer a partition
  assert.equal(isCompleteBracketSet(gap), false);
});

test('complete bracket set detection', () => {
  const ms = [{ st: 'less', cap: 70 }, { st: 'between', fl: 71, cap: 72 }, { st: 'between', fl: 73, cap: 74 }, { st: 'greater', fl: 75 }];
  assert.equal(isCompleteBracketSet(ms), true);
  assert.equal(isCompleteBracketSet(ms.slice(0, 3)), false);
});

test('underlyingKey drops the trailing number of the last ticker segment, in linear time', () => {
  assert.equal(underlyingKey('KXBTC-25DEC31-T100000.5'), 'T');
  assert.equal(underlyingKey('KXHIGHNY-25JUL04-B85.5'), 'B');
  assert.equal(underlyingKey('KXNBA-25-LAL'), 'LAL');
  assert.equal(underlyingKey('123.45'), '');
  assert.equal(underlyingKey(undefined), '');
  const t0 = performance.now();
  underlyingKey('.'.repeat(200000) + 'x');
  assert.ok(performance.now() - t0 < 200, 'underlyingKey on many dots took too long');
});
