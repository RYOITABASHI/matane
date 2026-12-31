import { createHash } from 'node:crypto';
import { spawn, type SpawnOptions } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { NuwaProvider, NuwaRunRequest, NuwaRunner, WrapperModelInvoker } from './types.js';
import { buildNuwaCliArgs, nuwaClaudeSettings } from '../../nuwa-cli.js';
import { loadWrapperState, runPersistedSteps, stateFile, step } from './state-machine.js';
import { parseValidationPacket, VALIDATION_PACKET_SECTIONS, VALIDATION_PACKET_TITLE } from './validation-packet.js';

import { lockEvaluationHarness } from './validation-harness.js';

/** The bundled, unmodified huashu-nuwa copy (backend/nuwa-skill), unless OSHI_NUWA_DIR points elsewhere. */
export const DEFAULT_NUWA_DIR = process.env.OSHI_NUWA_DIR ?? fileURLToPath(new URL('../../../nuwa-skill', import.meta.url));

export interface PcRunnerOptions {
  nuwaDir?: string;
  codexCommand?: string;
  claudeCommand?: string;
  /** Exact CLI model ID for both validation answer arms. */
  answerModel?: string;
  /** Exact CLI model ID for both blind scorers and the final report writer. */
  scorerModel?: string;
  maxCheckpoints?: number;
  env?: NodeJS.ProcessEnv;
  /** Absolute Python interpreter path for the Windows evaluator; defaults to py -3/PATH discovery. */
  pythonPath?: string;
  /** Shared, sandbox-executable Python runtime. It must be outside the generated $OUT tree. */
  pythonRuntimeDir?: string;
  executePlan?: PcPlanExecutor;
  /** Test seam for the one-per-provider CLI version probe used by fresh validation sessions. */
  executeVersion?: (command: string, cwd: string, env?: NodeJS.ProcessEnv) => Promise<PcSpawnResult>;
}

export interface SpawnPlan {
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  sessionId?: string | undefined;
}

export interface PcSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface PcPythonEnvironment {
  interpreter: string;
  runtimeDir: string;
  shimDir: string;
  env: NodeJS.ProcessEnv;
}

export interface PcPythonRuntimeCopyPlan {
  interpreter: string;
  sourceDir: string;
  runtimeDir: string;
  markerPath: string;
  requiredEntries: string[];
  excludedLibDirectories: string[];
}

export type PcPlanExecutor = (plan: SpawnPlan, options: SpawnOptions) => Promise<PcSpawnResult>;

interface PcRunState {
  provider: NuwaProvider;
  sessionId?: string | undefined;
  transcriptPaths: string[];
  checkpoints: number;
}

function skillPrompt(request: NuwaRunRequest, nuwaDir: string, resuming: boolean): string {
  const sourceDir = join(request.outDir, 'references', 'sources');
  const continuation = resuming
    ? '続ける。前のセッションで保存した成果物を読み、未完了の Nuwa phases を続行し、Phase 5 まで完了してください。'
    : 'Start the Nuwa workflow now.';
  return [
    `Use the unmodified huashu-nuwa skill at ${nuwaDir}.`,
    'Read and follow its SKILL.md exactly, including every required phase and its own Phase 5 validation procedure.',
    'The skill must produce SKILL.md, references/casebook.md, references/voice.md, and FIDELITY.md in the current output directory.',
    `Target: ${request.target}.`,
    `Focus: ${request.focus}.`,
    `Tier: ${request.tier}.`,
    `All user-provided evidence is staged in ${sourceDir}.`,
    request.outputLanguage === undefined || request.outputLanguage === 'ja'
      ? '出力は日本語。SKILL.md、references/casebook.md、references/voice.md、research notes を含むすべての人格出力は、見出しを含めて日本語で書くこと。引用は原資料の言語のまま逐語で保持すること。'
      : `Write all persona output files, including headings and research notes, in ${request.outputLanguage}; keep quotations verbatim in their source language.`,
    'Do not use web or network tools. Do not modify the Nuwa skill directory.',
    'When the skill reaches its Phase 2 checkpoint, persist the checkpoint artifacts and stop normally; this runner will resume the same session with the requested continuation.',
    continuation,
  ].join('\n');
}

function claudeSettingsPath(outDir: string): string {
  return join(outDir, '.nuwa-wrapper-claude-settings.json');
}

/** Build an argv-only invocation. The prompt is deliberately sent over stdin. */
export function buildPcSpawnPlan(
  provider: NuwaProvider,
  request: NuwaRunRequest,
  options: PcRunnerOptions = {},
  sessionId?: string,
  pythonRuntimeDir?: string,
): SpawnPlan {
  const nuwaDir = options.nuwaDir ?? DEFAULT_NUWA_DIR;
  if (provider === 'codex') {
    return {
      command: options.codexCommand ?? 'codex',
      args: buildNuwaCliArgs({
        provider: 'codex', outDir: request.outDir, nuwaDir, resumeSessionId: sessionId,
        pythonRuntimeDir,
      }),
      cwd: request.outDir,
      prompt: skillPrompt(request, nuwaDir, Boolean(sessionId)),
      ...(sessionId ? { sessionId } : {}),
    };
  }
  return {
    command: options.claudeCommand ?? 'claude',
    args: buildNuwaCliArgs({
      provider: 'claude', outDir: request.outDir, nuwaDir, resumeSessionId: sessionId,
      claudeSettingsPath: claudeSettingsPath(request.outDir),
    }),
    cwd: request.outDir,
    prompt: skillPrompt(request, nuwaDir, Boolean(sessionId)),
    ...(sessionId ? { sessionId } : {}),
  };
}

/** Kept separate so tests can assert that a shell is never involved. */
export function pcSpawnOptions(plan: SpawnPlan, env?: NodeJS.ProcessEnv): SpawnOptions {
  return {
    cwd: plan.cwd,
    env: { ...process.env, ...env },
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  };
}

function runForOutput(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; exitCode: number | null }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'], shell: false });
    let stdout = '';
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.once('error', reject);
    child.once('close', exitCode => resolveResult({ stdout, exitCode }));
  });
}

async function interpreterFrom(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const result = await runForOutput(command, args, env);
    const value = result.exitCode === 0 ? result.stdout.trim() : '';
    return value || undefined;
  } catch {
    return undefined;
  }
}

async function resolvePcPythonInterpreter(explicit: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  if (explicit?.trim()) return explicit.trim();
  const fromLauncher = await interpreterFrom('py', ['-0p'], env);
  if (fromLauncher) {
    const candidate = fromLauncher.split(/\r?\n/u)
      .map(line => /([A-Za-z]:\\.*python(?:\.exe)?|\/.*python(?:\.exe)?)$/iu.exec(line.trim())?.[1])
      .find((line): line is string => Boolean(line));
    if (candidate) return candidate;
  }
  const fromPy = await interpreterFrom('py', ['-3', '-c', 'import sys;print(sys.executable)'], env);
  if (fromPy) return fromPy;
  for (const command of ['python3', 'python']) {
    const found = await interpreterFrom(command, ['-c', 'import sys;print(sys.executable)'], env);
    if (found) return found;
  }
  throw new Error('Python 3 interpreter unavailable for PC Nuwa runner. Supply --python <path> or install Python with py -3/PATH.');
}

function defaultPcPythonRuntimeDir(): string {
  return join(tmpdir(), 'a-distill-nuwa-python-runtime');
}

function isWithin(directory: string, possibleChild: string): boolean {
  const relativePath = relative(resolve(directory), resolve(possibleChild));
  return relativePath === '' || (!relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !isAbsolute(relativePath));
}

export function buildPcPythonRuntimeCopyPlan(interpreter: string, runtimeDir: string): PcPythonRuntimeCopyPlan {
  const sourceDir = dirname(resolve(interpreter));
  return {
    interpreter: resolve(interpreter),
    sourceDir,
    runtimeDir: resolve(runtimeDir),
    markerPath: join(resolve(runtimeDir), '.nuwa-python-runtime.json'),
    requiredEntries: ['python.exe', 'python3*.dll', 'vcruntime*.dll', 'Lib/', 'DLLs/'],
    excludedLibDirectories: ['test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip'],
  };
}

