import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { lockEvaluationHarness, VALIDATION_HARNESS_VERSION } from '../../src/core/wrappers/validation-harness.js';

it('pins the procedure, holdout, models and ordered candidate inputs before resuming', async () => {
  const root = await mkdtemp(join(tmpdir(), 'validation-harness-'));
  try {
    for (const name of ['SKILL.md', 'casebook.md', 'voice.md']) {
      await writeFile(join(root, name), name);
    }
    const statePath = join(root, 'WRAPPER-STATE.json');
    const options = {
      evaluationDir: root,
      lane: '',
      packet: 'sealed questions',
      procedure: { 'fidelity-scorecard.md': 'rubric' },
      settings: { answerModel: 'specific-model' },
      candidates: [{ id: 'candidate', inputDir: root, statePath }],
    };
    await writeFile(statePath, '{}');
    await expect(lockEvaluationHarness(options)).rejects.toThrow('Legacy validation state');
    await rm(statePath);
    await lockEvaluationHarness(options);
    const manifestPath = join(root, 'HARNESS.json');
    const original = await readFile(manifestPath, 'utf8');
    expect(JSON.parse(original)).toMatchObject({ version: VALIDATION_HARNESS_VERSION });
    await expect(lockEvaluationHarness(options)).resolves.toBeUndefined();
    await expect(lockEvaluationHarness({ ...options, packet: 'changed questions' })).rejects.toThrow('inputs changed');
    await expect(lockEvaluationHarness({
      ...options, procedure: { 'fidelity-scorecard.md': 'changed rubric' },
    })).rejects.toThrow('inputs changed');
    await expect(lockEvaluationHarness({
      ...options, settings: { answerModel: 'changed-model' },
    })).rejects.toThrow('inputs changed');
    await writeFile(join(root, 'SKILL.md'), 'changed runtime');
    await expect(lockEvaluationHarness(options)).rejects.toThrow('inputs changed');
    expect(await readFile(manifestPath, 'utf8')).toBe(original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
