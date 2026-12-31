import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertCrossDistillComplete, assertJapanesePersonaOutput, buildSectionCatalogue, correctionDir, crossDistill, prepareRedistill, renderCorrectionSources, saveCorrectionData, stateFile, step, validateAssemblyManifest, verifyAssembly } from '../../src/core/wrappers/index.js';
import type { NuwaRunner, WrapperModelInvoker, WrapperState } from '../../src/core/wrappers/types.js';

const validComparison = JSON.stringify({
  agreements: {
    mentalModels: [],
    heuristics: [],
    voice: [],
    boundaries: [],
    casebookEntries: [],
  },
  disagreements: {
    mentalModels: [],
    heuristics: [],
    voice: [],
    boundaries: [],
    casebookEntries: [],
  },
});

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'cross-distill-'));
}

function bundle(quote = 'Source evidence that is long enough to ground exactly'): Record<string, string> {
  return {
    'SKILL.md': `---\nname: ada-perspective\ndescription: test\n---\n\n# Ada · 思维操作系统\n\n## 心智模型\n\n「${quote}」\n`,
    'references/casebook.md': '# Ada · 案例库\n\n## C01 · A traceable decision\n\n- **他做了什么**：Selected a documented action.\n',
    'references/voice.md': '# Ada · 原话库\n\n## 写作时\n\nA voice note without another quotation.\n',
  };
}

async function writeBundle(directory: string, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    const path = join(directory, file);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, content, 'utf8');
  }
}

function assembly(files: Record<string, string>): string {
  void files;
  return JSON.stringify({
    files: {
      'SKILL.md': ['claude:SKILL.md#01', 'claude:SKILL.md#02', 'claude:SKILL.md#03'],
      'references/casebook.md': ['claude:references/casebook.md#01', 'claude:references/casebook.md#02'],
      'references/voice.md': ['claude:references/voice.md#01', 'claude:references/voice.md#02'],
    },
    resolutions: [],
  }, null, 2);
}

function safeAssembly(files: Record<string, string>): string {
  const manifest = JSON.parse(assembly(files)) as { files: Record<string, string[]> };
  manifest.files['SKILL.md'].pop();
  return JSON.stringify(manifest, null, 2);
}

function fakeInvoker(files: Record<string, string>, mutateAssembly?: (value: string) => string): WrapperModelInvoker {
  return {
    async invoke(request) {
      if (request.outputPath.endsWith('CROSS-COMPARE.json')) {
        await writeFile(request.outputPath, validComparison, 'utf8');
        return;
      }
      if (request.outputPath.endsWith('CROSS-ASSEMBLY.raw.md')) {
        await writeFile(request.outputPath, mutateAssembly?.(assembly(files)) ?? assembly(files), 'utf8');
        return;
      }
      await writeFile(request.outputPath, 'No unsupported or contradicted claims found.\n', 'utf8');
    },
  };
}

function fakeRunner(files: Record<string, string>, resumed: string[]): NuwaRunner {
  return {
    async run(request) {
      await writeBundle(request.outDir, files);
      return { outDir: request.outDir };
    },
    async resume(request) {
      resumed.push(request.provider);
      await writeBundle(request.outDir, files);
      return { outDir: request.outDir };
    },
  };
}

function request(root: string, runner: NuwaRunner, invoker: WrapperModelInvoker) {
  return {
    target: 'Ada',
    focus: 'whole persona',
    tier: 'standard',
    sourcesDir: join(root, 'sources'),
    outDir: join(root, 'out'),
    outputLanguage: 'en',
    runner,
    invoker,
  };
}

