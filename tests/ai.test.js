import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict } from '../src/ai.js';
test('verdict parsing accepts only known relations', () => {
  assert.equal(parseVerdict('```json\n{"relation":"exclusive","same_underlying":true,"reason":"x"}\n```').relation, 'exclusive');
  assert.equal(parseVerdict('{"relation":"maybe"}'), null);
  assert.equal(parseVerdict('no json here'), null);
});
