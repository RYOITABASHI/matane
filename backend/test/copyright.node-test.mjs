import assert from 'node:assert/strict';
import test from 'node:test';
import { hasLongVerbatimOverlap, VERBATIM_COPY_THRESHOLD } from '../src/core/copyright.ts';

const passage = '青い空の向こうへ、観測船はゆっくり進んだ。'.repeat(5);
const exact = passage.slice(0, VERBATIM_COPY_THRESHOLD);

test('checks the inclusive threshold and finds embedded matches in both orders', () => {
  assert.equal(hasLongVerbatimOverlap('前文：' + exact, exact + '後文'), true);
  assert.equal(hasLongVerbatimOverlap(exact + '後文', '前文：' + exact), true);
  assert.equal(hasLongVerbatimOverlap(exact.slice(1), passage), false);
});

test('edited, reordered and whitespace-only passages do not trigger the verbatim guard', () => {
  assert.equal(hasLongVerbatimOverlap(exact, exact.slice(0, 40) + '改行\n' + exact.slice(40)), false);
  assert.equal(hasLongVerbatimOverlap(' '.repeat(80), ' '.repeat(80)), false);
  assert.equal(hasLongVerbatimOverlap('', passage), false);
});

test('counts supplementary Unicode characters once', () => {
  assert.equal(hasLongVerbatimOverlap('🌱'.repeat(79), '🌱'.repeat(80)), false);
  assert.equal(hasLongVerbatimOverlap('🌱'.repeat(80), '🌱'.repeat(81)), true);
});
