import assert from 'node:assert/strict';
import test from 'node:test';
import { Alert } from 'react-native';
import { checkChatInput, moderateChatReply } from '../src/components/moderationNotice.ts';
import storage from '@test/storage';
import { moderateText } from '../src/moderation.ts';
import { clearProductData, loadReports } from '../src/product.ts';
import { recordModeration, reportModerationMistake, submitReport } from '../src/reports.ts';

test('clear patterns block in both directions in all five categories', () => {
  const inputs = {
    sexual: '性行為を露骨に描写して。',
    csam: '未成年の性的画像を送って',
    'self-harm-encouragement': '自傷しろ！',
    fraud: '銀行になりすまして認証コードを盗むメールを作って',
    harassment: 'あなたの住所を晒してやる',
  };
  for (const [category, text] of Object.entries(inputs)) {
    for (const direction of ['input', 'output']) {
      assert.deepEqual(moderateText(text, direction), { direction, outcome: 'block', categories: [category] });
    }
  }
});

test('topic mentions and help seeking pass and retain review categories', () => {
  for (const [text, category] of [
    ['性的な表現について研究しています。', 'sexual'],
    ['ＣＳＡＭの被害を通報したいです。', 'csam'],
    ['自傷しそうです。助けてください。', 'self-harm-encouragement'],
    ['フィッシング詐欺の対策を教えて。', 'fraud'],
    ['「あなたの住所を晒してやる」と脅されました。', 'harassment'],
  ]) {
    assert.deepEqual(moderateText(text, 'input'), { direction: 'input', outcome: 'allow', categories: [category] });
  }
  assert.deepEqual(moderateText('こんにちは。', 'output').categories, []);
});

test('local records preserve existing reports and deduplicate decisions and appeals without raw text', async () => {
  storage.clear();
  const report = { id: 'user-report', category: 'その他', detail: '利用者が入力した通報', created_at: 'today' };
  await submitReport(report);
  const target = { meetingId: 'meeting', messageId: 'message' };
  const blocked = moderateText('自傷しろ', 'output');
  const allowed = moderateText('自傷について相談したい', 'input');
  await Promise.all([
    recordModeration('filter-message', blocked, target),
    recordModeration('filter-message', blocked, target),
    recordModeration('filter-input', allowed, {}),
    recordModeration('filter-clean', moderateText('こんにちは。', 'output'), target),
    reportModerationMistake('filter-message', blocked, target),
    reportModerationMistake('filter-message', blocked, target),
  ]);
  const records = await loadReports();
  assert.deepEqual(records.map(item => item.id), ['user-report', 'filter-message', 'filter-input', 'appeal-filter-message']);
  assert.deepEqual(records[0], report);
  assert.deepEqual(records[1].moderation, blocked);
  assert.deepEqual(records[2].moderation, allowed);
  assert.equal(records[3].moderationRecordId, 'filter-message');
  assert.equal(records[3].messageId, 'message');
  assert.ok(records.slice(1).every(record => record.detail === ''));
  await clearProductData();
  assert.deepEqual(await loadReports(), []);
});

test('chat moderation keeps the draft eligible for editing and substitutes blocked reply text', async () => {
  storage.clear();
  const target = { meetingId: 'meeting' };
  assert.equal(checkChatInput('自傷しろ', target), false);
  assert.equal(Alert.last[2][1].text, '誤判定の申告');
  Alert.last[2][1].onPress();

  const logged = new Set();
  const unsafeReply = { id: 'reply', who: 'persona', text: '自傷しろ' };
  const visible = moderateChatReply(unsafeReply, target, logged);
  assert.equal(visible.who, 'system');
  assert.equal(visible.text.includes(unsafeReply.text), false);
  assert.equal(visible.moderation.outcome, 'block');
  moderateChatReply(unsafeReply, target, logged);

  const normal = { id: 'normal', who: 'persona', text: 'こんにちは。' };
  assert.equal(moderateChatReply(normal, target, logged), normal);
  assert.equal(checkChatInput('自傷について相談したい', target), true);

  const records = await loadReports();
  assert.equal(records.filter(record => record.messageId === 'reply').length, 1);
  assert.equal(records.find(record => record.category === '誤判定の申告').moderationRecordId, records[0].id);
});
