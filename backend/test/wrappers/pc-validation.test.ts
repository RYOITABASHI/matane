import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateNuwaCandidates,
  parseFidelityScoreHeader,
  PcFreshSessionInvoker,
  type SpawnPlan,
  type WrapperModelInvoker,
} from '../../src/core/wrappers/index.js';
import { completeValidationAnswer, validationPacket, writeAnswerProvenance } from './validation-fixture.js';

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'nuwa-pc-validation-'));
}

async function runtimeBundle(outDir: string): Promise<void> {
  await mkdir(join(outDir, 'references', 'research'), { recursive: true });
  await writeFile(join(outDir, 'SKILL.md'), '# Runtime skill\n', 'utf8');
  await writeFile(join(outDir, 'references', 'casebook.md'), '# Casebook\n', 'utf8');
  await writeFile(join(outDir, 'references', 'voice.md'), '# Voice\n', 'utf8');
  await writeFile(join(outDir, 'references', 'research', 'holdout.md'), '# Must remain isolated\n', 'utf8');
  await writeFile(join(outDir, 'FIDELITY.md'), '未独立验证：same-session self-test\n', 'utf8');
}

async function nuwaProcedure(outDir: string): Promise<void> {
  await mkdir(join(outDir, 'references'), { recursive: true });
  await writeFile(join(outDir, 'references', 'validation-playbook.md'), '# Validation playbook\nFollow exactly.\n', 'utf8');
  await writeFile(join(outDir, 'references', 'fidelity-scorecard.md'), '# Scorecard\n\n**总分：NN/100 · 等级X** | 测试日期：YYYY-MM-DD | 答题/评分：独立双agent\n\n增量：带skill NN / 裸答 NN / +NN（立场题，对照封存件）\n', 'utf8');
}

async function freshRecords(directory: string): Promise<Array<{ role: string; provider: string; cli_version: string; model: string }>> {
  const names = await readdir(directory);
  return Promise.all(names.filter(name => name.startsWith('fresh-session-')).map(async name =>
    JSON.parse(await readFile(join(directory, name), 'utf8')) as { role: string; provider: string; cli_version: string; model: string },
  ));
}

