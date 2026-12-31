import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanReplyText, stripReplyHeading } from '../src/replyText.ts';

test('keeps a source link label and drops the internal path', () => {
  assert.equal(
    cleanReplyText('分かりません。[慶応二年二月の確認書](references/sources/02-書簡.txt#L405)\n\n次に'),
    '分かりません。（慶応二年二月の確認書）\n\n次に',
  );
});

test('drops bare internal source paths, with or without brackets', () => {
  assert.equal(cleanReplyText('こう書いた（references/sources/01-船中八策.txt#L3-L9）。'), 'こう書いた。');
  assert.equal(cleanReplyText('出典 `references/research/05-decisions.md` を見よ'), '出典 を見よ');
  assert.equal(cleanReplyText('根拠: references/sources/03-和歌.txt#L12'), '根拠:');
});

test('leaves ordinary text alone and keeps a web link as label and URL', () => {
  assert.equal(cleanReplyText('船は[ここ](https://example.org)にある。references という語は残る。'),
    '船はここ（https://example.org）にある。references という語は残る。');
});

test('with source display off, drops the citation too', () => {
  assert.equal(
    cleanReplyText('分かりません。[慶応二年二月の確認書](references/sources/02-書簡.txt#L405)\n\n次に', false),
    '分かりません。\n\n次に',
  );
  assert.equal(cleanReplyText('根拠は [書簡](references/sources/02.txt#L1) にある', false), '根拠は にある');
});

test('stripReplyHeading drops only the AI heading', () => {
  assert.equal(stripReplyHeading('龍馬（AI生成）\n\n本文', '龍馬'), '本文');
  assert.equal(stripReplyHeading('そのまま'), 'そのまま');
});

test('bubbles show plain conversation: no Markdown, code or commands; emoji stay', () => {
  assert.equal(cleanReplyText('まず**決まったこと**を書きます。'), 'まず決まったことを書きます。');
  assert.equal(cleanReplyText('## 考え\n- 一つ目\n- 二つ目\n> 引用\n---\n以上'), '考え\n・一つ目\n・二つ目\n引用\n\n以上');
  assert.equal(cleanReplyText('見ます。\n```bash\nrg -n 船 references/\n```\nそうだね🙂'), '見ます。\nそうだね🙂');
  assert.equal(cleanReplyText('$ cat SKILL.md\nこんにちは😊'), 'こんにちは😊');
  assert.equal(cleanReplyText('`船中八策`の話。[記事](https://example.org/a)も'), '船中八策の話。記事（https://example.org/a）も');
  assert.equal(cleanReplyText('2*3*4 と *強調* と 👍🏽'), '2*3*4 と 強調 と 👍🏽');
});
