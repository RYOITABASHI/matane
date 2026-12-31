import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertAnswerCoverage,
  buildPcSpawnPlan,
  buildPcPythonRuntimeCopyPlan,
  pcSpawnOptions,
  PcNuwaRunner,
  preparePcPythonEnvironment,
  type PcPlanExecutor,
  type SpawnPlan,
  validateNuwaIndependentValidation,
} from '../../src/core/wrappers/pc-runner.js';

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'nuwa-pc-runner-'));
}

async function createNuwaSkill(root: string): Promise<string> {
  const nuwaDir = join(root, 'nuwa');
  await mkdir(join(nuwaDir, 'references'), { recursive: true });
  await writeFile(join(nuwaDir, 'SKILL.md'), '# Unmodified Nuwa\n', 'utf8');
  return nuwaDir;
}

async function createFakePythonRuntime(root: string): Promise<string> {
  const pythonRoot = join(root, 'python-source');
  await mkdir(join(pythonRoot, 'Lib', 'test'), { recursive: true });
  await mkdir(join(pythonRoot, 'Lib', 'json'), { recursive: true });
  await mkdir(join(pythonRoot, 'DLLs'), { recursive: true });
  await copyFile(process.execPath, join(pythonRoot, 'python.exe'));
  await writeFile(join(pythonRoot, 'python313.dll'), 'python dll');
  await writeFile(join(pythonRoot, 'vcruntime140.dll'), 'runtime dll');
  await writeFile(join(pythonRoot, 'Lib', 'test', 'excluded.py'), 'excluded');
  await writeFile(join(pythonRoot, 'Lib', 'json', 'included.py'), 'included');
  await writeFile(join(pythonRoot, 'DLLs', 'included.pyd'), 'included');
  return join(pythonRoot, 'python.exe');
}

function request(root: string, provider: 'codex' | 'claude' = 'codex') {
  return {
    target: 'Ada Lovelace',
    focus: 'full persona',
    tier: 'standard',
    sourcesDir: join(root, 'materials'),
    outDir: join(root, 'out'),
    provider,
  };
}

