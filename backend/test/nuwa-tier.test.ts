import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasResearchCheckpointArtifacts } from '../src/nuwa.js';

function research(routes: number[]): string {
  const out = mkdtempSync(join(tmpdir(), 'nuwa-tier-'));
  const dir = join(out, 'references', 'research');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '00-prior.md'), 'prior');
  writeFileSync(join(dir, 'holdout.md'), 'holdout');
  for (const route of routes) writeFileSync(join(dir, `0${route}-route.md`), '不足');
  return out;
}

describe('Phase 2 checkpoint by tier', () => {
  it('recognises the 快速 tier checkpoint after its three routes (著作・对话・决策)', () => {
    const out = research([1, 2, 5]);
    expect(hasResearchCheckpointArtifacts(out, '快速')).toBe(true);
    expect(hasResearchCheckpointArtifacts(out, '标准')).toBe(false);
  });

  it('requires all six routes in the 标准 and 深度 tiers', () => {
    const out = research([1, 2, 3, 4, 5, 6]);
    expect(hasResearchCheckpointArtifacts(out, '标准')).toBe(true);
    expect(hasResearchCheckpointArtifacts(out, '深度')).toBe(true);
    expect(hasResearchCheckpointArtifacts(research([1, 2, 4, 5]), '标准')).toBe(false);
  });

  it('accepts a 快速 run that researched a route beyond its three', () => {
    expect(hasResearchCheckpointArtifacts(research([1, 2, 4, 5]), '快速')).toBe(true);
    expect(hasResearchCheckpointArtifacts(research([1, 2, 3, 4, 5, 6]), '快速')).toBe(true);
    expect(hasResearchCheckpointArtifacts(research([1, 2]), '快速')).toBe(false);
  });
});
