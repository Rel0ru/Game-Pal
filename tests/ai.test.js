import test from 'node:test';
import assert from 'node:assert/strict';
import { clip, parseVerdict } from '../src/ai.js';
test('verdict parsing accepts only known relations', () => {
  assert.equal(parseVerdict('```json\n{"relation":"exclusive","same_underlying":true,"reason":"x"}\n```').relation, 'exclusive');
  assert.equal(parseVerdict('{"relation":"maybe"}'), null);
  assert.equal(parseVerdict('no json here'), null);
});

test('clip strips rules tags, including ones rebuilt from fragments, in linear time', () => {
  assert.equal(clip('a <rules>b</rules> c <RULES id="x">d'), 'a b c d');
  assert.equal(clip('<ru<rules>les>x</ru</rules>les>'), 'x');
  assert.equal(clip(null), '');
  assert.equal(clip('x'.repeat(3000)).length, 2500);
  const t0 = performance.now();
  clip('<rules'.repeat(50000));
  assert.ok(performance.now() - t0 < 500, 'clip on many "<rules" took too long');
});