describe('PC independent validation', () => {
  it('creates a separate read-only, web-disabled process for every fresh answer or scorer session', async () => {
    const root = await temporaryDirectory();
    const plans: SpawnPlan[] = [];
    const versionCommands: string[] = [];
    const invoker = new PcFreshSessionInvoker({
      executeVersion: async command => {
        versionCommands.push(command);
        return { stdout: `${command} 1.2.3\n`, stderr: '', exitCode: 0 };
      },
      executePlan: async plan => {
        plans.push(plan);
        await writeFile(join(plan.cwd, plans.length === 3 ? 'score.md' : 'answer.md'), 'independent artifact\n', 'utf8');
        return { stdout: plan.command === 'codex'
          ? `{"thread_id":"fresh-${plans.length}","type":"turn.started","turn":{"model":"gpt-5-codex"}}\n`
          : `{"thread_id":"fresh-${plans.length}","type":"system","subtype":"init","model":"claude-sonnet-4"}\n`, stderr: '', exitCode: 0 };
      },
    });
    await invoker.invoke({ provider: 'codex', prompt: 'skill arm', outputPath: join(root, 'skill-arm', 'answer.md') });
    await invoker.invoke({ provider: 'codex', prompt: 'bare arm', outputPath: join(root, 'bare-arm', 'answer.md') });
    await invoker.invoke({ provider: 'claude', prompt: 'blind scorer', outputPath: join(root, 'blind-score', 'score.md') });

    expect(plans).toHaveLength(3);
    expect(new Set(plans.map(plan => plan.cwd))).toEqual(new Set([
      join(root, 'skill-arm'), join(root, 'bare-arm'), join(root, 'blind-score'),
    ]));
    expect(plans.every(plan => plan.sessionId === undefined && !plan.args.includes('resume'))).toBe(true);
    expect(plans.filter(plan => plan.command === 'codex').map(plan => plan.args)).toEqual([
      expect.arrayContaining(['-s', 'danger-full-access', '-c', 'web_search="disabled"']),
      expect.arrayContaining(['-s', 'danger-full-access', '-c', 'web_search="disabled"']),
    ]);
    expect(plans.find(plan => plan.command === 'claude')?.args).toEqual(expect.arrayContaining([
      '--permission-mode', 'acceptEdits', '--disallowedTools', 'WebSearch,WebFetch',
    ]));
    const sessionRecords = await Promise.all(plans.map(async plan => {
      const session = (await readdir(plan.cwd)).find(name => name.startsWith('fresh-session-'));
      expect(session).toBeDefined();
      return JSON.parse(await readFile(join(plan.cwd, session!), 'utf8')) as {
        session_id: string; access: string; web: string; cli_version: string; model: string;
      };
    }));
    expect(new Set(sessionRecords.map(record => record.session_id))).toEqual(new Set(['fresh-1', 'fresh-2', 'fresh-3']));
    expect(sessionRecords.every(record => record.access === 'danger-full-access' && record.web === 'disabled')).toBe(true);
    expect(sessionRecords.map(record => record.cli_version)).toEqual(['codex 1.2.3', 'codex 1.2.3', 'claude 1.2.3']);
    expect(sessionRecords.map(record => record.model)).toEqual(['gpt-5-codex', 'gpt-5-codex', 'claude-sonnet-4']);
    expect(versionCommands).toEqual(['codex', 'claude']);
    await rm(root, { recursive: true, force: true });
  });

  it('uses isolated two-arm answer directories, one answer model, blind scoring, and preserves the degraded self-test separately', async () => {
    const root = await temporaryDirectory();
    const candidate = join(root, 'candidate');
    const materials = join(root, 'materials');
    const evaluation = join(root, 'evaluation');
    const nuwa = join(root, 'nuwa');
    await runtimeBundle(candidate);
    await nuwaProcedure(nuwa);
    await mkdir(materials, { recursive: true });
    await writeFile(join(materials, 'evidence.md'), 'Independent evidence.', 'utf8');
    const calls: Array<{ provider: string; prompt: string; outputPath: string }> = [];
    const invoker: WrapperModelInvoker = {
      async invoke(request) {
        calls.push(request);
        const name = request.outputPath.split(/[\\/]/u).at(-1);
        const content = name === 'SHARED-HOLDOUT.md' ? validationPacket :
          name === 'answers-a.md' ? completeValidationAnswer('A') :
            name === 'answers-b.md' ? completeValidationAnswer('B') :
              name === 'FIDELITY.md' ? '# 保真度评分卡\n\n**总分：72/100 · 等级B**\n' : 'blind review\n';
        await mkdir(join(request.outputPath, '..'), { recursive: true });
        await writeFile(request.outputPath, content, 'utf8');
        await writeAnswerProvenance(request, content, calls.length);
      },
    };

    await evaluateNuwaCandidates({
      target: 'Ada',
      materialsDir: materials,
      evaluationDir: evaluation,
      candidates: [{ id: 'codex-leg', outDir: candidate }],
      invoker,
      questionProvider: 'claude',
      answerProvider: 'codex',
      scorerProvider: 'claude',
      nuwaDir: nuwa,
    });

    const skillArm = join(evaluation, 'codex-leg', 'skill-arm');
    const bareArm = join(evaluation, 'codex-leg', 'bare-arm');
    const blindHoldout = join(evaluation, 'codex-leg', 'blind-holdout');
    const blindTaskBoundary = join(evaluation, 'codex-leg', 'blind-task-boundary');
    expect(await readdir(skillArm, { recursive: true })).toEqual(expect.arrayContaining([
      'SKILL.md', 'references', join('references', 'casebook.md'), join('references', 'voice.md'), 'answers-a.md',
    ]));
    await expect(readFile(join(skillArm, 'references', 'research', 'holdout.md'), 'utf8')).rejects.toThrow();
    expect(await readdir(bareArm)).toEqual(['answers-b.md', 'fresh-session-3.json']);
    expect((await readdir(blindHoldout)).sort()).toEqual([
      'SHARED-HOLDOUT.md', 'answers-a.md', 'answers-b.md', 'holdout-review.md', 'references',
    ]);
    expect((await readdir(blindTaskBoundary)).sort()).toEqual([
      'SHARED-HOLDOUT.md', 'answers-a.md', 'answers-b.md', 'references', 'runtime', 'task-boundary-review.md',
    ]);
    for (const procedure of ['validation-playbook.md', 'fidelity-scorecard.md']) {
      await expect(readFile(join(skillArm, 'references', procedure), 'utf8')).rejects.toThrow();
      await expect(readFile(join(bareArm, 'references', procedure), 'utf8')).rejects.toThrow();
      await expect(readFile(join(blindHoldout, 'references', procedure))).resolves.toEqual(await readFile(join(nuwa, 'references', procedure)));
      await expect(readFile(join(evaluation, 'codex-leg', 'report-writer', 'references', procedure))).resolves.toEqual(await readFile(join(nuwa, 'references', procedure)));
    }

    const answerCalls = calls.filter(call => /answers-[ab]\.md$/u.test(call.outputPath));
    expect(answerCalls).toHaveLength(2);
    expect(answerCalls.map(call => call.provider)).toEqual(['codex', 'codex']);
    const scorerCalls = calls.filter(call => /(?:holdout-review|task-boundary-review|FIDELITY)\.md$/u.test(call.outputPath));
    expect(scorerCalls).toHaveLength(3);
    expect(scorerCalls.every(call => call.provider === 'claude')).toBe(true);
    expect(scorerCalls.map(call => call.prompt).join('\n')).not.toContain('same-session self-test');
    expect(scorerCalls.map(call => call.prompt).join('\n')).toContain('follow');

    await expect(readFile(join(candidate, 'FIDELITY.self-test.md'), 'utf8')).resolves.toContain('未独立验证');
    await expect(readFile(join(candidate, 'FIDELITY-Nuwa-phase5.md'), 'utf8')).rejects.toThrow();
    expect(await readFile(join(candidate, 'FIDELITY.md'), 'utf8')).toContain('总分：72/100');
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    { duplicateJudgeSession: false },
    { duplicateJudgeSession: true },
  ])('verifies session and model provenance (duplicate judge session: $duplicateJudgeSession)', async ({ duplicateJudgeSession }) => {
    const root = await temporaryDirectory();
    const candidate = join(root, 'candidate'); const materials = join(root, 'materials'); const evaluation = join(root, 'evaluation'); const nuwa = join(root, 'nuwa');
    await runtimeBundle(candidate); await nuwaProcedure(nuwa); await mkdir(materials, { recursive: true }); await writeFile(join(materials, 'evidence.md'), 'Evidence.', 'utf8');
    const plans: SpawnPlan[] = [];
    const invoker = new PcFreshSessionInvoker({
      executeVersion: async command => ({ stdout: `${command} version 9.9.9\n`, stderr: '', exitCode: 0 }),
      executePlan: async plan => {
        plans.push(plan);
        const output = plan.prompt.includes('shared validation packet') ? 'SHARED-HOLDOUT.md' :
          plan.prompt.includes('Read only ./SKILL.md') ? 'answers-a.md' : plan.prompt.includes('pre-existing knowledge') ? 'answers-b.md' :
            plan.prompt.includes('Blind-score two answers') ? 'holdout-review.md' : plan.prompt.includes('Blind-review the task') ? 'task-boundary-review.md' : 'FIDELITY.md';
        await writeFile(join(plan.cwd, output), output === 'FIDELITY.md' ? '**总分：72/100 · 等级B**\n' :
          output === 'SHARED-HOLDOUT.md' ? validationPacket :
            /^answers-[ab]\.md$/u.test(output) ? completeValidationAnswer('Answer') : 'artifact\n', 'utf8');
        const session = duplicateJudgeSession && /review\.md$/u.test(output) ? 'reused-judge' : `t-${plans.length}`;
        const event = plan.command === 'codex'
          ? `{"thread_id":"${session}","type":"turn.started","turn":{"model":"gpt-5-codex"}}\n`
          : `{"thread_id":"${session}","type":"system","subtype":"init","model":"claude-sonnet-4"}\n`;
        return { stdout: event, stderr: '', exitCode: 0 };
      },
    });
    const result = evaluateNuwaCandidates({ target: 'Ada', materialsDir: materials, evaluationDir: evaluation, candidates: [{ id: 'candidate', outDir: candidate }], invoker, questionProvider: 'claude', answerProvider: 'codex', scorerProvider: 'claude', nuwaDir: nuwa });
    const candidateRoot = join(evaluation, 'candidate');
    if (duplicateJudgeSession) {
      await expect(result).rejects.toThrow('retry resumes at report');
      await expect(readFile(join(candidateRoot, 'WRAPPER-STATE.json'), 'utf8'))
        .resolves.toContain('reused-judge was shared by blind-scorer-holdout and blind-scorer-task-boundary');
      await expect(readFile(join(candidateRoot, 'FIDELITY.md'), 'utf8')).rejects.toThrow();
      await rm(root, { recursive: true, force: true });
      return;
    }
    await result;
    const sessionDirs = ['skill-arm', 'bare-arm', 'blind-holdout', 'blind-task-boundary', 'report-writer'];
    const records = (await Promise.all(sessionDirs.map(async directory => freshRecords(join(candidateRoot, directory))))).flat();
    expect(records.map(record => record.role).sort()).toEqual(['bare-arm', 'blind-scorer-holdout', 'blind-scorer-task-boundary', 'report-writer', 'skill-arm']);
    expect(records.every(record => record.cli_version?.endsWith('version 9.9.9'))).toBe(true);
    expect(records.filter(record => record.provider === 'codex').every(record => record.model === 'gpt-5-codex')).toBe(true);
    expect(records.filter(record => record.provider === 'claude').every(record => record.model === 'claude-sonnet-4')).toBe(true);
    const reportProvenance = JSON.parse(await readFile(join(candidateRoot, 'report-writer', 'session-provenance.json'), 'utf8')) as Array<{ model: string }>;
    expect(reportProvenance.map(record => record.model)).toEqual(expect.arrayContaining(['gpt-5-codex', 'claude-sonnet-4']));
    expect(plans.at(-1)?.prompt).toContain('答题模型');
    await rm(root, { recursive: true, force: true });
  });

  it('rejects an answer arm when the provider supplied no model identity', async () => {
    const root = await temporaryDirectory();
    try {
      const invoker = new PcFreshSessionInvoker({
        executeVersion: async () => ({ stdout: 'codex test\n', stderr: '', exitCode: 0 }),
        executePlan: async plan => {
          await writeFile(join(plan.cwd, 'answer.md'), '## H1\nAnswer\n', 'utf8');
          return { stdout: '{"type":"thread.started","thread_id":"answer-1"}\n', stderr: '', exitCode: 0 };
        },
      });
      await expect(invoker.invoke({
        provider: 'codex', prompt: 'test answer', outputPath: join(root, 'answer.md'), sessionRole: 'bare-arm',
      })).rejects.toThrow('did not identify the answer model');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('pins and records the CLI answer model when the session events omit it', async () => {
    const root = await temporaryDirectory();
    try {
      const invoker = new PcFreshSessionInvoker({
        answerModel: 'fixed-model',
        executeVersion: async () => ({ stdout: 'codex test\n', stderr: '', exitCode: 0 }),
        executePlan: async plan => {
          expect(plan.args.slice(-3)).toEqual(['--model', 'fixed-model', '-']);
          await writeFile(join(plan.cwd, 'answer.md'), completeValidationAnswer('Answer'), 'utf8');
          return { stdout: '{"type":"thread.started","thread_id":"answer-1"}\n', stderr: '', exitCode: 0 };
        },
      });
      await invoker.invoke({ provider: 'codex', prompt: 'answer', outputPath: join(root, 'answer.md'), sessionRole: 'bare-arm' });
      expect(await freshRecords(root)).toMatchObject([{
        role: 'bare-arm', model: 'fixed-model', model_source: 'cli-option',
        artifact_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('requires a fresh session to write its artifact instead of accepting narration from stdout', async () => {
    const root = await temporaryDirectory();
    const invoker = new PcFreshSessionInvoker({
      executePlan: async () => ({ stdout: 'I will inspect the workspace first.\n**总分：90/100 · 等级A**\n', stderr: '', exitCode: 0 }),
    });
    await expect(invoker.invoke({ provider: 'codex', prompt: 'write report', outputPath: join(root, 'report-writer', 'FIDELITY.md') }))
      .rejects.toThrow('did not write required artifact');
    await expect(readFile(join(root, 'report-writer', 'FIDELITY.md'), 'utf8')).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });

  it('parses only standalone template score headers and preserves the raw header', () => {
    expect(parseFidelityScoreHeader('**总分：90/100 · 等级A** | 测试日期：2026-12-04 | 答题/评分：独立双agent\n增量：带skill 20 / 裸答 10 / +10')).toEqual({
      score: 90,
      rawHeader: '**总分：90/100 · 等级A** | 测试日期：2026-12-04 | 答题/评分：独立双agent',
    });
    expect(parseFidelityScoreHeader('总分：72/100 · 等级B\n')).toEqual({ score: 72, rawHeader: '总分：72/100 · 等级B' });
    expect(() => parseFidelityScoreHeader('I will inspect first. 总分：90/100 · 等级A')).toThrow('standalone');
  });

  it('retries a bare answer missing H2 before scoring and resumes a failed report without rerunning completed steps', async () => {
    const root = await temporaryDirectory();
    const candidate = join(root, 'candidate');
    const materials = join(root, 'materials');
    const evaluation = join(root, 'evaluation');
    const nuwa = join(root, 'nuwa');
    await runtimeBundle(candidate);
    await nuwaProcedure(nuwa);
    await mkdir(materials, { recursive: true });
    await writeFile(join(materials, 'evidence.md'), 'Independent evidence.', 'utf8');
    const calls: string[] = [];
    let reportAttempts = 0;
    let bareAttempts = 0;
    const invoker: WrapperModelInvoker = {
      async invoke(request) {
        calls.push(request.outputPath);
        const name = request.outputPath.split(/[\\/]/u).at(-1);
        if (name === 'FIDELITY.md' && ++reportAttempts === 1) {
          await writeFile(request.outputPath, 'narration before **总分：72/100 · 等级B**\n', 'utf8');
          return;
        }
        const content = name === 'SHARED-HOLDOUT.md' ? validationPacket :
          name === 'answers-a.md' ? completeValidationAnswer('A') :
            name === 'answers-b.md' ? (bareAttempts++ === 0 ? completeValidationAnswer('B').replace('## H2\n\nB\n\n', '') : completeValidationAnswer('B')) :
              name === 'FIDELITY.md' ? '**总分：72/100 · 等级B**\n' : 'blind review\n';
        await mkdir(join(request.outputPath, '..'), { recursive: true });
        await writeFile(request.outputPath, content, 'utf8');
        await writeAnswerProvenance(request, content, calls.length);
      },
    };
    const options = {
      target: 'Ada', materialsDir: materials, evaluationDir: evaluation, candidates: [{ id: 'candidate', outDir: candidate }],
      invoker, questionProvider: 'claude', answerProvider: 'codex', scorerProvider: 'claude', nuwaDir: nuwa,
    };
    await expect(evaluateNuwaCandidates(options)).rejects.toThrow(/retry resumes at answer:bare.*H1, H2, T1, B1/u);
    expect(calls.map(path => path.split(/[\\/]/u).at(-1))).toEqual(['SHARED-HOLDOUT.md', 'answers-a.md', 'answers-b.md']);
    await expect(evaluateNuwaCandidates(options)).rejects.toThrow('retry resumes at report');
    const callsBeforeResume = [...calls];
    await expect(evaluateNuwaCandidates(options)).resolves.toMatchObject([{ score: 72 }]);
    expect(calls.slice(callsBeforeResume.length).map(path => path.split(/[\\/]/u).at(-1))).toEqual(['FIDELITY.md']);
    await rm(root, { recursive: true, force: true });
  });
});
