import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstCharacter } from '../src/initials.ts';

test('keeps letters and emoji whole', () => {
  assert.equal(firstCharacter('坂本龍馬'), '坂');
  assert.equal(firstCharacter('  🌸さくら'), '🌸');
  assert.equal(firstCharacter('👍🏽ok'), '👍🏽');
  assert.equal(firstCharacter('👩‍💻エンジニア'), '👩‍💻');
  assert.equal(firstCharacter('❤️好き'), '❤️');
  assert.equal(firstCharacter('🇯🇵日本'), '🇯🇵');
  assert.equal(firstCharacter(''), '?');
});
