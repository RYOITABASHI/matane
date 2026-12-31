import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SUPPORT_LINES, suggestsCrisis, telUrl } from '../src/crisisSupport.ts';

test('notices messages that suggest self-harm or suicidal thoughts', () => {
  for (const text of ['もう死にたい', '消えたいって思う', '生きてる意味がないよ', 'リスカしちゃった', 'ＯＤした']) {
    assert.equal(suggestsCrisis(text), true, text);
  }
});

test('leaves ordinary conversation alone', () => {
  for (const text of ['龍馬さん、船の話を聞かせて', '今日は疲れた', '死ぬほど笑った']) {
    assert.equal(suggestsCrisis(text), false, text);
  }
});

test('support lines dial without hyphens', () => {
  assert.equal(telUrl(SUPPORT_LINES[0]), 'tel:0120279338');
  assert.ok(SUPPORT_LINES.every(line => /^0\d{3}-\d{2,3}-\d{3}$/.test(line.tel)));
});
