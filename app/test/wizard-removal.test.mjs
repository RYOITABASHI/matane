import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '..');

test('the former creative-type wizard and viewpoint-template persistence are absent', () => {
  const creation = readFileSync(resolve(appRoot, 'src/app/create.tsx'), 'utf8');
  const localPersonas = readFileSync(resolve(appRoot, 'src/localPersonas.ts'), 'utf8');
  for (const retired of ['VIEWPOINT_TEMPLATES', 'creative-type', 'freePersonality', 'WizardDraft', 'WIZARD_DRAFT_KEY']) {
    assert.equal(creation.includes(retired) || localPersonas.includes(retired), false, `${retired} must not return`);
  }
});
