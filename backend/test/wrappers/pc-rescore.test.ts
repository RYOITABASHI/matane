import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateNuwaCandidates,
  rescoreNuwaCandidates,
  type WrapperModelInvoker,
} from '../../src/core/wrappers/index.js';
import { completeValidationAnswer, validationPacket, writeAnswerProvenance } from './validation-fixture.js';

async function temporaryDirectory(): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises');
  return mkdtemp(join(tmpdir(), 'nuwa-pc-rescore-'));
}

async function fixture(root: string): Promise<{ candidate: string; materials: string; evaluation: string; nuwa: string }> {
  const candidate = join(root, 'candidate');
  const materials = join(root, 'materials');
  const evaluation = join(root, 'evaluation');
  const nuwa = join(root, 'nuwa');
  await Promise.all([mkdir(join(candidate, 'references'), { recursive: true }), mkdir(materials, { recursive: true })]);
  await Promise.all([
    writeFile(join(candidate, 'SKILL.md'), '# Runtime skill\n', 'utf8'),
    writeFile(join(candidate, 'references', 'casebook.md'), '# Casebook\n', 'utf8'),
    writeFile(join(candidate, 'references', 'voice.md'), '# Voice\n', 'utf8'),
    writeFile(join(materials, 'evidence.md'), 'Evidence.\n', 'utf8'),
  ]);
  await mkdir(join(nuwa, 'references'), { recursive: true });
  await Promise.all([
    writeFile(join(nuwa, 'references', 'validation-playbook.md'), '# Playbook\n', 'utf8'),
    writeFile(join(nuwa, 'references', 'fidelity-scorecard.md'), '# Scorecard\n', 'utf8'),
  ]);
  return { candidate, materials, evaluation, nuwa };
}

function invoker(calls: Array<{ provider: string; prompt: string; outputPath: string }>, failures: { reports: number } = { reports: 0 }): WrapperModelInvoker {
  return {
    async invoke(request) {
      calls.push(request);
      const name = request.outputPath.split(/[\\/]/u).at(-1);
      await mkdir(join(request.outputPath, '..'), { recursive: true });
      if (name === 'FIDELITY.md' && failures.reports > 0) {
        failures.reports -= 1;
        await writeFile(request.outputPath, 'not a standalone score\n', 'utf8');
        return;
      }
      const content = name === 'SHARED-HOLDOUT.md' ? validationPacket :
        name === 'answers-a.md' ? completeValidationAnswer('Skill answer') :
          name === 'answers-b.md' ? completeValidationAnswer('Bare answer') :
            name === 'FIDELITY.md' ? '**总分：72/100 · 等级B**\n' : 'blind review\n';
      await writeFile(request.outputPath, content, 'utf8');
      await writeAnswerProvenance(request, content, calls.length);
    },
  };
}

async function fileSnapshot(directory: string, prefix = ''): Promise<Array<[string, string]>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const snapshot: Array<[string, string]> = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) snapshot.push(...await fileSnapshot(path, relative));
    else if (entry.isFile()) snapshot.push([relative, (await readFile(path)).toString('base64')]);
  }
  return snapshot;
}

async function sourceRun(root: string, calls: Array<{ provider: string; prompt: string; outputPath: string }>) {
  const paths = await fixture(root);
  await evaluateNuwaCandidates({
    target: 'Ada', materialsDir: paths.materials, evaluationDir: paths.evaluation,
    candidates: [{ id: 'candidate', outDir: paths.candidate, writeFidelityToCandidate: false }],
    invoker: invoker(calls), questionProvider: 'claude', answerProvider: 'codex', scorerProvider: 'codex', nuwaDir: paths.nuwa,
  });
  return paths;
}

