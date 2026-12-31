import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phaseLabel, TIER_LABELS, TIERS } from '../src/nuwaLabels.ts';

test('every tier has a Japanese label and every phase name the facade reports is translated', () => {
  assert.deepEqual(TIERS.map(tier => TIER_LABELS[tier].label), ['お試し', 'ふつう', 'じっくり']);
  for (const phase of ['定题', '先验快照', '采集・封存', '采集', '提炼', '成形', '验证']) {
    assert.notEqual(phaseLabel(phase), phase);
  }
  assert.equal(phaseLabel('unknown'), 'unknown');
});