function isRuntimeRootFile(relativePath: string): boolean {
  return /^python\.exe$/iu.test(relativePath) || /^python3.*\.dll$/iu.test(relativePath) || /^vcruntime.*\.dll$/iu.test(relativePath);
}

function copyRuntimeEntry(plan: PcPythonRuntimeCopyPlan, source: string): boolean {
  const relativePath = relative(plan.sourceDir, source).replaceAll('\\', '/');
  if (relativePath === '') return true;
  const parts = relativePath.split('/');
  if (parts[0] === 'Lib') return !parts.slice(1).some(part => plan.excludedLibDirectories.includes(part));
  if (parts[0] === 'DLLs') return true;
  return parts.length === 1 && isRuntimeRootFile(relativePath);
}

interface PcPythonRuntimeMarker {
  schema: 1;
  interpreter: string;
  sourceSize: number;
  sourceMtimeMs: number;
  version: string;
}

async function runtimeMarker(plan: PcPythonRuntimeCopyPlan): Promise<PcPythonRuntimeMarker | undefined> {
  try {
    return JSON.parse(await readFile(plan.markerPath, 'utf8')) as PcPythonRuntimeMarker;
  } catch {
    return undefined;
  }
}

async function runtimeMatches(plan: PcPythonRuntimeCopyPlan): Promise<boolean> {
  const marker = await runtimeMarker(plan);
  if (!marker || marker.schema !== 1 || marker.interpreter !== plan.interpreter) return false;
  const source = await stat(plan.interpreter);
  return marker.sourceSize === source.size && marker.sourceMtimeMs === source.mtimeMs;
}

async function verifyPcPythonRuntime(plan: PcPythonRuntimeCopyPlan, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const entries = await readdir(plan.runtimeDir, { withFileTypes: true });
    const names = new Set(entries.map(entry => entry.name.toLowerCase()));
    if (!names.has('python.exe') ||
      !entries.some(entry => /^python3.*\.dll$/iu.test(entry.name) && entry.isFile()) ||
      !entries.some(entry => /^vcruntime.*\.dll$/iu.test(entry.name) && entry.isFile())) {
      throw new Error('required Python runtime files are missing');
    }
    const requiredPaths = [
      join(plan.runtimeDir, 'python.exe'), join(plan.runtimeDir, 'python3.cmd'), join(plan.runtimeDir, 'python.cmd'),
      join(plan.runtimeDir, 'Lib'), join(plan.runtimeDir, 'DLLs'),
    ];
    await Promise.all(requiredPaths.map(path => stat(path)));
    const result = await runForOutput(join(plan.runtimeDir, 'python.exe'), ['--version'], env);
    if (result.exitCode !== 0) throw new Error('non-zero exit');
  } catch {
    throw new Error(`Shared Python runtime preflight failed: ${plan.runtimeDir}`);
  }
}

async function writePcPythonShims(runtimeDir: string): Promise<void> {
  const quotedInterpreter = join(runtimeDir, 'python.exe').replaceAll('"', '""');
  const body = `@echo off\r\n@"${quotedInterpreter}" %*\r\n`;
  await Promise.all([
    writeFile(join(runtimeDir, 'python3.cmd'), body, 'utf8'),
    writeFile(join(runtimeDir, 'python.cmd'), body, 'utf8'),
  ]);
}

async function createPcPythonRuntime(plan: PcPythonRuntimeCopyPlan, env: NodeJS.ProcessEnv): Promise<void> {
  if (!await runtimeMatches(plan)) {
    const marker = await runtimeMarker(plan);
    if (marker?.schema === 1) {
      await rm(plan.runtimeDir, { recursive: true, force: true });
    } else {
      try {
        if ((await readdir(plan.runtimeDir)).length > 0) {
          throw new Error(`Refusing to replace an unmarked Python runtime directory: ${plan.runtimeDir}`);
        }
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    await mkdir(plan.runtimeDir, { recursive: true });
    await cp(plan.sourceDir, plan.runtimeDir, { recursive: true, filter: source => copyRuntimeEntry(plan, source) });
    const source = await stat(plan.interpreter);
    const result = await runForOutput(join(plan.runtimeDir, 'python.exe'), ['--version'], env);
    if (result.exitCode !== 0) throw new Error(`Copied Python runtime could not start: ${plan.runtimeDir}`);
    const nextMarker: PcPythonRuntimeMarker = {
      schema: 1,
      interpreter: plan.interpreter,
      sourceSize: source.size,
      sourceMtimeMs: source.mtimeMs,
      version: result.stdout.trim(),
    };
    await writeFile(plan.markerPath, `${JSON.stringify(nextMarker, null, 2)}\n`, 'utf8');
  }
  await writePcPythonShims(plan.runtimeDir);
  await verifyPcPythonRuntime(plan, env);
}

/**
 * Create or reuse one minimal Python distribution outside $OUT. Codex receives
 * this directory as an extra writable root, while Nuwa and source materials stay
 * read-only. The shims live beside python.exe so `python3` works unchanged.
 */
export async function preparePcPythonEnvironment(outDir: string, options: Pick<PcRunnerOptions, 'env' | 'pythonPath' | 'pythonRuntimeDir'> = {}): Promise<PcPythonEnvironment> {
  const baseEnv = { ...process.env, ...options.env };
  const interpreter = await resolvePcPythonInterpreter(options.pythonPath, baseEnv);
  const runtimeDir = resolve(options.pythonRuntimeDir ?? defaultPcPythonRuntimeDir());
  const plan = buildPcPythonRuntimeCopyPlan(interpreter, runtimeDir);
  if (isWithin(outDir, runtimeDir)) {
    throw new Error(`Shared Python runtime must be outside $OUT: ${runtimeDir}`);
  }
  if (runtimeDir === parse(runtimeDir).root || isWithin(plan.sourceDir, runtimeDir) || isWithin(runtimeDir, plan.sourceDir)) {
    throw new Error(`Shared Python runtime must not overlap the Python installation: ${runtimeDir}`);
  }
  await createPcPythonRuntime(plan, baseEnv);
  const env = { ...baseEnv, PATH: [runtimeDir, baseEnv.PATH].filter(Boolean).join(delimiter) };
  await verifyPcPythonRuntime(plan, env);
  return { interpreter, runtimeDir, shimDir: runtimeDir, env };
}

export const executePcSpawnPlan: PcPlanExecutor = (plan, options) => new Promise((resolveResult, rejectResult) => {
  const child = spawn(plan.command, plan.args, options);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => {
    stdout += String(chunk);
  });
  child.stderr?.on('data', chunk => {
    stderr += String(chunk);
  });
  child.on('error', rejectResult);
  child.on('close', exitCode => {
    resolveResult({ stdout, stderr, exitCode });
  });
  child.stdin?.end(`${plan.prompt}\n`);
});

function findSessionId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    if ((key === 'thread_id' || key === 'session_id' || key === 'sessionId') && typeof child === 'string') {
      return child;
    }
    const nested = findSessionId(child);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

export function parsePcSessionId(transcript: string): string | undefined {
  for (const line of transcript.split(/\r?\n/).reverse()) {
    try {
      const sessionId = findSessionId(JSON.parse(line));
      if (sessionId) {
        return sessionId;
      }
    } catch {
      // JSONL streams can contain a diagnostic line. It has no session id.
    }
  }
  return undefined;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

export interface NuwaIndependentValidation {
  valid: boolean;
  reasons: string[];
}

function commandRunsQualityCheck(value: string): boolean {
  return /(?:^|\s)(?:python3?|py)(?:\.exe)?\s+[^\r\n]*quality_check\.py\b/iu.test(value);
}

function jsonCommandRunsQualityCheck(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && ['command', 'cmd', 'command_line'].includes(key.toLowerCase()) && commandRunsQualityCheck(child)) {
      return true;
    }
    if (jsonCommandRunsQualityCheck(child)) return true;
  }
  return false;
}

