import test from 'node:test';
import assert from 'node:assert/strict';
import { mutexNoBasket, exhaustiveYesBasket, ladderViolations, crossVenue, isCompleteBracketSet } from '../src/signals/arb.js';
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

test('complete bracket set detection', () => {
  const ms = [{ st: 'less', cap: 70 }, { st: 'between', fl: 71, cap: 72 }, { st: 'between', fl: 73, cap: 74 }, { st: 'greater', fl: 75 }];
  assert.equal(isCompleteBracketSet(ms), true);
  assert.equal(isCompleteBracketSet(ms.slice(0, 3)), false);
});
