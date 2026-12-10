import test from 'node:test';
import assert from 'node:assert/strict';
import { checkOrder, sanitizeLimits, DEFAULT_LIMITS, sizeForLimit } from '../src/risk.js';
const ok = { exposureUsd: 0, todayPnlUsd: 0, ordersLastHour: 0 };
test('limits block oversize, exposure, daily loss, rate and kill switch', () => {
  assert.equal(checkOrder({ costUsd: 4 }, ok, DEFAULT_LIMITS).ok, true);
  assert.match(checkOrder({ costUsd: 6 }, ok, DEFAULT_LIMITS).reasons[0], /per-order/);
  assert.match(checkOrder({ costUsd: 4 }, { ...ok, exposureUsd: 48 }, DEFAULT_LIMITS).reasons[0], /exposure/);
  assert.match(checkOrder({ costUsd: 4 }, { ...ok, todayPnlUsd: -15 }, DEFAULT_LIMITS).reasons[0], /daily/);
  assert.match(checkOrder({ costUsd: 4 }, { ...ok, ordersLastHour: 30 }, DEFAULT_LIMITS).reasons[0], /orders in the last hour/);
  assert.match(checkOrder({ costUsd: 4 }, ok, { ...DEFAULT_LIMITS, killSwitch: true }).reasons[0], /kill switch/);
});
test('sanitize ignores junk and parses the kill switch', () => {
  const l = sanitizeLimits({ perOrderUsd: '7.5', exposureUsd: -3, killSwitch: 'true', bogus: 1 });
  assert.equal(l.perOrderUsd, 7.5); assert.equal(l.exposureUsd, DEFAULT_LIMITS.exposureUsd); assert.equal(l.killSwitch, true); assert.equal(l.bogus, undefined);
});
test('size for limit', () => { assert.equal(sizeForLimit(0.97, 10, DEFAULT_LIMITS), 5); assert.equal(sizeForLimit(6, 10, DEFAULT_LIMITS), 0); });