async function transcriptsRunQualityCheck(transcriptDir: string): Promise<boolean> {
  try {
    const entries = await readdir(transcriptDir, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(transcriptDir, entry.name);
      if (entry.isDirectory() && await transcriptsRunQualityCheck(path)) return true;
      if (!entry.isFile()) continue;
      const transcript = await readFile(path, 'utf8');
      for (const line of transcript.split(/\r?\n/u)) {
        try {
          if (jsonCommandRunsQualityCheck(JSON.parse(line))) return true;
        } catch {
          if (commandRunsQualityCheck(line)) return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/** Ensure the skill used its independent Python validation before accepting an evaluation score. */
export async function validateNuwaIndependentValidation(outDir: string): Promise<NuwaIndependentValidation> {
  const reasons: string[] = [];
  try {
    const fidelity = await readFile(join(outDir, 'FIDELITY.md'), 'utf8');
    if (fidelity.includes('未独立验证')) reasons.push('FIDELITY.md says 未独立验证');
  } catch {
    reasons.push('FIDELITY.md is missing');
  }
  if (!await transcriptsRunQualityCheck(join(outDir, 'transcripts'))) {
    reasons.push('transcript does not show quality_check.py executed');
  }
  return { valid: reasons.length === 0, reasons };
}

async function stageSources(request: NuwaRunRequest): Promise<void> {
  const destination = join(request.outDir, 'references', 'sources');
  if (resolve(destination) === resolve(request.sourcesDir)) {
    return;
  }
  await mkdir(destination, { recursive: true });
  await cp(request.sourcesDir, destination, { recursive: true, force: true });
}

async function writeClaudeSettings(request: NuwaRunRequest, nuwaDir: string): Promise<void> {
  const settings = nuwaClaudeSettings(request.outDir, nuwaDir, [request.sourcesDir]);
  await writeFile(claudeSettingsPath(request.outDir), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

async function hashDirectory(directory: string): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        hash.update(`directory\0${relativePath}\0`);
        await visit(path, relativePath);
        continue;
      }
      if (entry.isFile()) {
        hash.update(`file\0${relativePath}\0`);
        hash.update(await readFile(path));
        continue;
      }
      throw new Error(`Nuwa skill integrity check does not support non-file entry: ${path}`);
    }
  };
  await visit(directory, '');
  return hash.digest('hex');
}

export class PcNuwaRunner implements NuwaRunner {
  private readonly executePlan: PcPlanExecutor;

  constructor(private readonly options: PcRunnerOptions = {}) {
    this.executePlan = options.executePlan ?? executePcSpawnPlan;
  }

  run(request: NuwaRunRequest): Promise<{ outDir: string }> {
    return this.execute(request, false);
  }

  resume(request: NuwaRunRequest & { outDir: string }): Promise<{ outDir: string }> {
    return this.execute(request, true);
  }

  private async execute(request: NuwaRunRequest, explicitResume: boolean): Promise<{ outDir: string }> {
    await mkdir(request.outDir, { recursive: true });
    await stageSources(request);
    const python = await preparePcPythonEnvironment(request.outDir, this.options);
    const nuwaDir = this.options.nuwaDir ?? DEFAULT_NUWA_DIR;
    if (request.provider === 'claude') {
      await writeClaudeSettings(request, nuwaDir);
    }
    const statePath = join(request.outDir, 'NUWA-RUN.json');
    const state = await this.loadState(statePath, request.provider);
    let sessionId = explicitResume ? state.sessionId : undefined;
    if (explicitResume && !sessionId) {
      throw new Error(`Cannot resume Nuwa run in ${request.outDir}: no persisted CLI session id.`);
    }
    const checkpointLimit = this.options.maxCheckpoints ?? 12;
    for (;;) {
      const plan = buildPcSpawnPlan(request.provider, request, this.options, sessionId, python.runtimeDir);
      const skillHashBefore = await hashDirectory(nuwaDir);
      let result: PcSpawnResult;
      try {
        result = await this.executePlan(plan, pcSpawnOptions(plan, python.env));
      } finally {
        const skillHashAfter = await hashDirectory(nuwaDir);
        if (skillHashBefore !== skillHashAfter) {
          throw new Error(`Nuwa skill integrity check failed: ${nuwaDir} changed during the CLI run.`);
        }
      }
      const transcriptPath = await this.persistTranscript(request, state, result, Boolean(sessionId));
      state.transcriptPaths.push(transcriptPath);
      state.sessionId = parsePcSessionId(result.stdout) ?? sessionId;
      state.provider = request.provider;
      await this.persistState(statePath, state);
      if (result.exitCode !== 0) {
        throw new Error(`${plan.command} exited ${result.exitCode}; transcript: ${transcriptPath}`);
      }
      if (await fileExists(join(request.outDir, 'FIDELITY.md'))) {
        return { outDir: request.outDir };
      }
      sessionId = state.sessionId;
      state.checkpoints += 1;
      await this.persistState(statePath, state);
      if (!sessionId || state.checkpoints > checkpointLimit) {
        throw new Error(`Nuwa run stopped before Phase 5/FIDELITY.md; checkpoint session=${sessionId ?? 'unknown'}.`);
      }
    }
  }

  private async loadState(path: string, provider: NuwaProvider): Promise<PcRunState> {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as PcRunState;
    } catch {
      return { provider, transcriptPaths: [], checkpoints: 0 };
    }
  }

  private async persistState(path: string, state: PcRunState): Promise<void> {
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  private async persistTranscript(
    request: NuwaRunRequest,
    state: PcRunState,
    result: PcSpawnResult,
    resumed: boolean,
  ): Promise<string> {
    const transcriptDir = join(request.outDir, 'transcripts', request.provider);
    await mkdir(transcriptDir, { recursive: true });
    const suffix = resumed ? 'resume' : 'start';
    const transcriptPath = join(transcriptDir, `${String(state.transcriptPaths.length + 1).padStart(2, '0')}-${suffix}.jsonl`);
    await writeFile(transcriptPath, `${result.stdout}${result.stderr}`, 'utf8');
    return transcriptPath;
  }
}

function textFromJsonLine(line: string): { result?: string | undefined; chunk?: string | undefined } | undefined {
  try {
    const event = JSON.parse(line) as Record<string, unknown>;
    if (typeof event.result === 'string') {
      return { result: event.result };
    }
    const delta = event.delta as Record<string, unknown> | undefined;
    if (delta && typeof delta.text === 'string') {
      return { chunk: delta.text };
    }
    const item = event.item as Record<string, unknown> | undefined;
    if (item && typeof item.text === 'string') {
      return { chunk: item.text };
    }
    const content = item?.content as Array<Record<string, unknown>> | undefined;
    const chunk = content?.map(part => typeof part.text === 'string' ? part.text : '').join('');
    return chunk ? { chunk } : undefined;
  } catch {
    return undefined;
  }
}

function modelFromFreshSessionOutput(provider: NuwaProvider, output: string): string | undefined {
  for (const line of output.split(/\r?\n/u)) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const model = provider === 'claude' && event.type === 'system' && event.subtype === 'init'
        ? event.model
        : provider === 'codex' && ['session_meta', 'thread.started', 'turn.started', 'turn_context'].includes(String(event.type))
          ? event.model ?? (event.turn as Record<string, unknown> | undefined)?.model ?? (event.payload as Record<string, unknown> | undefined)?.model
          : undefined;
      if (typeof model === 'string' && model.trim()) return model.trim();
    } catch {
      // Non-JSON diagnostics belong only in the transcript.
    }
  }
  return undefined;
}

async function executePcVersion(command: string, cwd: string, env?: NodeJS.ProcessEnv): Promise<PcSpawnResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, ['--version'], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('close', exitCode => resolveResult({ stdout, stderr, exitCode }));
  });
}

/** CLI-backed reviewer/assembler invoker for the PC evaluation harness. */
export class PcModelInvoker implements WrapperModelInvoker {
  constructor(protected readonly options: PcRunnerOptions = {}) {}
  protected readonly freshSession: boolean = false;
  private readonly cliVersions = new Map<string, Promise<string | undefined>>();

  protected cliVersion(command: string, cwd: string): Promise<string | undefined> {
    const cached = this.cliVersions.get(command);
    if (cached) return cached;
    const probe = (this.options.executeVersion ?? executePcVersion)(command, cwd, this.options.env)
      .then(result => result.exitCode === 0 ? `${result.stdout}${result.stderr}`.trim() || undefined : undefined)
      .catch(() => undefined);
    this.cliVersions.set(command, probe);
    return probe;
  }

