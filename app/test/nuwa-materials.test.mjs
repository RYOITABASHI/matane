import test from 'node:test';
import assert from 'node:assert/strict';
import { extractMaterialText, materialCharacterCount, materialProvenance, replaceMaterial } from '../src/nuwaMaterials.ts';

test('extracts text from JSON, JavaScript, HTML, and CSV social exports', () => {
  assert.equal(extractMaterialText('notes.json', '{"post":"Hello", "items":["world"]}'), 'Hello\nworld');
  assert.match(extractMaterialText('export.js', "const posts = ['first post', \"second post\"];"), /first post\nsecond post/);
  assert.equal(extractMaterialText('export.html', '<article>Hello <b>world</b></article><script>ignored()</script>'), 'Hello world');
  assert.equal(extractMaterialText('posts.csv', 'id,text,likes\n1,"Hello, world",1\n2,Again,2'), 'Hello, world\nAgain');
});

test('keeps unrecognised or malformed source text intact', () => {
  assert.equal(extractMaterialText('notes.md', '# Original\ntext'), '# Original\ntext');
  assert.equal(extractMaterialText('broken.json', '{ no'), '{ no');
});

test('reports material provenance and supports a replaceable item list', () => {
  const first = { id: 'one', name: 'pasted.txt', text: 'alpha', type: 'text/plain', origin: 'pasted_text', created_at: '2026-01-01T00:00:00.000Z' };
  const replacement = { ...first, text: 'beta' };
  const materials = replaceMaterial([first], replacement);
  const provenance = materialProvenance(materials, '2026-01-02T00:00:00.000Z');
  assert.equal(materialCharacterCount(materials), 4);
  assert.deepEqual(provenance, {
    type: 'user-materials', count: 1, characters: 4, created_at: '2026-01-02T00:00:00.000Z',
    items: [{ name: 'pasted.txt', type: 'text/plain', origin: 'pasted_text', characters: 4, created_at: '2026-01-01T00:00:00.000Z' }],
  });
});