describe('Nuwa validation re-scoring', () => {
  it('rejects reused answers whose current bytes do not match their recorded session', async () => {
    const root = await temporaryDirectory();
    try {
      const paths = await sourceRun(root, []);
      const bare = join(paths.evaluation, 'candidate', 'bare-arm', 'answers-b.md');
      await writeFile(bare, completeValidationAnswer('Replaced answer'), 'utf8');
      const calls: Array<{ provider: string; prompt: string; outputPath: string }> = [];
      await expect(rescoreNuwaCandidates({
        target: 'Ada', sourceEvaluationDir: paths.evaluation, evaluationDir: paths.evaluation,
        candidates: [{ id: 'candidate' }], invoker: invoker(calls), scorerProvider: 'claude', nuwaDir: paths.nuwa,
      })).rejects.toThrow('Missing or ambiguous model provenance for bare-arm');
      expect(calls).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('copies the completed arms without regenerating answers and reuses the exact normal scorer prompts', async () => {
    const root = await temporaryDirectory();
    const calls: Array<{ provider: string; prompt: string; outputPath: string }> = [];
    const paths = await sourceRun(root, calls);
    const source = join(paths.evaluation, 'candidate');
    const before = await Promise.all([
      readFile(join(source, 'skill-arm', 'answers-a.md')),
      readFile(join(source, 'bare-arm', 'answers-b.md')),
      readFile(join(source, 'skill-arm', 'SKILL.md')),
      readFile(join(source, 'skill-arm', 'references', 'casebook.md')),
      readFile(join(source, 'skill-arm', 'references', 'voice.md')),
      readFile(join(source, 'WRAPPER-STATE.json')),
    ]);
    const sourceSnapshot = await fileSnapshot(source);
    const normalPrompts = calls.filter(call => /(?:holdout-review|task-boundary-review|report-writer[\\/]FIDELITY)\.md$/u.test(call.outputPath)).map(call => call.prompt);
    calls.length = 0;

    await rescoreNuwaCandidates({
      target: 'Ada', sourceEvaluationDir: paths.evaluation, evaluationDir: paths.evaluation,
      candidates: [{ id: 'candidate' }], invoker: invoker(calls), scorerProvider: 'claude', nuwaDir: paths.nuwa,
    });

    const sibling = join(paths.evaluation, 'candidate.rescore-claude');
    const copied = await Promise.all([
      readFile(join(sibling, 'skill-arm', 'answers-a.md')),
      readFile(join(sibling, 'bare-arm', 'answers-b.md')),
      readFile(join(sibling, 'skill-arm', 'SKILL.md')),
      readFile(join(sibling, 'skill-arm', 'references', 'casebook.md')),
      readFile(join(sibling, 'skill-arm', 'references', 'voice.md')),
    ]);
    expect(copied).toEqual(before.slice(0, 5));
    expect(await readFile(join(source, 'WRAPPER-STATE.json'))).toEqual(before[5]);
    expect(await fileSnapshot(source)).toEqual(sourceSnapshot);
    const state = JSON.parse(await readFile(join(sibling, 'WRAPPER-STATE.json'), 'utf8')) as { steps: Array<{ id: string; status: string }> };
    expect(state.steps.filter(step => step.id.startsWith('answer:')).map(step => step.status)).toEqual(['completed', 'completed']);
    expect(calls).toHaveLength(3);
    expect(calls.every(call => call.provider === 'claude' && !/answers-[ab]\.md$/u.test(call.outputPath))).toBe(true);
    expect(calls.map(call => call.prompt)).toEqual(normalPrompts);
    await rm(root, { recursive: true, force: true });
  });

  it('resumes one failed re-score report, then stops permanently after two failures', async () => {
    const root = await temporaryDirectory();
    const sourceCalls: Array<{ provider: string; prompt: string; outputPath: string }> = [];
    const paths = await sourceRun(root, sourceCalls);
    const calls: Array<{ provider: string; prompt: string; outputPath: string }> = [];
    const retrying = invoker(calls, { reports: 1 });
    const options = { target: 'Ada', sourceEvaluationDir: paths.evaluation, evaluationDir: paths.evaluation, candidates: [{ id: 'candidate' }], invoker: retrying, scorerProvider: 'claude' as const, nuwaDir: paths.nuwa };
    await expect(rescoreNuwaCandidates(options)).rejects.toThrow('retry resumes at report');
    const beforeResume = calls.length;
    await expect(rescoreNuwaCandidates(options)).resolves.toMatchObject([{ score: 72 }]);
    expect(calls.slice(beforeResume).map(call => call.outputPath.split(/[\\/]/u).at(-1))).toEqual(['FIDELITY.md']);

    const stoppedCalls: Array<{ provider: string; prompt: string; outputPath: string }> = [];
    const stoppedOptions = { ...options, invoker: invoker(stoppedCalls, { reports: 2 }), scorerProvider: 'codex' as const };
    await expect(rescoreNuwaCandidates(stoppedOptions)).rejects.toThrow('retry resumes at report');
    await expect(rescoreNuwaCandidates(stoppedOptions)).rejects.toThrow('stopped at report');
    const countAfterStop = stoppedCalls.length;
    await expect(rescoreNuwaCandidates(stoppedOptions)).rejects.toThrow('stopped at report');
    expect(stoppedCalls).toHaveLength(countAfterStop);
    await rm(root, { recursive: true, force: true });
  });
});