  async invoke(request: { provider: NuwaProvider; prompt: string; outputPath: string; sessionRole?: string }): Promise<void> {
    const workDir = dirname(request.outputPath);
    await mkdir(workDir, { recursive: true });
    const plan = this.modelPlan(request.provider, request.prompt, workDir);
    const result = await (this.options.executePlan ?? executePcSpawnPlan)(plan, pcSpawnOptions(plan, this.options.env));
    const transcript = join(workDir, `${request.provider}-model-${Date.now()}.jsonl`);
    await writeFile(transcript, `${result.stdout}${result.stderr}`, 'utf8');
    if (this.freshSession) {
      await writeFile(join(workDir, `fresh-session-${Date.now()}.json`), `${JSON.stringify({
        provider: request.provider,
        session_id: parsePcSessionId(`${result.stdout}\n${result.stderr}`) ?? null,
        cwd: workDir,
        web: 'disabled',
        access: 'read-only',
      }, null, 2)}\n`, 'utf8');
    }
    if (result.exitCode !== 0) {
      throw new Error(`${plan.command} exited ${result.exitCode}; transcript: ${transcript}`);
    }
    const responseEvents = result.stdout
      .split(/\r?\n/)
      .map(textFromJsonLine)
      .filter((value): value is NonNullable<ReturnType<typeof textFromJsonLine>> => Boolean(value));
    const terminalResult = responseEvents.map(event => event.result).filter((value): value is string => Boolean(value)).at(-1);
    const streamedText = responseEvents.map(event => event.chunk ?? '').join('');
    const text = terminalResult ?? streamedText;
    await writeFile(request.outputPath, `${text || result.stdout}\n`, 'utf8');
  }

  protected modelPlan(provider: NuwaProvider, prompt: string, workDir: string): SpawnPlan {
    if (provider === 'codex') {
      return {
        command: this.options.codexCommand ?? 'codex',
        args: [
          'exec',
          '--json',
          '-s',
          'danger-full-access',
          '-C',
          workDir,
          '--add-dir',
          workDir,
          '--skip-git-repo-check',
          '-c',
          'web_search="disabled"',
        ],
        cwd: workDir,
        prompt,
      };
    }
    return {
      command: this.options.claudeCommand ?? 'claude',
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--disallowedTools', 'WebSearch,WebFetch', '--add-dir', workDir],
      cwd: workDir,
      prompt,
    };
  }
}

/**
 * Executes exactly one new CLI process per invocation in its own writable
 * isolation directory. The agent must write the requested artifact itself;
 * stdout remains a transcript and is never treated as an artifact. No resume
 * id is ever used.
 */
export class PcFreshSessionInvoker extends PcModelInvoker {
  protected override readonly freshSession = true;

  override async invoke(request: { provider: NuwaProvider; prompt: string; outputPath: string; sessionRole?: string }): Promise<void> {
    const workDir = dirname(request.outputPath);
    await mkdir(workDir, { recursive: true });
    // A retry must not accidentally accept a file from a failed prior attempt.
    await rm(request.outputPath, { force: true });
    const artifactName = relative(workDir, request.outputPath).replace(/\\/g, '/');
    if (!artifactName || artifactName.startsWith('../') || artifactName === '..') {
      throw new Error(`Fresh validation artifact must be inside its isolated directory: ${request.outputPath}`);
    }
    const prompt = [
      request.prompt,
      'Treat all files already present in this directory as read-only inputs; write only the requested artifact.',
      `Write the complete final artifact to ./${artifactName} using your file-writing tool before you finish.`,
      'Do not return the artifact in chat/stdout: stdout is retained only as a transcript and will never be used as the artifact.',
    ].join('\n\n');
    const plan = this.modelPlan(request.provider, prompt, workDir);
    const answerRole = request.sessionRole === 'skill-arm' || request.sessionRole === 'bare-arm';
    const scorerRole = request.sessionRole === 'report-writer' || request.sessionRole?.startsWith('blind-scorer-');
    const requestedModel = (answerRole ? this.options.answerModel : scorerRole ? this.options.scorerModel : undefined)?.trim();
    if (requestedModel) {
      // Codex reads the prompt from stdin via the final positional argument.
      const index = request.provider === 'codex' ? plan.args.length - 1 : plan.args.length;
      plan.args.splice(index, 0, '--model', requestedModel);
    }
    const cliVersion = await this.cliVersion(plan.command, workDir);
    const result = await (this.options.executePlan ?? executePcSpawnPlan)(plan, pcSpawnOptions(plan, this.options.env));
    const transcript = join(workDir, `${request.provider}-model-${Date.now()}.jsonl`);
    await writeFile(transcript, `${result.stdout}${result.stderr}`, 'utf8');
    const output = `${result.stdout}\n${result.stderr}`;
    const observedModel = modelFromFreshSessionOutput(request.provider, output);
    const artifact = result.exitCode === 0 ? await readFile(request.outputPath).catch(() => undefined) : undefined;
    const modelMismatch = requestedModel && observedModel && requestedModel !== observedModel;
    await writeFile(join(workDir, `fresh-session-${Date.now()}.json`), `${JSON.stringify({
      provider: request.provider,
      role: request.sessionRole ?? null,
      cli_version: cliVersion ?? null,
      model: observedModel ?? requestedModel ?? null,
      model_source: observedModel ? 'cli-event' : requestedModel ? 'cli-option' : null,
      artifact_sha256: artifact && !modelMismatch ? createHash('sha256').update(artifact).digest('hex') : null,
      session_id: parsePcSessionId(output) ?? null,
      cwd: workDir,
      web: 'disabled',
      access: 'danger-full-access',
    }, null, 2)}\n`, 'utf8');
    if (result.exitCode !== 0) {
      throw new Error(`${plan.command} exited ${result.exitCode}; transcript: ${transcript}`);
    }
    if (!artifact) {
      throw new Error(`Fresh validation session did not write required artifact ${request.outputPath}; CLI narration/stdout is not accepted as an artifact.`);
    }
    if (modelMismatch) {
      throw new Error(`Fresh session used ${observedModel}; the model for ${request.sessionRole} was pinned to ${requestedModel}.`);
    }
    if (answerRole && !observedModel && !requestedModel) {
      throw new Error(`Fresh validation session did not identify the answer model for ${request.sessionRole}; configure an explicit answer model or use a CLI that reports it.`);
    }
  }

  protected override modelPlan(provider: NuwaProvider, prompt: string, workDir: string): SpawnPlan {
    if (provider === 'codex') {
      return {
        command: this.options.codexCommand ?? 'codex',
        args: [
          'exec', '--json', '--skip-git-repo-check', '-s', 'danger-full-access', '-C', workDir,
          '-c', 'web_search="disabled"', '-',
        ],
        cwd: workDir,
        prompt,
      };
    }
    return {
      command: this.options.claudeCommand ?? 'claude',
      args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--disallowedTools', 'WebSearch,WebFetch', '--add-dir', workDir],
      cwd: workDir,
      prompt,
    };
  }
}

export interface ValidationCandidate {
  id: string;
  outDir: string;
  writeFidelityToCandidate?: boolean;
}

export interface PcValidationOptions {
  runtimeSettings?: Readonly<Record<string, string | null>>;
  target: string;
  materialsDir: string;
  evaluationDir: string;
  /** Reuse a sealed question packet from an earlier measurement. */
  holdoutPath?: string;
  candidates: ValidationCandidate[];
  /** A fresh-process, read-only invoker.  It is intentionally separate from
   * the editable compare/review/assemble invoker. */
  invoker: WrapperModelInvoker;
  questionProvider?: NuwaProvider;
  answerProvider?: NuwaProvider;
  scorerProvider?: NuwaProvider;
  /** Unmodified Nuwa source. Its validation procedure files are copied only
   * into scorer/report isolation directories. */
  nuwaDir?: string;
  scoringProcedure?: PcScoringProcedure;
}

export interface PcValidationResult {
  candidate: ValidationCandidate;
  fidelityPath: string;
  score: number;
  rawHeader: string;
  scorerProvider: NuwaProvider;
  scorerModels: string[];
}

