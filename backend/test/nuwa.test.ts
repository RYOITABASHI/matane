import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapNuwaOutput, phaseOfDraft, placeMaterials, recordFailure, type NuwaDraftState } from '../src/nuwa.js';

describe('bundled huashu-nuwa', () => {
  it('places materials, detects phases, and maps outputs', () => {
    const out = mkdtempSync(join(tmpdir(), 'nuwa-')); placeMaterials(out, [{ name: 'a.md', text: 'hello' }]);
    expect(readFileSync(join(out, 'references/sources/a.md'), 'utf8')).toBe('hello'); expect(phaseOfDraft(out)).toBe('定题');
    mkdirSync(join(out, 'references/research'), { recursive: true });
    writeFileSync(join(out, 'references/research/00-prior.md'), 'prior'); expect(phaseOfDraft(out)).toBe('先验快照');
    writeFileSync(join(out, 'SKILL.md'), 'skill'); writeFileSync(join(out, 'FIDELITY.md'), 'blind spot');
    expect(mapNuwaOutput(out, { name: 'A', focus: '', tier: '标准' }).personality).toBe('skill');
  });
  it('stops after the second failure of the same phase', () => {
    const state: NuwaDraftState = { id: 'x', target: { name: 'A', focus: '', tier: '标准' }, phase: '提炼', failures: {} };
    expect(recordFailure(state, '提炼', 'one').stopped).toBeUndefined(); expect(recordFailure(recordFailure(state, '提炼', 'one'), '提炼', 'two').stopped).toContain('提炼');
  });
  it('keeps casebook and voice separate and only publishes declared fidelity profile sections', () => {
    const out = mkdtempSync(join(tmpdir(), 'nuwa-output-'));
    mkdirSync(join(out, 'references'), { recursive: true });
    writeFileSync(join(out, 'SKILL.md'), 'core');
    writeFileSync(join(out, 'references', 'casebook.md'), 'case cards');
    writeFileSync(join(out, 'references', 'voice.md'), 'voice samples');
    writeFileSync(join(out, 'FIDELITY.md'), '# 验证结果\npass\n# 盲点・限界\nlimited source set\n# 内部日志\nkeep private');
    const mapped = mapNuwaOutput(out, { name: 'A', focus: '', tier: '標準' });
    expect(mapped).toMatchObject({ personality: 'core', casebook: 'case cards', voice: 'voice samples' });
    expect(mapped.blind_spots).toContain('limited source set');
    expect(mapped.blind_spots).not.toContain('内部日志');
    expect(mapped.validation).toContain('pass');
  });
});
