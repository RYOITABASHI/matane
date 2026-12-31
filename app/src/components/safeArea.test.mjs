import assert from 'node:assert/strict';
import test from 'node:test';
import { topInsetPadding } from './safeArea.ts';

test('topInsetPadding preserves base padding and adds the top inset', () => {
  assert.equal(topInsetPadding(24, 12), 36);
  assert.equal(topInsetPadding(0, 16), 16);
  assert.equal(topInsetPadding(-1, 16), 16);
});