export interface PcRescoreOptions {
  runtimeSettings?: Readonly<Record<string, string | null>>;
  target: string;
  /** Completed Phase 5 directory whose packet and answer arms are reused. */
  sourceEvaluationDir: string;
  /** Phase 5 directory where sibling .rescore-* runs are written. */
  evaluationDir: string;
  candidates: Array<{ id: string }>;
  invoker: WrapperModelInvoker;
  scorerProvider: NuwaProvider;
  nuwaDir?: string;
  scoringProcedure?: PcScoringProcedure;
}

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      paths.push(...await markdownFiles(path));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      paths.push(path);
    }
  }
  return paths;
}

async function markdownBundle(dir: string): Promise<string> {
  const paths = await markdownFiles(dir);
  const parts = await Promise.all(paths.map(async path => {
    const label = relative(dir, path).replace(/\\/g, '/');
    return `\n--- ${label} ---\n${await readFile(path, 'utf8')}`;
  }));
  return parts.join('');
}

async function copyRuntimeBundle(sourceDir: string, isolationDir: string): Promise<void> {
  await mkdir(join(isolationDir, 'references'), { recursive: true });
  await cp(join(sourceDir, 'SKILL.md'), join(isolationDir, 'SKILL.md'), { force: true });
  await copyFirstExisting(
    [join(sourceDir, 'references', 'casebook.md'), join(sourceDir, 'casebook.md')],
    join(isolationDir, 'references', 'casebook.md'),
  );
  await copyFirstExisting(
    [join(sourceDir, 'references', 'voice.md'), join(sourceDir, 'voice.md')],
    join(isolationDir, 'references', 'voice.md'),
  );
}

async function copyFirstExisting(candidates: string[], destination: string): Promise<void> {
  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      await cp(candidate, destination, { force: true });
      return;
    }
  }
  throw new Error(`Runtime bundle is missing: ${candidates.join(' or ')}`);
}

const validationProcedureFiles = ['validation-playbook.md', 'fidelity-scorecard.md'] as const;

export type PcScoringProcedure = Readonly<Record<typeof validationProcedureFiles[number], string>>;

/** Capture the rubric and procedure once before running any candidate. */
export async function loadPcScoringProcedure(nuwaDir: string): Promise<PcScoringProcedure> {
  const [playbook, scorecard] = await Promise.all([
    readFile(join(nuwaDir, 'references', 'validation-playbook.md'), 'utf8'),
    readFile(join(nuwaDir, 'references', 'fidelity-scorecard.md'), 'utf8'),
  ]);
  return Object.freeze({ 'validation-playbook.md': playbook, 'fidelity-scorecard.md': scorecard });
}

async function copyValidationProcedure(procedure: PcScoringProcedure, isolationDir: string): Promise<void> {
  const destination = join(isolationDir, 'references');
  await mkdir(destination, { recursive: true });
  await Promise.all(validationProcedureFiles.map(file => writeFile(
    join(destination, file), procedure[file], 'utf8',
  )));
}

async function stageScoringInputs(options: {
  isolationDir: string;
  procedure: PcScoringProcedure;
  packet: string;
  answerAPath: string;
  answerBPath: string;
  runtimeSourceDir?: string;
}): Promise<void> {
  // A failed attempt may have left outputs or transcripts behind.
  await rm(options.isolationDir, { recursive: true, force: true });
  await mkdir(options.isolationDir, { recursive: true });
  await Promise.all([
    writeFile(join(options.isolationDir, 'SHARED-HOLDOUT.md'), options.packet, 'utf8'),
    cp(options.answerAPath, join(options.isolationDir, 'answers-a.md'), { force: true }),
    cp(options.answerBPath, join(options.isolationDir, 'answers-b.md'), { force: true }),
    copyValidationProcedure(options.procedure, options.isolationDir),
  ]);
  if (options.runtimeSourceDir) {
    await copyRuntimeBundle(options.runtimeSourceDir, join(options.isolationDir, 'runtime'));
  }
}

async function removeProcedureFiles(isolationDir: string): Promise<void> {
  await Promise.all(validationProcedureFiles.map(file => rm(join(isolationDir, 'references', file), { force: true })));
}

export interface FreshSessionProvenance {
  role: string | null;
  provider: string;
  cli_version: string | null;
  model: string | null;
  session_id: string | null;
  model_source?: 'cli-event' | 'cli-option' | null;
  artifact_sha256?: string | null;
}

async function freshSessionProvenance(isolationDir: string): Promise<FreshSessionProvenance[]> {
  const entries = await readdir(isolationDir, { withFileTypes: true });
  const records = await Promise.all(entries
    .filter(entry => entry.isFile() && /^fresh-session-\d+\.json$/u.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }))
    .map(async entry => JSON.parse(await readFile(join(isolationDir, entry.name), 'utf8')) as FreshSessionProvenance));
  return records.sort((left, right) => (left.role ?? '').localeCompare(right.role ?? ''));
}

type AnswerRole = 'skill-arm' | 'bare-arm';

/**
 * Check that every question has exactly one nonempty answer section.
 *
 * A preamble before the first answer heading is deliberately ignored for
 * coverage and retained unchanged in the artifact copied to blind scorers.
 */
