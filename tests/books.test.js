import test from 'node:test';
import assert from 'node:assert/strict';
import { kalshiBook, walk } from '../src/lib/books.js';
test('kalshi book: asks are derived from the opposite bids', () => {
  const b = kalshiBook({ orderbook_fp: { no_dollars: [['0.34', '10'], ['0.38', '5']], yes_dollars: [['0.54', '7'], ['0.58', '2']] } });
  assert.deepEqual(b.yesAsks[0], [0.62, 5]);
  assert.deepEqual(b.noAsks[0], [0.42, 2]);
});
test('walk fills within the limit only', () => {
  const r = walk([[0.62, 5], [0.63, 10], [0.70, 100]], 12, 0.65);
  assert.equal(r.qty, 12); assert.ok(Math.abs(r.avg - (5 * 0.62 + 7 * 0.63) / 12) < 1e-9);
  assert.equal(walk([[0.70, 5]], 5, 0.65).qty, 0);
});