describe('cross-distillation', () => {
  it('persists a codex-only leg and later resumes the Claude-led flow without rerunning Codex', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle();
    const runs: string[] = [];
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    const runner: NuwaRunner = {
      async run(input) {
        runs.push(`run:${input.provider}`);
        await writeBundle(input.outDir, files);
        return { outDir: input.outDir };
      },
      async resume(input) {
        runs.push(`resume:${input.provider}`);
        await writeBundle(input.outDir, files);
        return { outDir: input.outDir };
      },
    };
    const input = request(root, runner, fakeInvoker(files));

    const codexOnly = await crossDistill({ ...input, codexOnly: true });
    expect(codexOnly.steps).toMatchObject([{ id: 'skill:codex', status: 'completed' }]);
    expect(runs).toEqual(['run:codex']);

    const resumed = await crossDistill(input);
    expect(resumed.steps.every(item => item.status === 'completed')).toBe(true);
    expect(runs).toEqual(['run:codex', 'run:claude']);
    await rm(root, { recursive: true, force: true });
  });

  it('runs both fake provider skills before compare, reciprocal review, and assembly', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle();
    const calls: string[] = [];
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    const runner: NuwaRunner = {
      async run(input) {
        calls.push(`skill:${input.provider}`);
        await writeBundle(input.outDir, files);
        return { outDir: input.outDir };
      },
      async resume() { throw new Error('a new cross-distillation must not resume'); },
    };
    const invoker: WrapperModelInvoker = {
      async invoke(input) {
        calls.push(`${input.provider}:${input.outputPath.split(/[\\/]/u).pop()}`);
        await fakeInvoker(files).invoke(input);
      },
    };
    const state = await crossDistill(request(root, runner, invoker));
    expect(state.steps.every(item => item.status === 'completed')).toBe(true);
    expect(calls).toEqual([
      'skill:claude',
      'skill:codex',
      'codex:CROSS-COMPARE.json',
      'claude:REVIEW-claude.md',
      'codex:REVIEW-codex.md',
      'codex:CROSS-ASSEMBLY.raw.md',
    ]);
    await expect(readFile(join(root, 'out', 'CROSS-DISTILL.md'), 'utf8')).resolves.toContain('Cross-distillation record');
    await rm(root, { recursive: true, force: true });
  });

  it('passes source contents to the models and records exact casebook lineage', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle();
    const prompts: string[] = [];
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), files['SKILL.md'].match(/「(.+)」/u)?.[1] ?? '', 'utf8');
    const invoker = fakeInvoker(files);
    const recordingInvoker: WrapperModelInvoker = {
      async invoke(input) {
        prompts.push(input.prompt);
        await invoker.invoke(input);
      },
    };
    const state = await crossDistill(request(root, fakeRunner(files, []), recordingInvoker));
    const ledger = await readFile(join(root, 'out', 'CROSS-DISTILL.md'), 'utf8');
    expect(state.steps.every(item => item.status === 'completed')).toBe(true);
    expect(prompts[0]).toContain('SOURCE MATERIALS (contents)');
    expect(prompts[0]).toContain('Source evidence that is long enough to ground exactly');
    expect(ledger).toContain('| C01 | A traceable decision | claude, codex |');
    await rm(root, { recursive: true, force: true });
  });

  it('resumes a crashed skill step instead of rerunning it', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const outDir = join(root, 'out');
    const files = bundle();
    const resumed: string[] = [];
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    const crashed: WrapperState = {
      version: 1,
      target: 'Ada',
      focus: 'whole persona',
      tier: 'standard',
      sourcesDir,
      outDir,
      steps: [
        { ...step('skill:claude'), status: 'running' },
        step('skill:codex'),
        step('compare'),
        step('review:claude'),
        step('review:codex'),
        step('assemble'),
        step('verify'),
      ],
    };
    await mkdir(outDir, { recursive: true });
    await writeFile(stateFile(outDir), JSON.stringify(crashed), 'utf8');
    const state = await crossDistill(request(root, fakeRunner(files, resumed), fakeInvoker(files)));
    expect(resumed).toEqual(['claude']);
    expect(state.steps.find(item => item.id === 'skill:claude')?.status).toBe('completed');
    await rm(root, { recursive: true, force: true });
  });

  it('builds a stable catalogue, validates manifests, and concatenates selected source slices byte-for-byte', async () => {
    const root = await temporaryDirectory();
    const files = bundle();
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    await writeBundle(claudeDir, files);
    await writeBundle(codexDir, files);
    const sourcesDir = join(root, 'sources');
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    const first = await buildSectionCatalogue({ claudeDir, codexDir, sourcesDir });
    const second = await buildSectionCatalogue({ claudeDir, codexDir, sourcesDir });
    expect(first.map(({ original, ...item }) => item)).toEqual(second.map(({ original, ...item }) => item));
    expect(first.find(item => item.id === 'claude:SKILL.md#01')).toMatchObject({ headingPath: '(preamble)', charLength: expect.any(Number) });

    const withDisagreement = JSON.stringify({
      ...JSON.parse(validComparison),
      disagreements: { ...JSON.parse(validComparison).disagreements, voice: [{ id: 'voice-01' }] },
    });
    const valid = JSON.parse(assembly(files)) as { resolutions: unknown[] };
    valid.resolutions = [{ id: 'voice-01', category: 'voice', candidateLocations: ['claude:references/voice.md#02'], selected: 'Claude voice', rejected: 'Codex voice', sourceBasis: 'evidence.md' }];
    expect(() => validateAssemblyManifest(JSON.stringify(valid), first, withDisagreement)).not.toThrow();
    const unknown = structuredClone(valid);
    unknown.files['SKILL.md'][1] = 'claude:SKILL.md#99';
    expect(() => validateAssemblyManifest(JSON.stringify(unknown), first, withDisagreement)).toThrow('unknown section id');
    const missing = structuredClone(valid);
    missing.resolutions = [];
    expect(() => validateAssemblyManifest(JSON.stringify(missing), first, withDisagreement)).toThrow('omits disagreement resolutions: voice-01');
    const empty = structuredClone(valid);
    empty.files['references/voice.md'] = [];
    expect(() => validateAssemblyManifest(JSON.stringify(empty), first, withDisagreement)).toThrow('output file is empty: references/voice.md');

    const state = await crossDistill(request(root, fakeRunner(files, []), fakeInvoker(files)));
    expect(state.steps.every(item => item.status === 'completed')).toBe(true);
    for (const file of ['SKILL.md', 'references/casebook.md', 'references/voice.md']) {
      await expect(readFile(join(root, 'out', file))).resolves.toEqual(await readFile(join(root, 'out', 'claude', file)));
    }
    await expect(verifyAssembly({ outDir: join(root, 'out'), sourcesDir, claudeDir: join(root, 'out', 'claude'), codexDir: join(root, 'out', 'codex'), rawAssemblyPath: join(root, 'out', 'CROSS-ASSEMBLY.raw.md'), comparisonPath: join(root, 'out', 'CROSS-COMPARE.json') })).resolves.toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });

  it('migrates a v2 stopped verify state without rerunning earlier wrapper steps', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const outDir = join(root, 'out');
    const files = bundle();
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    await writeBundle(join(outDir, 'claude'), files);
    await writeBundle(join(outDir, 'codex'), files);
    await writeFile(join(outDir, 'CROSS-COMPARE.json'), validComparison, 'utf8');
    await writeFile(join(outDir, 'REVIEW-claude.md'), 'No unsupported or contradicted claims found.\n', 'utf8');
    await writeFile(join(outDir, 'REVIEW-codex.md'), 'No unsupported or contradicted claims found.\n', 'utf8');
    const old: WrapperState = {
      version: 1, target: 'Ada', focus: 'whole persona', tier: 'standard', sourcesDir, outDir, assemblyMethod: 'section-manifest-v2-grounded',
      steps: [
        { ...step('skill:claude'), status: 'completed', outputPath: join(outDir, 'claude') },
        { ...step('skill:codex'), status: 'completed', outputPath: join(outDir, 'codex') },
        { ...step('compare'), status: 'completed' }, { ...step('review:claude'), status: 'completed' }, { ...step('review:codex'), status: 'completed' },
        { ...step('assemble'), status: 'completed', outputPath: join(outDir, 'CROSS-ASSEMBLY.raw.md') },
        { ...step('verify'), status: 'failed', attempts: 2, error: 'old free-text section mismatch' },
      ],
      stopped: { stepId: 'verify', reason: 'step failed 2 times: old free-text section mismatch' },
    };
    await writeFile(stateFile(outDir), JSON.stringify(old), 'utf8');
    const runner: NuwaRunner = {
      async run() { throw new Error('migration must not rerun skills'); },
      async resume() { throw new Error('migration must not resume skills'); },
    };
    const state = await crossDistill(request(root, runner, fakeInvoker(files)));
    expect(state.assemblyMethod).toBe('section-manifest-v4-subsections');
    expect(state.phase5InvalidationPending).toBe('section-manifest-v4-subsections');
    expect(state.history).toHaveLength(1);
    expect(state.history?.[0].assemblyMethod).toBe('section-manifest-v2-grounded');
    expect(state.history?.[0].steps.find(item => item.id === 'verify')).toMatchObject({ attempts: 2, error: 'old free-text section mismatch' });
    expect(state.stopped).toBeUndefined();
    expect(state.steps.every(item => item.status === 'completed')).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it('recovers a process restart while compare was running without rerunning completed provider skills', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const outDir = join(root, 'out');
    const files = bundle();
    const runs: string[] = [];
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    await writeBundle(join(outDir, 'claude'), files);
    await writeBundle(join(outDir, 'codex'), files);
    const interrupted: WrapperState = {
      version: 1, target: 'Ada', focus: 'whole persona', tier: 'standard', sourcesDir, outDir,
      steps: [
        { ...step('skill:claude'), status: 'completed', outputPath: join(outDir, 'claude') },
        { ...step('skill:codex'), status: 'completed', outputPath: join(outDir, 'codex') },
        { ...step('compare'), status: 'running' },
        step('review:claude'), step('review:codex'), step('assemble'), step('verify'),
      ],
    };
    await writeFile(stateFile(outDir), JSON.stringify(interrupted), 'utf8');
    const runner: NuwaRunner = {
      async run(input) { runs.push(`run:${input.provider}`); return { outDir: input.outDir }; },
      async resume(input) { runs.push(`resume:${input.provider}`); return { outDir: input.outDir }; },
    };
    const state = await crossDistill(request(root, runner, fakeInvoker(files)));
    expect(runs).toEqual([]);
    expect(state.steps.every(item => item.status === 'completed')).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it('annotates paraphrase quotes as non-selectable and rejects their manifest selections with the quote', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle('A careful observer notices hidden structures in events');
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'A careful observer sees hidden structures across events.', 'utf8');
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    await writeBundle(claudeDir, files);
    await writeBundle(codexDir, files);
    const catalogue = await buildSectionCatalogue({ claudeDir, codexDir, sourcesDir });
    const paraphrase = catalogue.find(section => section.id === 'claude:SKILL.md#03');
    expect(paraphrase).toMatchObject({ selectable: false, grounding: { classes: { paraphrase: 1 } } });
    expect(paraphrase?.grounding.nonGroundedQuotes[0]).toMatchObject({ status: 'paraphrase', text: 'A careful observer notices hidden structures in events' });
    expect(() => validateAssemblyManifest(assembly(files), catalogue, validComparison)).toThrow('claude:SKILL.md#03 (paraphrase: 「A careful observer notices hidden structures in events」)');
    await rm(root, { recursive: true, force: true });
  });

  it('applies rendered Nuwa template exclusions when constructing the section catalogue', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const templateDir = join(root, 'template');
    const files = bundle('Ada可能会认为');
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    await mkdir(sourcesDir, { recursive: true });
    await mkdir(templateDir, { recursive: true });
    await writeFile(join(templateDir, 'skill-template.md'), '不说「[person]可能会认为」。');
    await writeFile(join(sourcesDir, 'evidence.md'), 'unrelated evidence');
    await writeBundle(claudeDir, files);
    await writeBundle(codexDir, files);
    const catalogue = await buildSectionCatalogue({ claudeDir, codexDir, sourcesDir, templateDir, targetName: 'Ada' });
    expect(catalogue.find(section => section.id === 'claude:SKILL.md#03')).toMatchObject({
      selectable: true,
      grounding: { classes: { 'not-found': 0 } },
    });
    await rm(root, { recursive: true, force: true });
  });

  it('records excluded sections in the ledger and correction state while assembling selectable sections only', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle('A careful observer notices hidden structures in events');
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'A careful observer sees hidden structures across events.', 'utf8');
    const invoker = fakeInvoker(files, () => safeAssembly(files));
    const state = await crossDistill(request(root, fakeRunner(files, []), invoker));
    const ledger = await readFile(join(root, 'out', 'CROSS-DISTILL.md'), 'utf8');
    expect(state.steps.every(item => item.status === 'completed')).toBe(true);
    expect(ledger).toContain('## Sections excluded for ungrounded quotes');
    expect(ledger).toContain('| claude:SKILL.md#03 | Ada · 思维操作系统 / 心智模型 | paraphrase | A careful observer notices hidden structures in events |');
    expect(state.assemblyExclusions).toContainEqual(expect.objectContaining({ id: 'claude:SKILL.md#03', quotes: [expect.objectContaining({ status: 'paraphrase' })] }));
    const correctionRoot = join(root, 'corrections');
    const correctionSources = join(root, 'correction-sources');
    await saveCorrectionData(correctionRoot, 'ada', { timestamp: '2026-01-01T00:00:00.000Z', crossDistill: state });
    await renderCorrectionSources(correctionRoot, 'ada', correctionSources);
    await expect(readFile(join(correctionDir(correctionRoot, 'ada'), 'cross-distill.jsonl'), 'utf8')).resolves.toContain('claude:SKILL.md#03');
    await expect(readFile(join(correctionSources, 'correction-cross-distill.md'), 'utf8')).resolves.toContain('A careful observer notices hidden structures in events');
    await rm(root, { recursive: true, force: true });
  });

  it('fails assembly explicitly when a required output file has no selectable sections', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle();
    files['references/voice.md'] = '「A careful observer notices hidden structures in events」\n';
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly\nA careful observer sees hidden structures across events.', 'utf8');
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    await writeBundle(claudeDir, files);
    await writeBundle(codexDir, files);
    const catalogue = await buildSectionCatalogue({ claudeDir, codexDir, sourcesDir });
    expect(() => validateAssemblyManifest(assembly(files), catalogue, validComparison)).toThrow('assembly cannot produce references/voice.md: all candidate sections are non-selectable because of ungrounded quotes');
    await rm(root, { recursive: true, force: true });
  });

  it('feeds an invalid manifest reason back once, then stops assembly after two failures', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle();
    const prompts: string[] = [];
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    const invoker: WrapperModelInvoker = {
      async invoke(input) {
        if (input.outputPath.endsWith('CROSS-ASSEMBLY.raw.md')) {
          prompts.push(input.prompt);
          await writeFile(input.outputPath, assembly(files).replace('claude:SKILL.md#03', 'claude:SKILL.md#99'), 'utf8');
          return;
        }
        await fakeInvoker(files).invoke(input);
      },
    };
    const input = request(root, fakeRunner(files, []), invoker);
    const first = await crossDistill(input);
    const error = first.steps.find(item => item.id === 'assemble')?.error;
    expect(error).toBe('assembly manifest references unknown section id: claude:SKILL.md#99');
    const second = await crossDistill(input);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(error);
    expect(prompts[1]).toContain('PREVIOUS ASSEMBLY MANIFEST FAILURE');
    expect(second.stopped).toMatchObject({ stepId: 'assemble' });
    await rm(root, { recursive: true, force: true });
  });

  it('refuses to evaluate a state with a failed or stopped cross-distillation step', () => {
    const state: WrapperState = {
      version: 1, target: 'Ada', focus: 'whole persona', tier: 'standard', sourcesDir: 'sources', outDir: 'out',
      steps: [{ ...step('verify'), status: 'failed', attempts: 1, error: 'section mismatch' }],
      stopped: { stepId: 'verify', reason: 'step failed twice' },
    };
    expect(() => assertCrossDistillComplete(state)).toThrow('Refusing grounding/evaluation of partial dual output');
  });

  it('rejects an invented casebook entry even when it uses an existing case ID', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    const candidate = bundle();
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'Source evidence that is long enough to ground exactly', 'utf8');
    await writeBundle(join(outDir, 'claude'), candidate);
    await writeBundle(join(outDir, 'codex'), candidate);
    await writeBundle(outDir, {
      ...candidate,
      'references/casebook.md': '# Ada · 案例库\n\n## C01 · A traceable decision\n\n- **他做了什么**：Invented action that neither candidate contains.\n',
    });
    const rawAssemblyPath = join(outDir, 'CROSS-ASSEMBLY.raw.md');
    const comparisonPath = join(outDir, 'CROSS-COMPARE.json');
    await writeFile(rawAssemblyPath, assembly(candidate), 'utf8');
    await writeFile(comparisonPath, validComparison, 'utf8');
    await expect(verifyAssembly({
      outDir,
      sourcesDir,
      claudeDir: join(outDir, 'claude'),
      codexDir: join(outDir, 'codex'),
      rawAssemblyPath,
      comparisonPath,
    })).rejects.toThrow('not a verbatim selection');
    await rm(root, { recursive: true, force: true });
  });

  it('rejects Chinese persona prose but accepts Chinese quotations inside Japanese output', async () => {
    const root = await temporaryDirectory();
    const chinese = bundle();
    await writeBundle(root, chinese);
    await expect(assertJapanesePersonaOutput(root)).rejects.toThrow('output language is not Japanese: SKILL.md');
    await writeBundle(root, {
      'SKILL.md': '# 人物\n\n## 判断\n\n資料を読み、前提を分けて考える。\n\n「我是中文原话」\n',
      'references/casebook.md': '# 事例\n\n## C01\n\n判断の根拠を記録する。\n',
      'references/voice.md': '# 声\n\n## 表現\n\n短く具体的に話す。\n',
    });
    await expect(assertJapanesePersonaOutput(root)).resolves.toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });

  it('catalogues ### subsections as exact units, enforces the parent head, and verifies their assembly', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const files = bundle();
    files['SKILL.md'] = `---\nname: ada\n---\n\n# Ada\n\n## 判断\n\n頭の説明。\n\n### 手順A\n\n最初の手順。\n\n### 手順B\n\n次の手順。\n`;
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'evidence.md'), 'evidence', 'utf8');
    const claudeDir = join(root, 'claude'); const codexDir = join(root, 'codex');
    await writeBundle(claudeDir, files); await writeBundle(codexDir, files);
    const catalogue = await buildSectionCatalogue({ claudeDir, codexDir, sourcesDir });
    const skillUnits = catalogue.filter(unit => unit.provider === 'claude' && unit.file === 'SKILL.md');
    const head = skillUnits.find(unit => unit.unitType === 'head');
    const subsections = skillUnits.filter(unit => unit.unitType === 'subsection');
    expect(head).toBeDefined(); expect(subsections).toHaveLength(2);
    expect([head!, ...subsections].map(unit => unit.original).join('')).toContain('## 判断\n\n頭の説明。\n\n### 手順A');
    const manifest = {
      files: {
        'SKILL.md': skillUnits.map(unit => unit.id),
        'references/casebook.md': ['claude:references/casebook.md#01', 'claude:references/casebook.md#02'],
        'references/voice.md': ['claude:references/voice.md#01', 'claude:references/voice.md#02'],
      }, resolutions: [],
    };
    expect(() => validateAssemblyManifest(JSON.stringify(manifest), catalogue, validComparison)).not.toThrow();
    const withoutHead = structuredClone(manifest);
    withoutHead.files['SKILL.md'] = withoutHead.files['SKILL.md'].filter(id => id !== head?.id);
    expect(() => validateAssemblyManifest(JSON.stringify(withoutHead), catalogue, validComparison)).toThrow('subsection requires its parent head selected first');
    const outDir = join(root, 'out'); await writeBundle(outDir, files);
    const rawAssemblyPath = join(outDir, 'CROSS-ASSEMBLY.raw.md'); const comparisonPath = join(outDir, 'CROSS-COMPARE.json');
    await writeFile(rawAssemblyPath, JSON.stringify(manifest), 'utf8'); await writeFile(comparisonPath, validComparison, 'utf8');
    await expect(verifyAssembly({ outDir, sourcesDir, claudeDir, codexDir, rawAssemblyPath, comparisonPath })).resolves.toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });

  it('archives only the re-distilled leg and downstream files while leaving Claude intact', async () => {
    const root = await temporaryDirectory(); const outDir = join(root, 'out'); const files = bundle();
    await writeBundle(join(outDir, 'claude'), files); await writeBundle(join(outDir, 'codex'), files); await writeBundle(outDir, files);
    for (const file of ['CROSS-COMPARE.json', 'REVIEW-claude.md', 'REVIEW-codex.md', 'CROSS-ASSEMBLY.raw.md']) await writeFile(join(outDir, file), '{}', 'utf8');
    const state: WrapperState = { version: 1, target: 'Ada', focus: 'all', tier: 'standard', sourcesDir: join(root, 'sources'), outDir, assemblyMethod: 'section-manifest-v4-subsections', steps: ['skill:claude', 'skill:codex', 'compare', 'review:claude', 'review:codex', 'assemble', 'verify'].map(id => ({ ...step(id), status: 'completed' })) };
    await writeFile(stateFile(outDir), JSON.stringify(state), 'utf8');
    const reset = await prepareRedistill({ outDir, provider: 'codex', stamp: 'fixed' });
    expect(reset.steps.find(item => item.id === 'skill:claude')?.status).toBe('completed');
    expect(reset.steps.find(item => item.id === 'skill:codex')?.status).toBe('pending');
    expect(await readFile(join(outDir, 'claude', 'SKILL.md'), 'utf8')).toContain('Ada');
    await expect(readFile(join(outDir, 'codex.pre-redistill-fixed', 'INVALIDATED.md'), 'utf8')).resolves.toContain('--redistill codex');
    await expect(readFile(join(outDir, 'archive-fixed', 'CROSS-COMPARE.json'), 'utf8')).resolves.toBe('{}');
    expect(reset.history?.at(-1)?.archives).toEqual(expect.arrayContaining(['codex.pre-redistill-fixed', 'archive-fixed']));
    await rm(root, { recursive: true, force: true });
  });

  it('stops a Japanese language-gate failure immediately for a re-distilled leg', async () => {
    const root = await temporaryDirectory(); const sourcesDir = join(root, 'sources'); const files = bundle();
    await mkdir(sourcesDir, { recursive: true }); await writeFile(join(sourcesDir, 'evidence.md'), 'evidence', 'utf8');
    const state = await crossDistill({ ...request(root, fakeRunner(files, []), fakeInvoker(files)), outputLanguage: 'ja', codexOnly: true, redistillProvider: 'codex' });
    expect(state.steps[0]).toMatchObject({ id: 'skill:codex', status: 'failed', attempts: 1 });
    expect(state.stopped).toMatchObject({ stepId: 'skill:codex', reason: expect.stringContaining('output language is not Japanese: SKILL.md') });
    await rm(root, { recursive: true, force: true });
  });
});