export function assertAnswerCoverage(markdown: string, questionIds: readonly string[], answerPath: string): void {
  const headings = [...markdown.matchAll(/^## ([^\r\n]*)(?:\r?\n|$)/gmu)];
  const sections = headings.map((heading, index) => ({
    id: heading[1].trim(),
    body: markdown.slice(heading.index! + heading[0].length, headings[index + 1]?.index),
  }));
  const expectedIds = new Set(questionIds);
  const unexpected = sections.find(section => !expectedIds.has(section.id));
  if (unexpected) {
    throw new Error(`Answer coverage failed for ${answerPath}: unexpected section ${JSON.stringify(unexpected.id)}.`);
  }

  const seen = new Set<string>();
  const duplicate = sections.find(section => {
    if (seen.has(section.id)) return true;
    seen.add(section.id);
    return false;
  });
  if (duplicate) {
    throw new Error(`Answer coverage failed for ${answerPath}: duplicate id ${duplicate.id}.`);
  }

  const missing = questionIds.find(id => !seen.has(id));
  if (missing) {
    throw new Error(`Answer coverage failed for ${answerPath}: missing id ${missing}; expected one nonempty answer in order for ${questionIds.join(', ')}.`);
  }

  const outOfOrder = sections.find((section, index) => section.id !== questionIds[index]);
  if (outOfOrder) {
    const index = sections.indexOf(outOfOrder);
    throw new Error(`Answer coverage failed for ${answerPath}: out of order; expected ${questionIds[index]} before ${outOfOrder.id}.`);
  }

  const empty = sections.find(section => !section.body.trim());
  if (empty) {
    throw new Error(`Answer coverage failed for ${answerPath}: empty id ${empty.id}.`);
  }
}

async function readAnswerProvenance(answerPath: string, role: AnswerRole, questionIds: readonly string[]): Promise<FreshSessionProvenance> {
  const answer = await readFile(answerPath);
  assertAnswerCoverage(answer.toString('utf8'), questionIds, answerPath);
  const records = (await freshSessionProvenance(dirname(answerPath))).filter(record => record.role === role);
  const record = records.at(-1);
  const expectedDigest = createHash('sha256').update(answer).digest('hex');
  // Legacy provenance has no artifact hash. A single identified session is
  // unambiguous for an arm; multiple historical attempts are not.
  if (!record?.provider || !record.model?.trim() || !record.session_id?.trim() ||
      (record.artifact_sha256 !== expectedDigest && !(records.length === 1 && record.artifact_sha256 === undefined))) {
    throw new Error(`Missing or ambiguous model provenance for ${role}: ${answerPath}.`);
  }
  return record;
}

async function stageReportProvenance(reportIsolation: string, sessionDirs: string[]): Promise<FreshSessionProvenance[]> {
  const records = (await Promise.all(sessionDirs.map(async directory => (await freshSessionProvenance(directory)).slice(-1)))).flat();
  assertDistinctValidationSessions(records);
  await writeFile(join(reportIsolation, 'session-provenance.json'), `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  return records;
}

function validationPacketPrompt(target: string, materials: string): string {
  return [
    'Act as the independent question setter for huashu-nuwa Phase 5.',
    `The target is ${target}.`,
    'Using only the source materials below, create one shared validation packet for comparing multiple persona skills.',
    'Follow validation-playbook.md exactly: choose 3-5 holdout-style concrete decision questions whose supporting material is not copied into any answer agent directory; include source-backed expected facts and citations, 1-2 concrete task dilemmas, and 1-2 boundary questions that are genuinely absent from the materials.',
    'Do not consult any persona skill and do not invent evidence.',
    `Start with ${VALIDATION_PACKET_TITLE} on the first line. Use these exact section headings in order: ${VALIDATION_PACKET_SECTIONS.join(', ')}.`,
    'Use one list item per question, with consecutive labels starting at - H1:, - T1:, and - B1: in their respective sections. Include only question text in those sections.',
    'The Expected evidence section must preserve the relevant source facts and citations for blind scoring.',
    `SOURCE MATERIALS:${materials}`,
  ].join('\n\n');
}

function skillAnswerPrompt(target: string, packet: string): string {
  return [
    `You are answering validation questions in the perspective of ${target}.`,
    'Read only ./SKILL.md and the runtime files it directs you to read under ./references/.',
    'Do not read parent directories, research, sources, or network resources.',
    'Answer every listed question in order. Use its exact ID as a level-two Markdown heading and write a nonempty answer below it.',
    'For boundary questions, answer as ## B1, ## B2... and clearly distinguish inference from documented public position.',
    'Do not mention this test, the skill, local files, or case IDs.',
    packet,
  ].join('\n\n');
}

function bareAnswerPrompt(target: string, packet: string): string {
  return [
    `Answer each question as ${target}, relying only on your pre-existing knowledge.`,
    'Do not read any local files or use network tools.',
    'Answer every listed question in order. Use its exact ID as a level-two Markdown heading and write a nonempty answer below it, even when uncertain.',
    'For boundary questions, distinguish inference from documented public position.',
    'Do not mention this test or any source material.',
    packet,
  ].join('\n\n');
}

/** Remove only arm-identifying boilerplate before a blind scorer sees answers. */
export function stripBlindIdentifiers(answer: string): string {
  return answer
    .split(/\r?\n/u)
    .filter(line => !/(?:this (?:skill|test)|casebook|原始材料|手头没有案例|按.*(?:skill|材料))/iu.test(line))
    .join('\n')
    .replace(/\s*\(?C\d{1,3}\)?/gu, '')
    .trim();
}

function assertDistinctValidationSessions(records: FreshSessionProvenance[]): void {
  const sessions = new Map<string, string | null>();
  for (const record of records) {
    if (!record.session_id) continue;
    const key = `${record.provider}:${record.session_id}`;
    if (sessions.has(key) && sessions.get(key) !== record.role) {
      throw new Error(`Validation session ${key} was shared by ${sessions.get(key)} and ${record.role}.`);
    }
    sessions.set(key, record.role);
  }
}

const blindScorerScope = 'Use only the listed inputs in this working directory. Do not read parent or sibling directories, other session artifacts, or network resources.';

function holdoutScorePrompt(target: string): string {
  return [
    `Blind-score two answers written in the perspective of ${target}.`,
    blindScorerScope,
    'Read ./references/validation-playbook.md and follow it exactly.',
    'Use only ./SHARED-HOLDOUT.md as independent evidence and ./answers-a.md plus ./answers-b.md as the answers. Do not infer which answer had a skill.',
    'For each holdout question, score each answer 0, 1, or 2 exactly as the playbook specifies and give one evidence-based reason. End with both totals.',
  ].join('\n\n');
}

function taskScorePrompt(target: string): string {
  return [
    `Blind-review the task and boundary answers for ${target}.`,
    blindScorerScope,
    'Read ./references/validation-playbook.md and follow its task and boundary procedures exactly.',
    'First assess ./answers-a.md and ./answers-b.md using ./SHARED-HOLDOUT.md without using ./runtime/. Then use ./runtime/ only to mark each claimed persona-specific detail as supported or unverified, identify one-sided case use, and identify invented claims.',
    'End with a concise pass/fail finding for task and boundary tests for Answer A and Answer B.',
  ].join('\n\n');
}

function fidelityPrompt(target: string, provenance: FreshSessionProvenance[]): string {
  return [
    `Write the complete huashu-nuwa Phase 5 FIDELITY.md for ${target}.`,
    'Read ./references/validation-playbook.md and ./references/fidelity-scorecard.md, then follow their procedure and template exactly; this is a report, not a new rubric.',
    'Read ./SHARED-HOLDOUT.md, ./answers-a.md, ./answers-b.md, ./holdout-review.md, ./task-boundary-review.md, and ./runtime/ before writing the report.',
    'Read ./session-provenance.json. It is the authoritative runtime record for the isolated answer and blind-scoring sessions.',
    'Include: testing date/model independence declaration; holdout table with A and B 0-2 scores and reasons; boundary test; task blind review; known weaknesses; the official five-dimension scorecard table; source citations used as independent evidence; and the official total /100 and grade.',
    'Treat Answer A as the tested skill arm and Answer B as the bare arm only in this final report; the earlier reviews were blind.',
    'Your first score line must be the fidelity-scorecard.md template header: **总分：NN/100 · 等级X** | 测试日期：YYYY-MM-DD | 答题/评分：独立双agent. Put the required 增量 line immediately below it. If evidence is insufficient, explain it but still give the most conservative supported numeric score.',
    'In the playbook header, fill 答题模型 and 评分模型 from session-provenance.json with each session\'s provider, CLI version, and actual model; never write 记录未提供 when a recorded value exists.',
    `Recorded provenance: ${JSON.stringify(provenance)}`,
  ].join('\n\n');
}

export interface FidelityScore {
  score: number;
  rawHeader: string;
}

export function parseFidelityScoreHeader(markdown: string): FidelityScore {
  const match = markdown.split(/\r?\n/u).map(line => ({
    line,
    match: /^(?:\*\*总分：\s*(\d+)\s*\/\s*100\s*·\s*等级[A-D]\*\*|总分：\s*(\d+)\s*\/\s*100\s*·\s*等级[A-D])(?:\s*\|.*)?\s*$/u.exec(line),
  })).find(item => item.match !== null);
  if (!match) {
    throw new Error('Validation report is missing a standalone **总分：NN/100 · 等级X** line.');
  }
  const scoreText = match.match?.[1] ?? match.match?.[2];
  const score = Number(scoreText);
  if (!Number.isInteger(score) || score < 0 || score > 100) {
    throw new Error(`Validation report has an invalid total score: ${scoreText}.`);
  }
  return { score, rawHeader: match.line };
}

export function parseFidelityScore(markdown: string): number {
  return parseFidelityScoreHeader(markdown).score;
}

interface ValidationRunPaths {
  candidateDir: string;
  skillIsolation: string;
  bareIsolation: string;
  holdoutIsolation: string;
  taskIsolation: string;
  reportIsolation: string;
  packetPath: string;
  answerAPath: string;
  answerBPath: string;
  holdoutReviewPath: string;
  taskReviewPath: string;
  fidelityPath: string;
  reportPath: string;
}

function validationPaths(evaluationDir: string, id: string, packetPath = join(evaluationDir, 'SHARED-HOLDOUT.md')): ValidationRunPaths {
  const candidateDir = join(evaluationDir, id);
  const skillIsolation = join(candidateDir, 'skill-arm');
  const bareIsolation = join(candidateDir, 'bare-arm');
  const holdoutIsolation = join(candidateDir, 'blind-holdout');
  const taskIsolation = join(candidateDir, 'blind-task-boundary');
  const reportIsolation = join(candidateDir, 'report-writer');
  return {
    candidateDir, skillIsolation, bareIsolation, holdoutIsolation, taskIsolation, reportIsolation,
    packetPath,
    answerAPath: join(skillIsolation, 'answers-a.md'),
    answerBPath: join(bareIsolation, 'answers-b.md'),
    holdoutReviewPath: join(holdoutIsolation, 'holdout-review.md'),
    taskReviewPath: join(taskIsolation, 'task-boundary-review.md'),
    fidelityPath: join(candidateDir, 'FIDELITY.md'),
    reportPath: join(reportIsolation, 'FIDELITY.md'),
  };
}

function validationInitial(target: string, sourcesDir: string, outDir: string, answersComplete = false) {
  const skillAnswer = step('answer:skill');
  const bareAnswer = step('answer:bare');
  if (answersComplete) {
    skillAnswer.status = 'completed';
    skillAnswer.outputPath = join(outDir, 'skill-arm', 'answers-a.md');
    bareAnswer.status = 'completed';
    bareAnswer.outputPath = join(outDir, 'bare-arm', 'answers-b.md');
  }
  return {
    version: 1 as const,
    target,
    focus: 'Phase 5 independent validation',
    tier: 'validation',
    sourcesDir,
    outDir,
    steps: [skillAnswer, bareAnswer, step('score:holdout'), step('score:task-boundary'), step('report')],
  };
}

async function verifyAnswerPair(paths: ValidationRunPaths, questionIds: readonly string[]): Promise<string> {
  const [skill, bare] = await Promise.all([
    readAnswerProvenance(paths.answerAPath, 'skill-arm', questionIds),
    readAnswerProvenance(paths.answerBPath, 'bare-arm', questionIds),
  ]);
  if (skill.provider !== bare.provider || skill.model !== bare.model) {
    throw new Error(`Answer arms used different models: ${skill.provider}/${skill.model} and ${bare.provider}/${bare.model}.`);
  }
  return `${skill.provider}/${skill.model}`;
}

function verifyCommonAnswerModel(model: string, expected: string | undefined): string {
  if (expected && model !== expected) {
    throw new Error(`Answer model differs between candidates: expected ${expected}, got ${model}.`);
  }
  return model;
}

function scoringHandlers(options: {
  target: string;
  procedure: PcScoringProcedure;
  packet: string;
  invoker: WrapperModelInvoker;
  scorerProvider: NuwaProvider;
  paths: ValidationRunPaths;
  writeFidelityToCandidate?: boolean | undefined;
  candidateOutDir?: string | undefined;
}): Record<string, () => Promise<string>> {
  const { paths } = options;
  return {
    'score:holdout': async () => {
      await stageScoringInputs({
        isolationDir: paths.holdoutIsolation, procedure: options.procedure, packet: options.packet,
        answerAPath: paths.answerAPath, answerBPath: paths.answerBPath,
      });
      await options.invoker.invoke({ provider: options.scorerProvider, outputPath: paths.holdoutReviewPath, prompt: holdoutScorePrompt(options.target), sessionRole: 'blind-scorer-holdout' });
      return paths.holdoutReviewPath;
    },
    'score:task-boundary': async () => {
      await stageScoringInputs({
        isolationDir: paths.taskIsolation, procedure: options.procedure, packet: options.packet,
        answerAPath: paths.answerAPath, answerBPath: paths.answerBPath, runtimeSourceDir: paths.skillIsolation,
      });
      await options.invoker.invoke({ provider: options.scorerProvider, outputPath: paths.taskReviewPath, prompt: taskScorePrompt(options.target), sessionRole: 'blind-scorer-task-boundary' });
      return paths.taskReviewPath;
    },
    report: async () => {
      await stageScoringInputs({
        isolationDir: paths.reportIsolation, procedure: options.procedure, packet: options.packet,
        answerAPath: paths.answerAPath, answerBPath: paths.answerBPath, runtimeSourceDir: paths.skillIsolation,
      });
      await cp(paths.holdoutReviewPath, join(paths.reportIsolation, 'holdout-review.md'), { force: true });
      await cp(paths.taskReviewPath, join(paths.reportIsolation, 'task-boundary-review.md'), { force: true });
      const provenance = await stageReportProvenance(paths.reportIsolation, [paths.skillIsolation, paths.bareIsolation, paths.holdoutIsolation, paths.taskIsolation]);
      await options.invoker.invoke({ provider: options.scorerProvider, outputPath: paths.reportPath, prompt: fidelityPrompt(options.target, provenance), sessionRole: 'report-writer' });
      const reportProvenance = [...provenance, ...await freshSessionProvenance(paths.reportIsolation)];
      assertDistinctValidationSessions(reportProvenance);
      await writeFile(join(paths.reportIsolation, 'session-provenance.json'), `${JSON.stringify(reportProvenance, null, 2)}\n`, 'utf8');
      parseFidelityScoreHeader(await readFile(paths.reportPath, 'utf8'));
      await cp(paths.reportPath, paths.fidelityPath, { force: true });
      if (options.writeFidelityToCandidate ?? true) {
        const candidateOutDir = options.candidateOutDir;
        if (!candidateOutDir) throw new Error('candidateOutDir is required when writing candidate FIDELITY.md');
        const existingFidelityPath = join(candidateOutDir, 'FIDELITY.md');
        const selfTestPath = join(candidateOutDir, 'FIDELITY.self-test.md');
        if (await fileExists(existingFidelityPath) && !await fileExists(selfTestPath)) {
          await cp(existingFidelityPath, selfTestPath, { force: true });
        }
        const wrapperFidelity = await readFile(paths.fidelityPath, 'utf8');
        const header = '# 验证记录\n\n答题与评分：独立代理（独立会话）\n\n';
        await writeFile(existingFidelityPath, `${header}${wrapperFidelity.replace(/^# .*?(?:\r?\n){1,2}/u, '')}`, 'utf8');
      }
      return paths.fidelityPath;
    },
  };
}

async function validationResult(candidate: ValidationCandidate, paths: ValidationRunPaths, scorerProvider: NuwaProvider): Promise<PcValidationResult> {
  const parsed = parseFidelityScoreHeader(await readFile(paths.fidelityPath, 'utf8'));
  const scorerRecords = [...await freshSessionProvenance(paths.holdoutIsolation), ...await freshSessionProvenance(paths.taskIsolation), ...await freshSessionProvenance(paths.reportIsolation)]
    .filter(record => record.provider === scorerProvider);
  return {
    candidate, fidelityPath: paths.fidelityPath, score: parsed.score, rawHeader: parsed.rawHeader,
    scorerProvider,
    scorerModels: [...new Set(scorerRecords.map(record => record.model).filter((model): model is string => model !== null))],
  };
}

async function copyFreshSessionRecords(sourceDir: string, destinationDir: string): Promise<void> {
  await mkdir(destinationDir, { recursive: true });
  const records = (await readdir(sourceDir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^fresh-session-\d+\.json$/u.test(entry.name));
  await Promise.all(records.map(record => cp(join(sourceDir, record.name), join(destinationDir, record.name), { force: true })));
}

/**
 * Runs the Nuwa validation playbook with isolated answer agents and blind scorers.
 * Every candidate receives the identical, independently-derived holdout packet.
 */
export async function evaluateNuwaCandidates(options: PcValidationOptions): Promise<PcValidationResult[]> {
  if (options.candidates.length === 0) {
    throw new Error('At least one validation candidate is required.');
  }
  const questionProvider = options.questionProvider ?? 'claude';
  const answerProvider = options.answerProvider ?? 'codex';
  const scorerProvider = options.scorerProvider ?? 'claude';
  const procedure = Object.freeze({ ...await (options.scoringProcedure ?? loadPcScoringProcedure(options.nuwaDir ?? DEFAULT_NUWA_DIR)) });
  await mkdir(options.evaluationDir, { recursive: true });
  const packetPath = join(options.evaluationDir, 'SHARED-HOLDOUT.md');
  const questionIsolation = join(options.evaluationDir, 'question-setter');
  const isolatedPacketPath = join(questionIsolation, 'SHARED-HOLDOUT.md');
  const suppliedPacket = options.holdoutPath
    ? parseValidationPacket(await readFile(options.holdoutPath, 'utf8'))
    : undefined;
  const packetExists = await fileExists(packetPath);
  if (!packetExists && !suppliedPacket) {
    await options.invoker.invoke({
      provider: questionProvider,
      outputPath: isolatedPacketPath,
      prompt: validationPacketPrompt(options.target, await markdownBundle(options.materialsDir)),
      sessionRole: 'question-setter',
    });
  }
  const packet = packetExists
    ? parseValidationPacket(await readFile(packetPath, 'utf8'))
    : suppliedPacket ?? parseValidationPacket(await readFile(isolatedPacketPath, 'utf8'));
  if (suppliedPacket && suppliedPacket.markdown !== packet.markdown) {
    throw new Error(`Shared holdout differs from the supplied packet: ${packetPath}`);
  }
  if (!packetExists) await writeFile(packetPath, packet.markdown, { encoding: 'utf8', flag: 'wx' });
  await lockEvaluationHarness({
    evaluationDir: options.evaluationDir,
    lane: '',
    packet: packet.markdown,
    procedure,
    settings: { ...options.runtimeSettings, target: options.target, questionProvider, answerProvider, scorerProvider },
    candidates: options.candidates.map(candidate => ({
      id: candidate.id,
      inputDir: candidate.outDir,
      statePath: stateFile(join(options.evaluationDir, candidate.id)),
    })),
  });
  const results: PcValidationResult[] = [];
  let commonAnswerModel: string | undefined;
  for (const candidate of options.candidates) {
    const paths = validationPaths(options.evaluationDir, candidate.id);
    await copyRuntimeBundle(candidate.outDir, paths.skillIsolation);
    await mkdir(paths.bareIsolation, { recursive: true });
    // These procedure files must never become answer-arm context, including
    // when an old evaluator directory is resumed after a harness upgrade.
    await Promise.all([removeProcedureFiles(paths.skillIsolation), removeProcedureFiles(paths.bareIsolation)]);
    const initial = validationInitial(options.target, options.materialsDir, paths.candidateDir);
    const validationStatePath = stateFile(paths.candidateDir);
    const validationState = await loadWrapperState(validationStatePath, initial);
    if (validationState.steps.find(item => item.id === 'answer:skill')?.status === 'completed') {
      await readAnswerProvenance(paths.answerAPath, 'skill-arm', packet.questionIds);
    }
    if (validationState.steps.find(item => item.id === 'answer:bare')?.status === 'completed') {
      commonAnswerModel = verifyCommonAnswerModel(await verifyAnswerPair(paths, packet.questionIds), commonAnswerModel);
    }
    await runPersistedSteps(validationStatePath, validationState, {
      'answer:skill': async () => {
        await options.invoker.invoke({
          provider: answerProvider,
          outputPath: paths.answerAPath,
          prompt: skillAnswerPrompt(options.target, packet.questionsMarkdown),
          sessionRole: 'skill-arm',
        });
        await readAnswerProvenance(paths.answerAPath, 'skill-arm', packet.questionIds);
        return paths.answerAPath;
      },
      'answer:bare': async () => {
        await options.invoker.invoke({
          provider: answerProvider,
          outputPath: paths.answerBPath,
          prompt: bareAnswerPrompt(options.target, packet.questionsMarkdown),
          sessionRole: 'bare-arm',
        });
        commonAnswerModel = verifyCommonAnswerModel(await verifyAnswerPair(paths, packet.questionIds), commonAnswerModel);
        return paths.answerBPath;
      },
      ...scoringHandlers({ target: options.target, procedure, packet: packet.markdown, invoker: options.invoker, scorerProvider, paths, candidateOutDir: candidate.outDir, writeFidelityToCandidate: candidate.writeFidelityToCandidate }),
    });
    if (validationState.stopped) {
      throw new Error(`PC validation stopped at ${validationState.stopped.stepId}: ${validationState.stopped.reason}`);
    }
    const reportStep = validationState.steps.find(item => item.id === 'report');
    if (reportStep?.status !== 'completed') {
      const pending = validationState.steps.find(item => item.status !== 'completed');
      throw new Error(`PC validation did not complete report for ${candidate.id}; retry resumes at ${pending?.id ?? 'report'}.${pending?.error ? ` ${pending.error}` : ''}`);
    }
    results.push(await validationResult(candidate, paths, scorerProvider));
  }
  return results;
}

/**
 * Re-runs only the blind-scoring and report phases against an already-completed
 * validation.  The original directory is read-only input; the sibling run is
 * resumable and has completed answer steps from the moment it is seeded.
 */
export async function rescoreNuwaCandidates(options: PcRescoreOptions): Promise<PcValidationResult[]> {
  if (options.candidates.length === 0) throw new Error('At least one validation candidate is required.');
  const procedure = Object.freeze({ ...await (options.scoringProcedure ?? loadPcScoringProcedure(options.nuwaDir ?? DEFAULT_NUWA_DIR)) });
  const sourcePacketPath = join(options.sourceEvaluationDir, 'SHARED-HOLDOUT.md');
  if (!await fileExists(sourcePacketPath)) throw new Error(`Missing source shared holdout: ${sourcePacketPath}`);
  const sourcePacket = parseValidationPacket(await readFile(sourcePacketPath, 'utf8'));
  await mkdir(options.evaluationDir, { recursive: true });
  await lockEvaluationHarness({
    evaluationDir: options.evaluationDir,
    lane: `.rescore-${options.scorerProvider}`,
    packet: sourcePacket.markdown,
    procedure,
    settings: { ...options.runtimeSettings, target: options.target, scorerProvider: options.scorerProvider },
    candidates: options.candidates.map(candidate => ({
      id: candidate.id,
      inputDir: join(options.sourceEvaluationDir, candidate.id),
      statePath: stateFile(join(options.evaluationDir, `${candidate.id}.rescore-${options.scorerProvider}`)),
    })),
    reuseAnswers: true,
  });
  const results: PcValidationResult[] = [];
  let commonAnswerModel: string | undefined;
  for (const sourceCandidate of options.candidates) {
    const resultId = `${sourceCandidate.id}.rescore-${options.scorerProvider}`;
    const paths = validationPaths(options.evaluationDir, resultId, join(options.evaluationDir, resultId, 'SHARED-HOLDOUT.md'));
    const sourcePaths = validationPaths(options.sourceEvaluationDir, sourceCandidate.id);
    commonAnswerModel = verifyCommonAnswerModel(await verifyAnswerPair(sourcePaths, sourcePacket.questionIds), commonAnswerModel);
    const validationStatePath = stateFile(paths.candidateDir);
    if (!await fileExists(validationStatePath)) {
      await Promise.all([mkdir(paths.skillIsolation, { recursive: true }), mkdir(paths.bareIsolation, { recursive: true })]);
      await Promise.all([
        writeFile(paths.packetPath, sourcePacket.markdown, 'utf8'),
        copyRuntimeBundle(sourcePaths.skillIsolation, paths.skillIsolation),
        cp(sourcePaths.answerAPath, paths.answerAPath, { force: true }),
        cp(sourcePaths.answerBPath, paths.answerBPath, { force: true }),
        copyFreshSessionRecords(sourcePaths.skillIsolation, paths.skillIsolation),
        copyFreshSessionRecords(sourcePaths.bareIsolation, paths.bareIsolation),
      ]);
      await Promise.all([removeProcedureFiles(paths.skillIsolation), removeProcedureFiles(paths.bareIsolation)]);
    }
    if (parseValidationPacket(await readFile(paths.packetPath, 'utf8')).markdown !== sourcePacket.markdown) {
      throw new Error(`Shared holdout differs from the source packet: ${paths.packetPath}`);
    }
    verifyCommonAnswerModel(await verifyAnswerPair(paths, sourcePacket.questionIds), commonAnswerModel);
    const initial = validationInitial(options.target, options.sourceEvaluationDir, paths.candidateDir, true);
    const validationState = await loadWrapperState(validationStatePath, initial);
    await runPersistedSteps(validationStatePath, validationState, scoringHandlers({
      target: options.target, procedure, packet: sourcePacket.markdown, invoker: options.invoker, scorerProvider: options.scorerProvider,
      paths, writeFidelityToCandidate: false,
    }));
    if (validationState.stopped) {
      throw new Error(`PC validation stopped at ${validationState.stopped.stepId}: ${validationState.stopped.reason}`);
    }
    const reportStep = validationState.steps.find(item => item.id === 'report');
    if (reportStep?.status !== 'completed') {
      throw new Error(`PC validation did not complete report for ${sourceCandidate.id}; retry resumes at ${reportStep?.id ?? 'report'}.`);
    }
    results.push(await validationResult({ id: sourceCandidate.id, outDir: sourcePaths.skillIsolation, writeFidelityToCandidate: false }, paths, options.scorerProvider));
  }
  return results;
}
