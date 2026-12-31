import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dateLabel, threadItems } from '../src/chatThread.ts';

const now = new Date(2026, 11, 30, 18, 0);
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).toISOString();

test('inserts a date pill when the day changes and groups consecutive messages', () => {
  const items = threadItems([
    { id: 'a', who: 'persona', at: at(29, 10) },
    { id: 'b', who: 'persona', at: at(29, 10, 1) },
    { id: 'c', who: 'me', at: at(29, 10, 2) },
    { id: 'd', who: 'persona', at: at(30, 9) },
    { id: 'e', who: 'system', at: at(30, 9, 1) },
    { id: 'f', who: 'persona', at: at(30, 9, 2) },
  ], now);
  assert.deepEqual(items.map(item => item.kind === 'date' ? item.label : `${item.key}${item.first ? '*' : ''}`),
    ['昨日', 'a*', 'b', 'c*', '今日', 'd*', 'e*', 'f*']);
});

test('a group speaker change starts a new run', () => {
  const items = threadItems([
    { id: 'a', who: 'persona', speaker: 's1', at: at(30, 9) },
    { id: 'b', who: 'persona', speaker: 's2', at: at(30, 9, 1) },
    { id: 'c', who: 'persona', speaker: 's2', at: at(30, 9, 2) },
  ], now);
  assert.deepEqual(items.filter(item => item.kind === 'message').map(item => item.first), [true, true, false]);
});

test('date labels', () => {
  assert.equal(dateLabel(new Date(2026, 11, 28), now), '12/28(月)');
  assert.equal(dateLabel(new Date(2025, 11, 28), now), '2025/12/28(日)');
});
