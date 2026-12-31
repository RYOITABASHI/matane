import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendFeedback, correctionDir, deletePersonaCorrectionData, extractQuotes, groundQuotes, normalizeQuote, renderFeedbackSources, saveCorrectionData } from '../../src/core/wrappers/index.js';
import { runPersistedSteps, step, WrapperCheckpointError } from '../../src/core/wrappers/state-machine.js';
import type { WrapperState } from '../../src/core/wrappers/types.js';

async function temp() { return mkdtemp(join(tmpdir(), 'nuwa-wrapper-')); }
describe('Nuwa wrappers', () => {
  it('normalizes quotes and extracts paired and block quotes', () => {
    expect(normalizeQuote('Ａ  B\nＣ')).toBe('A B C');
    expect(extractQuotes('> A sufficiently long block quote here\n「一段足够长的原文引用」', 'SKILL.md', 5)).toHaveLength(2);
  });
  it('grounds exact, near, and unsupported quotes without editing outputs', async () => {
    const root = await temp(); const out = join(root, 'out'); const sources = join(root, 'sources'); await mkdir(join(out, 'references'), { recursive: true }); await mkdir(sources);
    await writeFile(join(out, 'SKILL.md'), '「This exact source sentence is long」\n「This sentence is near enough for matching」\n「No source supports this claim」');
    await writeFile(join(sources, 'a.md'), 'This exact source sentence is long. This sentence is near enough for matcing.');
    const report = await groundQuotes({ outDir: out, sourcesDir: sources, minLength: 8, threshold: .8 });
    expect(report.grounded).toBe(1); expect(report.nearMatch).toBeGreaterThanOrEqual(1); expect(report.ungrounded).toBe(1); expect(await readFile(join(out, 'SKILL.md'), 'utf8')).toContain('No source supports'); await rm(root, { recursive: true, force: true });
  });
  it('persists feedback as numbered criticism material and deletes correction data', async () => {
    const root = await temp(); const persona = join(root, 'persona'); const sources = join(root, 'sources'); await appendFeedback(persona, { targetExcerpt: 'model', comment: '違和感' }); await appendFeedback(persona, { targetExcerpt: 'voice', comment: 'too certain' });
    const paths = await renderFeedbackSources(persona, sources); expect(paths.map(p => p.split(/[\\/]/).pop())).toEqual(['user-feedback-001.md', 'user-feedback-002.md']); expect(await readFile(paths[0], 'utf8')).toContain('User criticism');
    await saveCorrectionData(root, 'p', { feedbackJsonl: 'x\n' }); expect(await readFile(join(correctionDir(root, 'p'), 'feedback.jsonl'), 'utf8')).toBe('x\n'); await deletePersonaCorrectionData(root, 'p'); await expect(readFile(join(root, 'personas', 'p', 'correction-data', 'feedback.jsonl'))).rejects.toThrow(); await rm(root, { recursive: true, force: true });
  });
  it('stops after two failures and resumes completed steps', async () => {
    const root = await temp(); const state: WrapperState = { version: 1, target: 'x', focus: 'x', tier: 'x', sourcesDir: root, outDir: root, steps: [step('a'), step('b')] }; let calls = 0;
    const run = () => runPersistedSteps(join(root, 'state.json'), state, { a: async () => { calls++; throw new Error('bad'); }, b: async () => 'b' });
    await run(); expect(state.steps[0].attempts).toBe(1); expect(state.stopped).toBeUndefined(); await run(); expect(state.steps[0].attempts).toBe(2); expect(state.stopped?.stepId).toBe('a'); expect(calls).toBe(2); await rm(root, { recursive: true, force: true });
  });
  it('persists an intentional Phase 2 checkpoint and resumes it after a facade restart', async () => {
    const root = await temp();
    const path = join(root, 'WRAPPER-STATE.json');
    const state: WrapperState = { version: 1, target: 'x', focus: 'x', tier: 'x', sourcesDir: root, outDir: root, steps: [step('skill:claude'), step('compare')] };
    let attempts = 0;
    await runPersistedSteps(path, state, {
      'skill:claude': async () => {
        attempts += 1;
        throw new WrapperCheckpointError('推翻: A\n新增: B');
      },
      compare: async () => 'compare.json',
    });
    expect(state.steps[0]).toMatchObject({ status: 'checkpoint', attempts: 0 });
    expect(state.checkpoint).toEqual({ stepId: 'skill:claude', summary: '推翻: A\n新增: B' });
    expect(state.steps[1]?.status).toBe('pending');

    const restarted = JSON.parse(await readFile(path, 'utf8')) as WrapperState;
    await runPersistedSteps(path, restarted, {
      'skill:claude': async () => {
        attempts += 1;
        return 'claude';
      },
      compare: async () => 'compare.json',
    });
    expect(attempts).toBe(2);
    expect(restarted.steps.map(item => item.status)).toEqual(['completed', 'completed']);
    expect(restarted.checkpoint).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });
});