describe('PC Nuwa runner', () => {
  describe('answer coverage', () => {
    const questionIds = ['H1', 'H2', 'T1', 'T2', 'B1', 'B2', 'B3', 'B4'];
    const answerPath = 'C:/evaluation/answers-a.md';
    const completeAnswer = (ids = questionIds, emptyId?: string) => ids
      .map(id => `## ${id}\n\n${id === emptyId ? '' : `Answer to ${id}.`}\n`)
      .join('\n');

    it('allows a preamble before eight complete answer sections', () => {
      const preamble = '以下は、私の公開された言動から抽出できる視点に基づく回答です。\n\n';
      const answer = `${preamble}${completeAnswer()}`;
      expect(() => assertAnswerCoverage(answer, questionIds, answerPath)).not.toThrow();
      expect(answer.startsWith(preamble)).toBe(true);
    });

    it.each([
      ['missing', completeAnswer(questionIds.filter(id => id !== 'T2')), /missing id T2/u],
      ['duplicate', `${completeAnswer()}\n## H1\n\nAnother answer.\n`, /duplicate id H1/u],
      ['out of order', completeAnswer(['H2', 'H1', 'T1', 'T2', 'B1', 'B2', 'B3', 'B4']), /out of order/u],
      ['empty', completeAnswer(questionIds, 'B3'), /empty id B3/u],
      ['unexpected section', `${completeAnswer()}\n## Notes\n\nUnexpected.\n`, /unexpected section "Notes"/u],
    ])('rejects a %s answer with a specific reason', (_kind, answer, reason) => {
      expect(() => assertAnswerCoverage(answer, questionIds, answerPath)).toThrow(reason);
    });
  });

  it('uses argv plans, disables web tools, and carries a resume id', () => {
    const root = 'C:/work';
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'materials');
    const runtimeDir = join(root, 'python-runtime');
    const codex = buildPcSpawnPlan('codex', request(root), { nuwaDir: 'C:/nuwa' }, undefined, runtimeDir);
    const resumed = buildPcSpawnPlan('codex', request(root), { nuwaDir: 'C:/nuwa' }, 'thread-42', runtimeDir);
    const claude = buildPcSpawnPlan('claude', request(root, 'claude'), { nuwaDir: 'C:/nuwa' }, 'session-42');
    expect(codex.args).toContain('web_search="disabled"');
    expect(codex.args).toContain('--skip-git-repo-check');
    expect(codex.args).not.toContain('multi_agent_v2');
    expect(codex.args).toEqual(expect.arrayContaining([
      'exec',
      '--json',
      '-s',
      'danger-full-access',
      '-C',
      outDir,
    ]));
    expect(codex.args).toEqual(expect.arrayContaining(['--add-dir', runtimeDir]));
    expect(codex.args).not.toContain('C:/nuwa');
    expect(codex.args).not.toContain(sourcesDir);
    expect(resumed.args.slice(0, 3)).toEqual(['exec', 'resume', 'thread-42']);
    expect(resumed.args).not.toContain('multi_agent_v2');
    expect(resumed.args).toContain('--skip-git-repo-check');
    expect(resumed.args).not.toContain('-s');
    expect(resumed.args).not.toContain('-C');
    expect(resumed.args).not.toContain('--add-dir');
    expect(resumed.args).toEqual(expect.arrayContaining([
      '-c',
      'sandbox_mode="danger-full-access"',
      'web_search="disabled"',
    ]));
    expect(resumed.args.join('\n')).not.toContain('C:/nuwa');
    expect(resumed.args.join('\n')).not.toContain(sourcesDir);
    expect(claude.args).toEqual(expect.arrayContaining([
      '--resume',
      'session-42',
      '-p',
      '--permission-mode',
      'acceptEdits',
      '--disallowedTools',
      'WebSearch,WebFetch',
      '--settings',
      join(outDir, '.nuwa-wrapper-claude-settings.json'),
    ]));
    const options = pcSpawnOptions(codex);
    expect(options.shell).toBe(false);
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(codex.prompt).toContain('SKILL.md exactly');
  });

  it('builds a minimal shared Python copy plan and keeps its shims ahead of PATH', async () => {
    const root = await temporaryDirectory();
    const pythonPath = await createFakePythonRuntime(root);
    const outDir = join(root, 'out');
    const runtimeDir = join(root, 'shared-python');
    const copyPlan = buildPcPythonRuntimeCopyPlan(pythonPath, runtimeDir);
    expect(copyPlan.requiredEntries).toEqual(['python.exe', 'python3*.dll', 'vcruntime*.dll', 'Lib/', 'DLLs/']);
    expect(copyPlan.excludedLibDirectories).toEqual(['test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip']);
    const prepared = await preparePcPythonEnvironment(outDir, {
      pythonPath,
      pythonRuntimeDir: runtimeDir,
      env: { PATH: 'C:/existing-path' },
    });
    expect(prepared.runtimeDir).toBe(runtimeDir);
    expect(await readFile(join(prepared.shimDir, 'python3.cmd'), 'utf8')).toContain(join(runtimeDir, 'python.exe'));
    expect(await readFile(join(prepared.shimDir, 'python.cmd'), 'utf8')).toContain(join(runtimeDir, 'python.exe'));
    expect(prepared.env.PATH).toContain(prepared.shimDir);
    expect(prepared.env.PATH).toContain('C:/existing-path');
    await expect(readFile(join(runtimeDir, 'Lib', 'test', 'excluded.py'), 'utf8')).rejects.toThrow();
    expect(await readFile(join(runtimeDir, 'Lib', 'json', 'included.py'), 'utf8')).toBe('included');
    const marker = await readFile(join(runtimeDir, '.nuwa-python-runtime.json'), 'utf8');
    await preparePcPythonEnvironment(outDir, { pythonPath, pythonRuntimeDir: runtimeDir });
    expect(await readFile(join(runtimeDir, '.nuwa-python-runtime.json'), 'utf8')).toBe(marker);
    await rm(root, { recursive: true, force: true });
  }, 15_000);

  it('rejects degraded FIDELITY reports and requires a recorded quality check command', async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, 'transcripts', 'codex'), { recursive: true });
    await writeFile(join(root, 'FIDELITY.md'), '环境没有可用的子代理，未独立验证', 'utf8');
    await expect(validateNuwaIndependentValidation(root)).resolves.toEqual({
      valid: false,
      reasons: ['FIDELITY.md says 未独立验证', 'transcript does not show quality_check.py executed'],
    });
    await writeFile(join(root, 'transcripts', 'codex', '01.jsonl'), JSON.stringify({ item: { command: 'python3 scripts/quality_check.py --out .' } }), 'utf8');
    await expect(validateNuwaIndependentValidation(root)).resolves.toEqual({ valid: false, reasons: ['FIDELITY.md says 未独立验证'] });
    await writeFile(join(root, 'FIDELITY.md'), '独立验证完成', 'utf8');
    await expect(validateNuwaIndependentValidation(root)).resolves.toEqual({ valid: true, reasons: [] });
    await rm(root, { recursive: true, force: true });
  });

  it('automatically continues a checkpoint in the same Codex session and saves transcripts', async () => {
    const root = await temporaryDirectory();
    const input = request(root);
    await mkdir(input.sourcesDir, { recursive: true });
    await writeFile(join(input.sourcesDir, 'source.md'), 'source material', 'utf8');
    const nuwaDir = await createNuwaSkill(root);
    const pythonPath = await createFakePythonRuntime(root);
    const plans: SpawnPlan[] = [];
    const executePlan: PcPlanExecutor = async plan => {
      plans.push(plan);
      if (plans.length === 2) {
        await writeFile(join(plan.cwd, 'FIDELITY.md'), '# validation', 'utf8');
      }
      return {
        stdout: '{"type":"thread.started","thread_id":"thread-abc"}\n',
        stderr: '',
        exitCode: 0,
      };
    };
    const runner = new PcNuwaRunner({ nuwaDir, pythonPath, pythonRuntimeDir: join(root, 'shared-python'), executePlan });
    await expect(runner.run(input)).resolves.toEqual({ outDir: input.outDir });
    expect(plans).toHaveLength(2);
    expect(plans[1].args.slice(0, 3)).toEqual(['exec', 'resume', 'thread-abc']);
    expect(await readFile(join(input.outDir, 'references', 'sources', 'source.md'), 'utf8')).toBe('source material');
    expect(await readFile(join(input.outDir, 'transcripts', 'codex', '01-start.jsonl'), 'utf8')).toContain('thread-abc');
    await rm(root, { recursive: true, force: true });
  });

  it('resumes a persisted session after a process failure', async () => {
    const root = await temporaryDirectory();
    const input = request(root);
    await mkdir(input.sourcesDir, { recursive: true });
    const nuwaDir = await createNuwaSkill(root);
    const pythonPath = await createFakePythonRuntime(root);
    let calls = 0;
    const executePlan: PcPlanExecutor = async plan => {
      calls += 1;
      if (calls === 2) {
        await writeFile(join(plan.cwd, 'FIDELITY.md'), '# validation', 'utf8');
      }
      return {
        stdout: '{"thread_id":"thread-recover"}\n',
        stderr: 'interrupted',
        exitCode: calls === 1 ? 1 : 0,
      };
    };
    const runner = new PcNuwaRunner({ nuwaDir, pythonPath, pythonRuntimeDir: join(root, 'shared-python'), executePlan });
    await expect(runner.run(input)).rejects.toThrow('exited 1');
    await expect(runner.resume(input)).resolves.toEqual({ outDir: input.outDir });
    const state = JSON.parse(await readFile(join(input.outDir, 'NUWA-RUN.json'), 'utf8')) as { sessionId: string };
    expect(state.sessionId).toBe('thread-recover');
    await rm(root, { recursive: true, force: true });
  }, 15_000);

  it('denies Claude edits outside the output directory and fails when Nuwa changes', async () => {
    const root = await temporaryDirectory();
    const nuwaDir = await createNuwaSkill(root);
    const input = request(root, 'claude');
    const pythonPath = await createFakePythonRuntime(root);
    await mkdir(input.sourcesDir, { recursive: true });
    await writeFile(join(input.sourcesDir, 'source.md'), 'source material', 'utf8');
    const executePlan: PcPlanExecutor = async plan => {
      const settingsPath = join(plan.cwd, '.nuwa-wrapper-claude-settings.json');
      const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as { permissions: { allow: string[]; deny: string[] } };
      const nuwaGlob = `${nuwaDir.replace(/\\/gu, '/')}/**`;
      const sourcesGlob = `${input.sourcesDir.replace(/\\/gu, '/')}/**`;
      expect(settings.permissions.deny).toEqual(expect.arrayContaining([
        `Edit(${nuwaGlob})`,
        `Write(${nuwaGlob})`,
        `Edit(${sourcesGlob})`,
        `Write(${sourcesGlob})`,
        `Edit(${join(input.outDir, 'references', 'sources').replace(/\\/gu, '/')}/**)`,
        `Write(${join(input.outDir, 'references', 'sources').replace(/\\/gu, '/')}/**)`,
      ]));
      expect(settings.permissions.allow).toEqual(expect.arrayContaining([
        `Edit(${input.outDir.replace(/\\/gu, '/')}/**)`,
        `Write(${input.outDir.replace(/\\/gu, '/')}/**)`,
      ]));
      await writeFile(join(nuwaDir, 'SKILL.md'), '# Mutated Nuwa\n', 'utf8');
      await writeFile(join(plan.cwd, 'FIDELITY.md'), '# validation', 'utf8');
      return { stdout: '{"session_id":"claude-abc"}\n', stderr: '', exitCode: 0 };
    };
    const runner = new PcNuwaRunner({ nuwaDir, pythonPath, pythonRuntimeDir: join(root, 'shared-python'), executePlan });
    await expect(runner.run(input)).rejects.toThrow('Nuwa skill integrity check failed');
    await rm(root, { recursive: true, force: true });
  }, 15_000);
});
