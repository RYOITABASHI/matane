import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NuwaService } from '../src/nuwa-service.js';
import type { NuwaInvocation, NuwaInvocationOptions } from '../src/nuwa-invocation.js';
import { buildNuwaCliArgs, buildNuwaInvocation } from '../src/nuwa-invocation.js';

const target = { name: '対象', focus: '考え方', tier: '標準' as const };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

function researchTree(out: string): void {
  const research = join(out, 'references', 'research');
  mkdirSync(research, { recursive: true });
  writeFileSync(join(research, '00-prior.md'), 'prior');
  writeFileSync(join(research, 'holdout.md'), 'holdout');
  for (let route = 1; route <= 6; route += 1) {
    writeFileSync(join(research, `0${route}-materials.md`), '不足');
  }
}

describe('NuwaService durable job lifecycle', () => {
  it('runs two provider jobs serially through their checkpoints, resumes after facade restarts, and maps the assembled result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-cross-device-'));
    const skill = join(root, 'skill');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'unmodified skill');
    const skillCalls: Array<{ provider: string; resumed: boolean; out: string }> = [];
    const wrapperCalls: Array<{ provider: string; step: string }> = [];
    const candidate = (out: string) => {
      mkdirSync(join(out, 'references'), { recursive: true });
      writeFileSync(join(out, 'SKILL.md'), '---\nname: ada\n---\n\n# Ada\n\n## Core\n\n資料に基づき、慎重に判断する。\n');
      writeFileSync(join(out, 'references', 'casebook.md'), '# Casebook\n\n## C01 · Documented case\n\n- **Action**: 資料を確認して行動した。\n');
      writeFileSync(join(out, 'references', 'voice.md'), '# Voice\n\n## Writing\n\n簡潔で抑制の効いた表現を使う。\n');
      writeFileSync(join(out, 'FIDELITY.md'), '# Validation\n\n根拠を確認済み。\n');
    };
    const starter = async (options: NuwaInvocationOptions): Promise<NuwaInvocation> => {
      const provider = options.config.kind;
      skillCalls.push({ provider, resumed: Boolean(options.resumeSessionId), out: options.out });
      if (!options.resumeSessionId) {
        researchTree(options.out);
        return { result: Promise.resolve({ sessionId: `${provider}-session`, finalMessage: `${provider} Phase 2`, exitCode: 0, cancelled: false }), cancel() {} };
      }
      candidate(options.out);
      return { result: Promise.resolve({ sessionId: `${provider}-session`, finalMessage: 'completed', exitCode: 0, cancelled: false }), cancel() {} };
    };
    const comparison = JSON.stringify({
      agreements: { mentalModels: [], heuristics: [], voice: [], boundaries: [], casebookEntries: [] },
      disagreements: { mentalModels: [], heuristics: [], voice: [], boundaries: [], casebookEntries: [] },
    });
    // The assembler returns only the manifest consumed by writeAssembly; output
    // content stays in the provider candidates and is selected by exact IDs.
    const assembled = JSON.stringify({
      files: {
        'SKILL.md': ['claude:SKILL.md#01', 'claude:SKILL.md#02', 'claude:SKILL.md#03'],
        'references/casebook.md': ['claude:references/casebook.md#01', 'claude:references/casebook.md#02'],
        'references/voice.md': ['claude:references/voice.md#01', 'claude:references/voice.md#02'],
      },
      resolutions: [],
    });
    const wrapperStarter = async (options: { config: { kind: string }; out: string; prompt: string; transcriptPath: string }): Promise<NuwaInvocation> => {
      const step = options.prompt.includes('You are comparing') ? 'compare' :
        options.prompt.includes('Create a cross-distilled') ? 'assemble' : 'review';
      wrapperCalls.push({ provider: options.config.kind, step });
      const finalMessage = step === 'compare' ? comparison :
        step === 'assemble' ? assembled : 'No unsupported or contradicted claims found.';
      return { result: Promise.resolve({ finalMessage, exitCode: 0, cancelled: false }), cancel() {} };
    };
    const configs = { codex: { kind: 'codex' as const, enableCodexMultiAgentV2: false }, claude: { kind: 'claude' as const } };
    let service = new NuwaService(root, configs, skill, starter, wrapperStarter);
    service.create('dual', target, [{ name: 'source.md', text: 'Documented source.' }], { mode: 'dual-verification' });
    await service.run('dual', 'codex');
    await service.waitForCompletion('dual');
    expect(service.status('dual')).toMatchObject({ status: 'checkpoint', wrapper: { checkpoint: { stepId: 'skill:claude' } } });

    // A new facade process loads WRAPPER-STATE and resumes the same provider session.
    service = new NuwaService(root, configs, skill, starter, wrapperStarter);
    expect(service.status('dual').mode).toBe('dual-verification');
    await service.resume('dual');
    await service.waitForCompletion('dual');
    expect(service.status('dual')).toMatchObject({ status: 'checkpoint', wrapper: { checkpoint: { stepId: 'skill:codex' } } });

    service = new NuwaService(root, configs, skill, starter, wrapperStarter);
    await service.resume('dual');
    await service.waitForCompletion('dual');
    expect(skillCalls.map(call => [call.provider, call.resumed])).toEqual([
      ['claude', false], ['claude', true], ['codex', false], ['codex', true],
    ]);
    expect(wrapperCalls.map(call => [call.provider, call.step])).toEqual([
      ['codex', 'compare'], ['claude', 'review'], ['codex', 'review'], ['codex', 'assemble'],
    ]);
    expect(service.status('dual').status).toBe('completed');
    expect(service.output('dual')).toMatchObject({ personality: expect.stringContaining('資料に基づき、慎重に判断する。'), grounding_flags: [], cross_distill_summary: { agreements: [], disagreements: [] } });
    expect(readFileSync(join(root, 'dual', 'cross', 'CROSS-DISTILL.md'), 'utf8')).toContain('Cross-distillation record');

    // Once a wrapper stop is surfaced, retaining either completed candidate is explicit
    // and maps that candidate rather than discarding the completed work.
    writeFileSync(join(root, 'dual', 'cross', 'claude', 'SKILL.md'), '# Ada\n\n## Core\n\nClaude fallback.\n');
    const stopped = JSON.parse(readFileSync(join(root, 'dual', 'nuwa-state.json'), 'utf8')) as Record<string, unknown>;
    stopped.status = 'stopped';
    stopped.stopped_reason = 'compare failed twice';
    writeFileSync(join(root, 'dual', 'nuwa-state.json'), JSON.stringify(stopped));
    service = new NuwaService(root, configs, skill, starter, wrapperStarter);
    await service.selectFallback('dual', 'claude');
    expect(service.output('dual').personality).toContain('Claude fallback.');
    expect(JSON.parse(readFileSync(join(root, 'dual', 'cross', 'WRAPPER-STATE.json'), 'utf8')).fallback).toBe('claude');
  });

  it('persists progress, exposes the real Phase 2 checkpoint, and resumes the saved session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-service-'));
    const first = deferred<{ sessionId: string; finalMessage: string; exitCode: number; cancelled: boolean }>();
    const second = deferred<{ sessionId: string; finalMessage: string; exitCode: number; cancelled: boolean }>();
    const calls: NuwaInvocationOptions[] = [];
    let call = 0;
    const starter = async (options: NuwaInvocationOptions): Promise<NuwaInvocation> => {
      calls.push(options);
      const result = call++ === 0 ? first.promise : second.promise;
      return { result, cancel() {} };
    };
    const service = new NuwaService(root, {}, join(process.cwd(), 'nuwa-skill'), starter);
    service.create('draft', target, [{ name: 'source.md', text: 'material' }]);
    await service.run('draft', 'codex');
    expect(service.status('draft').status).toBe('running');
    expect(service.status('draft').phases[0]).toMatchObject({ phase: '定题', status: 'running' });

    researchTree(join(root, 'draft'));
    first.resolve({ sessionId: 'thread-1', finalMessage: '推翻: A\n新增: B\n矛盾: C\n不足维度: D', exitCode: 0, cancelled: false });
    await settle();
    expect(service.status('draft')).toMatchObject({
      status: 'checkpoint',
      session_id: 'thread-1',
      checkpoint: { summary: expect.stringContaining('推翻') },
    });

    await service.resume('draft');
    expect(calls[1]?.resumeSessionId).toBe('thread-1');
    expect(service.status('draft')).toMatchObject({ phase: '提炼' });
    writeFileSync(join(root, 'draft', 'SKILL.md'), 'core');
    mkdirSync(join(root, 'draft', 'references'), { recursive: true });
    writeFileSync(join(root, 'draft', 'references', 'casebook.md'), 'cases');
    writeFileSync(join(root, 'draft', 'references', 'voice.md'), 'voice');
    writeFileSync(join(root, 'draft', 'FIDELITY.md'), '# 边界\n有限');
    second.resolve({ sessionId: 'thread-1', finalMessage: 'completed', exitCode: 0, cancelled: false });
    await settle();
    expect(service.status('draft').status).toBe('completed');
    expect(readFileSync(join(root, 'draft', 'nuwa-state.json'), 'utf8')).toContain('completed');
  });

  it('stops automatic attempts after two failures and lets cancellation remain resumable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-failures-'));
    let cancels = 0;
    const starter = async (): Promise<NuwaInvocation> => ({
      result: Promise.resolve({ finalMessage: 'failed', exitCode: 1, cancelled: false }),
      cancel() { cancels += 1; },
    });
    const service = new NuwaService(root, {}, undefined, starter);
    service.create('failed', target, []);
    await service.run('failed', 'claude');
    await settle();
    expect(service.status('failed').status).toBe('failed');
    await service.retry('failed');
    await settle();
    expect(service.status('failed')).toMatchObject({ status: 'stopped', can_retry: true });

    const cancellable = new NuwaService(root, {}, undefined, async () => ({
      result: new Promise(() => {}),
      cancel() { cancels += 1; },
    }));
    cancellable.create('cancel', target, []);
    await cancellable.run('cancel', 'codex');
    cancellable.cancel('cancel');
    expect(cancels).toBe(1);
  });

  it.each(['claude', 'codex'] as const)('uses the selected %s seat for a single draft across run, resume, and retry', async kind => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-single-seat-'));
    const calls: string[] = [];
    const starter = async (options: NuwaInvocationOptions): Promise<NuwaInvocation> => {
      calls.push(options.config.kind);
      return { result: Promise.resolve({ finalMessage: 'failed fixture', exitCode: 1, cancelled: false }), cancel() {} };
    };
    const service = new NuwaService(root, {}, undefined, starter);
    expect(service.create('single', target, [])).not.toHaveProperty('mode');
    await service.run('single', kind);
    await service.waitForCompletion('single');
    await service.resume('single', kind);
    await service.waitForCompletion('single');
    await service.retry('single', kind);
    await service.waitForCompletion('single');
    expect(calls).toEqual([kind, kind, kind]);
  });

  it.each(['run', 'resume', 'retry', 'redistill'] as const)('blocks %s from restarting assembly on a historical dual draft', async action => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-legacy-'));
    const configs = { codex: { kind: 'codex' as const }, claude: { kind: 'claude' as const } };
    const calls: string[] = [];
    const starter = async (): Promise<NuwaInvocation> => {
      calls.push('started');
      return { result: Promise.resolve({ finalMessage: 'failed fixture', exitCode: 1, cancelled: false }), cancel() {} };
    };
    new NuwaService(root, configs).create('legacy', target, []);
    const path = join(root, 'legacy', 'nuwa-state.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    const historical = JSON.stringify({ ...state, status: 'failed', cross_distill: true });
    writeFileSync(path, historical);
    const cross = join(root, 'legacy', 'cross');
    mkdirSync(join(cross, 'claude'), { recursive: true });
    writeFileSync(join(cross, 'SKILL.md'), '# Prior assembly');
    writeFileSync(join(cross, 'claude', 'SKILL.md'), '# Prior candidate');

    const restarted = new NuwaService(root, configs, undefined, starter, starter);
    await expect(restarted[action]('legacy', 'codex')).rejects.toMatchObject({ code: 'invalid_state' });
    expect(calls).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(historical);
    expect(restarted.status('legacy')).toMatchObject({
      status: 'failed', cross_distill: true, can_resume: false, can_retry: false, fallback_candidates: ['claude'],
    });
    expect(restarted.output('legacy').personality).toBe('# Prior assembly');
  });

  it('recovers a persisted running job as a resumable interrupted draft', () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-restart-'));
    const draft = join(root, 'recovered');
    mkdirSync(draft, { recursive: true });
    writeFileSync(join(draft, 'target.json'), JSON.stringify(target));
    writeFileSync(join(draft, 'nuwa-state.json'), JSON.stringify({
      id: 'recovered', target, phase: '采集・封存', status: 'running', created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(), transcript_paths: [], transcript_tail: [], failures: {},
    }));
    const service = new NuwaService(root, {});
    expect(service.status('recovered')).toMatchObject({ status: 'failed', can_resume: true });
  });

  it('records the device Python status instead of starting a skill without Python', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-python-unavailable-'));
    let started = false;
    const service = new NuwaService(root, {
      codex: { kind: 'codex', env: { COUNCIL_PYTHON_STATUS: 'python unavailable: bundled runtime verification failed' } },
    }, undefined, async () => {
      started = true;
      return { result: Promise.resolve({ finalMessage: '', exitCode: 0, cancelled: false }), cancel() {} };
    });
    service.create('draft', target, []);
    await service.run('draft', 'codex');
    expect(started).toBe(false);
    expect(service.status('draft')).toMatchObject({
      status: 'failed',
      final_message: 'python unavailable: bundled runtime verification failed',
    });
  });
});

describe('Nuwa CLI invocation plan', () => {
  it('uses the shared start/resume argv policy and never grants the skill write access', () => {
    const codex = buildNuwaInvocation({ provider: 'codex', draftDir: '/draft', nuwaDir: '/nuwa', target });
    expect(codex).toMatchObject({ command: 'codex', cwd: '/draft', env: { NUWA: '/nuwa', OUT: '/draft' } });
    expect(codex.args).toEqual(['exec', '--json', '--skip-git-repo-check', '-s', 'danger-full-access', '-C', '/draft', '-c', 'web_search="disabled"', '-']);
    expect(codex.args).not.toContain('--add-dir');
    expect(codex.prompt).toContain('出力は日本語');
    expect(codex.args.join(' ')).toContain('web_search="disabled"');
    const claude = buildNuwaCliArgs('claude', '/draft', '/nuwa');
    expect(claude).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--permission-mode', 'acceptEdits', '--disallowedTools', 'WebSearch,WebFetch', '--add-dir', '/nuwa']));
    expect(claude).not.toContain('bypassPermissions');
    expect(claude).not.toContain('/draft');
    expect(buildNuwaCliArgs('codex', '/draft', '/nuwa', 'thread')).toEqual([
      'exec', 'resume', 'thread', '--json', '--skip-git-repo-check',
      '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'web_search="disabled"', '-',
    ]);
    expect(codex.args).not.toContain('multi_agent_v2');
    expect(claude).not.toContain('multi_agent_v2');
  });

  it('passes the pinned model catalog to Codex skill runs but never to Claude', () => {
    const catalog = '/bundle/codex-models.json';
    const pair = ['-c', `model_catalog_json="${catalog}"`];
    const config = { kind: 'codex' as const, codexModelCatalog: catalog };
    expect(buildNuwaCliArgs('codex', '/draft', '/nuwa', undefined, config)).toEqual([
      'exec', '--json', '--skip-git-repo-check', '-s', 'danger-full-access', '-C', '/draft',
      '-c', 'web_search="disabled"', ...pair, '-',
    ]);
    expect(buildNuwaCliArgs('codex', '/draft', '/nuwa', 'thread', config)).toEqual([
      'exec', 'resume', 'thread', '--json', '--skip-git-repo-check',
      '-c', 'sandbox_mode="danger-full-access"',
      '-c', 'web_search="disabled"', ...pair, '-',
    ]);
    const plan = buildNuwaInvocation({ provider: 'codex', draftDir: '/draft', nuwaDir: '/nuwa', target, config });
    expect(plan.args).toEqual(buildNuwaCliArgs('codex', '/draft', '/nuwa', undefined, config));
    const claude = buildNuwaCliArgs('claude', '/draft', '/nuwa', undefined, { kind: 'claude' });
    expect(claude.join(' ')).not.toContain('model_catalog_json');
  });

  it('hands the bundled linker directory to the commands Codex runs, and never to Claude', () => {
    const env = { COUNCIL_PYTHON_LD_LIBRARY_PATH: '/files/council-python-linker' };
    const pair = ['-c', 'shell_environment_policy.set.LD_LIBRARY_PATH="/files/council-python-linker"'];
    const codex = buildNuwaCliArgs('codex', '/draft', '/nuwa', undefined, { kind: 'codex', env });
    expect(codex.slice(-3)).toEqual([...pair, '-']);
    expect(buildNuwaCliArgs('codex', '/draft', '/nuwa', 'thread', { kind: 'codex', env }).slice(-3)).toEqual([...pair, '-']);
    expect(buildNuwaCliArgs('claude', '/draft', '/nuwa', undefined, { kind: 'claude', env }).join(' '))
      .not.toContain('shell_environment_policy');
  });

  it('records the declared independent verification method for each seat without probing a CLI feature flag', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-subagents-'));
    const starter = async () => ({ result: new Promise(() => {}), cancel() {} });
    const codex = new NuwaService(root, { codex: { kind: 'codex' } }, undefined, starter);
    codex.create('codex', target, []);
    await codex.run('codex', 'codex');
    expect(codex.status('codex').subagents_status).toContain('独立した新規セッション');
    codex.cancel('codex');

    const claude = new NuwaService(root, { claude: { kind: 'claude' } }, undefined, starter);
    claude.create('claude', target, []);
    await claude.run('claude', 'claude');
    expect(claude.status('claude').subagents_status).toContain('Task サブエージェント');
    claude.cancel('claude');
  });

  it('carries the device Python runtime environment into the skill process', () => {
    const plan = buildNuwaInvocation({
      provider: 'codex', draftDir: '/draft', nuwaDir: '/nuwa', target,
      config: {
        kind: 'codex', env: {
          PATH: '/system/bin', COUNCIL_PYTHON_BIN_DIR: '/council/python/bin',
          PYTHONHOME: '/council/python/home', COUNCIL_PYTHON_STATUS: 'available',
        },
      },
    });
    expect(plan.env).toMatchObject({
      PATH: '/council/python/bin:/system/bin',
      PYTHONHOME: '/council/python/home',
      COUNCIL_PYTHON_STATUS: 'available',
    });
  });

  it('fails the device phase if the skill tree changes during a run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-integrity-'));
    const skill = join(root, 'skill');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'original');
    const service = new NuwaService(root, {}, skill, async () => ({
      result: Promise.resolve().then(() => {
        writeFileSync(join(skill, 'SKILL.md'), 'changed');
        return { finalMessage: 'done', exitCode: 0, cancelled: false };
      }),
      cancel() {},
    }));
    service.create('draft', target, []);
    await service.run('draft', 'codex');
    await settle();
    expect(service.status('draft')).toMatchObject({ status: 'failed' });
    expect(service.status('draft').failures).toMatchObject({ '定题': 1 });
  });

  it('feeds append-only feedback into re-distillation and exposes grounding flags without editing output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuwa-feedback-'));
    const skill = join(root, 'skill');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'skill');
    const calls: NuwaInvocationOptions[] = [];
    const service = new NuwaService(root, {}, skill, async options => {
      calls.push(options);
      return { result: new Promise(() => {}), cancel() {} };
    });
    service.create('draft', target, [{ name: 'source.md', text: 'grounded source' }]);
    await service.appendFeedback('draft', { targetExcerpt: 'voice', comment: 'less certainty' });
    await service.redistill('draft', 'codex');
    expect(readFileSync(join(root, 'draft', 'references', 'sources', 'user-feedback-001.md'), 'utf8')).toContain('less certainty');
    expect(calls[0]?.prompt).toContain('update path');
    writeFileSync(join(root, 'draft', 'SKILL.md'), '「not in source material」');
    writeFileSync(join(root, 'draft', 'QUOTE-GROUNDING.json'), JSON.stringify({ findings: [
      { status: 'ungrounded', quote: 'not in source material' }, { status: 'grounded', quote: 'grounded source' },
    ] }));
    expect(service.output('draft').grounding_flags).toEqual([{ status: 'ungrounded', quote: 'not in source material' }]);
    expect(service.output('draft')).not.toHaveProperty('copyright_blocked');
    const passage = '架空の観測船が雲の向こうを進む。'.repeat(6);
    writeFileSync(join(root, 'draft', 'references', 'sources', 'source.md'), passage);
    writeFileSync(join(root, 'draft', 'references', 'voice.md'), `# 話し方\n${passage}`);
    expect(service.output('draft').copyright_blocked).toBe(true);
  });
});
