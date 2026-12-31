import { COPYRIGHT_PROMPT_DIRECTIVE, hasLongVerbatimOverlap } from './core/copyright.js';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { appendFeedback, crossDistill, groundQuotes, persistWrapperState, renderFeedbackSources, saveCorrectionData, deletePersonaCorrectionData, stateFile, WrapperCheckpointError, type NuwaRunner, type WrapperModelInvoker, type WrapperState } from './core/wrappers/index.js';
import type { CliSeatConfig } from './drivers/index.js';
import { startNuwaInvocation, startWrapperModelInvocation, type NuwaInvocation, type NuwaInvocationOptions, type WrapperModelInvocationOptions } from './nuwa-invocation.js';
import {
  hasResearchCheckpointArtifacts,
  mapNuwaOutput,
  nextPhase,
  phaseOfDraft,
  phaseStates,
  placeMaterials,
  provenanceForMaterials,
  recordFailure,
  skillTreeSha256,
  type NuwaDraftState,
  type NuwaPhase,
  type NuwaTarget,
  NUWA_PHASES,
} from './nuwa.js';

type NuwaKind = 'codex' | 'claude';
type NuwaStarter = (options: NuwaInvocationOptions) => Promise<NuwaInvocation>;
type WrapperStarter = (options: WrapperModelInvocationOptions) => Promise<NuwaInvocation>;

function now(): string {
  return new Date().toISOString();
}

function tailLines(lines: string[], next: string): string[] {
  return [...lines, next].slice(-12);
}

function laterPhase(first: NuwaPhase, second: NuwaPhase): NuwaPhase {
  return NUWA_PHASES[Math.max(NUWA_PHASES.indexOf(first), NUWA_PHASES.indexOf(second))]!;
}

function pythonUnavailable(config: CliSeatConfig | undefined): string | undefined {
  const status = (config?.env ?? process.env).COUNCIL_PYTHON_STATUS?.trim();
  return status?.startsWith('python unavailable') ? status : undefined;
}

function isDualDraft(state: NuwaDraftState): boolean {
  return state.mode === 'dual-verification' || state.cross_distill === true;
}

function canStartGeneration(state: NuwaDraftState): boolean {
  return state.mode === 'dual-verification' || state.cross_distill !== true;
}

function requireGenerationAllowed(state: NuwaDraftState): void {
  if (!canStartGeneration(state)) {
    throw { code: 'invalid_state', detail: 'Historical dual draft. Create a new draft to distill with the current method.' };
  }
}

export class NuwaService {
  private readonly states = new Map<string, NuwaDraftState>();
  private readonly running = new Map<string, NuwaInvocation>();
  private readonly completions = new Map<string, Promise<void>>();
  private readonly skillDir: string;
  private readonly startInvocation: NuwaStarter;

  constructor(
    private readonly root: string,
    private readonly configs: Partial<Record<NuwaKind, CliSeatConfig>>,
    skillDir?: string,
    starter: NuwaStarter = startNuwaInvocation,
    private readonly startWrapperInvocation: WrapperStarter = startWrapperModelInvocation,
  ) {
    mkdirSync(root, { recursive: true });
    this.skillDir = skillDir ?? process.env.NUWA_SKILL_PATH ?? this.defaultSkillDir();
    this.startInvocation = starter;
  }

  private defaultSkillDir(): string {
    const bundled = resolve(process.cwd(), 'nuwa-skill');
    return existsSync(join(bundled, 'SKILL.md')) ? bundled : resolve(process.cwd(), 'backend', 'nuwa-skill');
  }

  private out(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/u.test(id)) throw { code: 'not_found' };
    return join(this.root, id);
  }

  private statePath(id: string): string {
    return join(this.out(id), 'nuwa-state.json');
  }

  private save(state: NuwaDraftState): void {
    const out = this.out(state.id);
    mkdirSync(out, { recursive: true });
    const saved = { ...state, updated_at: now() };
    const path = this.statePath(state.id);
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(saved, null, 2), 'utf8');
    renameSync(temporary, path);
    this.states.set(saved.id, saved);
  }

  private load(id: string): NuwaDraftState {
    const cached = this.states.get(id);
    if (cached) return cached;
    const path = this.statePath(id);
    if (!existsSync(path)) throw { code: 'not_found' };
    const state = JSON.parse(readFileSync(path, 'utf8')) as NuwaDraftState;
    // A facade process cannot reattach to a child it did not launch. Keep the
    // draft, make the interruption visible, and offer an explicit resume.
    if (state.status === 'running') {
      state.status = 'failed';
      state.ended_at = now();
      state.final_message = 'Facade restarted while the CLI was running. Resume continues from the persisted draft.';
      this.save(state);
    }
    this.states.set(id, state);
    return state;
  }

  create(id: string, target: NuwaTarget, materials: readonly { name: string; text: string; type?: string; created_at?: string }[], options: { mode?: 'dual-verification' } = {}) {
    const out = this.out(id);
    if (existsSync(this.statePath(id))) throw { code: 'invalid_state', detail: 'A draft with this ID already exists.' };
    mkdirSync(out, { recursive: true });
    placeMaterials(out, materials);
    writeFileSync(join(out, 'target.json'), JSON.stringify(target, null, 2), 'utf8');
    writeFileSync(join(out, 'materials-provenance.json'), JSON.stringify(provenanceForMaterials(materials), null, 2), 'utf8');
    const timestamp = now();
    const state: NuwaDraftState = {
      id,
      target,
      phase: '定题',
      status: 'idle',
      created_at: timestamp,
      updated_at: timestamp,
      transcript_paths: [],
      transcript_tail: [],
      failures: {},
      ...(options.mode === 'dual-verification' ? { mode: options.mode } : {}),
    };
    this.save(state);
    return this.status(id);
  }

  status(id: string) {
    const state = this.load(id);
    const out = this.out(id);
    const detectedPhase = phaseOfDraft(out);
    const liveState = state.status === 'running'
      ? { ...state, phase: laterPhase(state.phase, detectedPhase) }
      : state;
    const elapsedMs = state.started_at
      ? new Date(state.ended_at ?? now()).getTime() - new Date(state.started_at).getTime()
      : 0;
    const estimateMinutes = state.target.tier === '快速' ? 30 : state.target.tier === '标准' ? 90 : 180;
    const dual = isDualDraft(state);
    const generationAllowed = canStartGeneration(state);
    const wrapper = dual ? this.wrapperStatus(out, state.target) : undefined;
    return {
      ...state,
      phase: liveState.phase,
      phases: phaseStates(out, liveState),
      elapsed_ms: Math.max(0, elapsedMs),
      estimate_minutes: estimateMinutes,
      can_resume: generationAllowed && (state.status === 'checkpoint' || state.status === 'failed' || state.status === 'cancelled'),
      can_retry: generationAllowed && (state.status === 'stopped' || state.status === 'failed'),
      transcript: { tail: state.transcript_tail, paths: state.transcript_paths },
      ...(wrapper ? { wrapper } : {}),
      ...(dual ? { fallback_candidates: this.fallbackCandidates(out) } : {}),
    };
  }

  private wrapperStatus(out: string, target: NuwaTarget): WrapperState | undefined {
    const path = stateFile(join(out, 'cross'));
    if (!existsSync(path)) return undefined;
    // The state was written atomically at every transition by the wrapper.
    try { return JSON.parse(readFileSync(path, 'utf8')) as WrapperState; } catch { return undefined; }
  }

  private fallbackCandidates(out: string): Array<'claude' | 'codex'> {
    return (['claude', 'codex'] as const).filter(provider => existsSync(join(out, 'cross', provider, 'SKILL.md')));
  }

  /** Used by the adapter so the wrapper waits for a durable job boundary. */
  async waitForCompletion(id: string): Promise<void> {
    await this.completions.get(id);
  }

  async run(id: string, kind?: NuwaKind, resume = false) {
    const state = this.load(id);
    requireGenerationAllowed(state);
    if (state.mode === 'dual-verification') return this.runCross(state, resume);
    if (!kind) throw { code: 'invalid_argument', detail: 'CLI seat is required for the first run' };
    if (this.running.has(id)) throw { code: 'runner_active' };
    if (state.status === 'stopped') throw { code: 'invalid_state', detail: state.stopped_reason };
    const config = await this.prepareSkillConfig(state, kind);
    const unavailable = pythonUnavailable(config);
    if (unavailable) return this.failForPython(state, unavailable);
    return this.launch(state, kind, resume, resume ? '続ける。Phase 2 の確認後、persisted draft を読んで次の工程を続けてください。' : undefined, config);
  }

  async resume(id: string, kind?: NuwaKind) {
    const state = this.load(id);
    requireGenerationAllowed(state);
    if (state.mode === 'dual-verification') return this.runCross(state, true);
    const selected = kind ?? state.kind;
    if (!selected) throw { code: 'invalid_argument', detail: 'CLI seat is required for the first run' };
    if (this.running.has(id)) throw { code: 'runner_active' };
    const config = await this.prepareSkillConfig(state, selected);
    const unavailable = pythonUnavailable(config);
    if (unavailable) return this.failForPython(state, unavailable);
    return this.launch(state, selected, true, '続ける。Phase 2 の確認後、persisted draft を読んで次の工程を続けてください。', config);
  }

  async retry(id: string, kind?: NuwaKind) {
    const state = this.load(id);
    requireGenerationAllowed(state);
    if (state.mode === 'dual-verification') return this.retryCross(state);
    const selected = kind ?? state.kind;
    if (!selected) throw { code: 'invalid_argument', detail: 'CLI seat is required for retry' };
    const {
      stopped_reason: ignoredStoppedReason,
      stopped: ignoredStopped,
      ended_at: ignoredEndedAt,
      ...retryBase
    } = state;
    const cleared: NuwaDraftState = { ...retryBase, status: 'idle' };
    this.save(cleared);
    const config = await this.prepareSkillConfig(cleared, selected);
    const unavailable = pythonUnavailable(config);
    if (unavailable) return this.failForPython(cleared, unavailable);
    return this.launch(cleared, selected, true, '前回失敗した工程を、persisted draft から手動で再試行してください。', config);
  }

  private failForPython(state: NuwaDraftState, status: string) {
    const failed = recordFailure({ ...state, ended_at: now(), final_message: status }, state.phase, status);
    this.save(failed);
    return this.status(state.id);
  }

  cancel(id: string) {
    const invocation = this.running.get(id);
    if (!invocation) throw { code: 'invalid_state', detail: 'No Nuwa job is running' };
    invocation.cancel();
    return this.status(id);
  }

  private async prepareSkillConfig(state: NuwaDraftState, kind: NuwaKind): Promise<CliSeatConfig> {
    const config = this.configs[kind] ?? { kind };
    state.subagents_status = kind === 'claude'
      ? 'Claude：Task サブエージェントで独立検証'
      : 'Codex：独立した新規セッションでラッパー検証';
    this.save(state);
    return config;
  }

  private async launch(state: NuwaDraftState, kind: NuwaKind, resume: boolean, resumePrompt?: string, config: CliSeatConfig = this.configs[kind] ?? { kind }) {
    const out = this.out(state.id);
    const phase = resume
      ? state.status === 'checkpoint' ? nextPhase(out) : state.phase
      : phaseOfDraft(out);
    const transcriptPath = join(out, 'transcripts', `${Date.now()}-${phase}.ndjson`);
    const {
      ended_at: ignoredEndedAt,
      stopped_reason: ignoredStoppedReason,
      stopped: ignoredStopped,
      checkpoint: ignoredCheckpoint,
      ...runningBase
    } = state;
    const running: NuwaDraftState = {
      ...runningBase,
      phase,
      kind,
      status: 'running',
      started_at: state.started_at ?? now(),
      transcript_paths: [...state.transcript_paths, transcriptPath],
    };
    this.save(running);
    const skillHashBefore = skillTreeSha256(this.skillDir);
    const invocation = await this.startInvocation({
      config,
      out,
      skillDir: this.skillDir,
      target: state.target,
      ...(resume && state.session_id ? { resumeSessionId: state.session_id } : {}),
      ...(resumePrompt ? { prompt: resumePrompt } : {}),
      transcriptPath,
      onOutput: line => {
        const live = this.states.get(state.id);
        if (!live) return;
        this.save({ ...live, transcript_tail: tailLines(live.transcript_tail, line) });
      },
    });
    this.running.set(state.id, invocation);
    const completion = invocation.result.then(async result => {
      this.running.delete(state.id);
      const current = this.load(state.id);
      const phaseAtEnd = laterPhase(current.phase, phaseOfDraft(out));
      if (skillHashBefore !== skillTreeSha256(this.skillDir)) {
        this.save(recordFailure({ ...current, phase: phaseAtEnd, ended_at: now() }, phaseAtEnd,
          `Nuwa skill integrity check failed: ${this.skillDir} changed during the CLI run.`));
        return;
      }
      const withReply: NuwaDraftState = {
        ...current,
        phase: phaseAtEnd,
        ended_at: now(),
        ...(result.sessionId ? { session_id: result.sessionId } : {}),
        ...(result.finalMessage ? { final_message: result.finalMessage } : {}),
      };
      if (result.cancelled) {
        this.save({ ...withReply, status: 'cancelled' });
      } else if (result.exitCode !== 0) {
        this.save(recordFailure(withReply, phaseAtEnd, `CLI exited with code ${result.exitCode}`));
      } else if (hasResearchCheckpointArtifacts(out, state.target.tier)) {
        this.save({
          ...withReply,
          status: 'checkpoint',
          checkpoint: { summary: result.finalMessage || current.transcript_tail.join('\n'), at: now() },
        });
      } else if (phaseAtEnd === '验证') {
        this.save({ ...withReply, status: 'completed' });
        void groundQuotes({ outDir: out, sourcesDir: join(out, 'references', 'sources'), templateDir: this.skillDir, targetName: state.target.name })
          .then(grounding => saveCorrectionData(join(this.root, 'corrections'), state.id, { timestamp: now(), grounding }))
          // Grounding never changes persona artefacts or reverses completion; a later output
          // request simply has no flags if the independently generated report could not be read.
          .catch(() => undefined);
      } else {
        this.save(recordFailure(withReply, phaseAtEnd, 'CLI ended before the skill completed its expected artifact phase'));
      }
    }).catch(error => {
      this.running.delete(state.id);
      const current = this.load(state.id);
      this.save(recordFailure(current, phaseOfDraft(out), error instanceof Error ? error.message : 'CLI could not start'));
    });
    this.completions.set(state.id, completion);
    void completion;
    return this.status(state.id);
  }

  /** Start the wrapper in the background just like a normal durable Nuwa job. */
  private async runCross(state: NuwaDraftState, resume: boolean) {
    if (state.mode !== 'dual-verification') {
      throw { code: 'invalid_state', detail: 'Cross-distillation requires dual-verification mode.' };
    }
    if (!this.configs.claude || !this.configs.codex) {
      throw { code: 'seat_kind_unavailable', detail: 'Cross-distillation requires signed-in Claude and Codex seats.' };
    }
    if (this.running.has(state.id)) throw { code: 'runner_active' };
    const unavailable = pythonUnavailable(this.configs.claude) ?? pythonUnavailable(this.configs.codex);
    if (unavailable) return this.failForPython(state, unavailable);
    const out = this.out(state.id);
    const crossOut = join(out, 'cross');
    const { checkpoint: priorCheckpoint, ...crossBase } = state;
    const running: NuwaDraftState = {
      ...crossBase,
      status: 'running',
      phase: '成形',
      started_at: state.started_at ?? now(),
      ...(resume && priorCheckpoint ? { checkpoint: priorCheckpoint } : {}),
    };
    this.save(running);
    let cancelled = false;
    const completion = crossDistill({
      target: state.target.name,
      focus: state.target.focus,
      tier: state.target.tier,
      sourcesDir: join(out, 'references', 'sources'),
      outDir: crossOut,
      runner: new DeviceNuwaRunner(this.configs, this.skillDir, this.startInvocation),
      invoker: new DeviceWrapperModelInvoker(this.configs, this.startWrapperInvocation),
      templateDir: this.skillDir,
      outputLanguage: state.target.outputLanguage ?? 'ja',
    }).then(async wrapper => {
      this.running.delete(state.id);
      const current = this.load(state.id);
      if (cancelled) {
        this.save({ ...current, status: 'cancelled', ended_at: now() });
      } else if (wrapper.checkpoint) {
        this.save({ ...current, status: 'checkpoint', ended_at: now(), checkpoint: { summary: wrapper.checkpoint.summary, at: now() } });
      } else if (wrapper.stopped) {
        this.save({ ...current, status: 'stopped', ended_at: now(), stopped_reason: wrapper.stopped.reason, stopped: wrapper.stopped.reason });
        // The withheld-section catalogue is criticism for the next
        // re-distillation even when the strict assembly never completes.
        void groundQuotes({ outDir: crossOut, sourcesDir: join(out, 'references', 'sources'), templateDir: this.skillDir, targetName: state.target.name })
          .then(grounding => saveCorrectionData(join(this.root, 'corrections'), state.id, { timestamp: now(), grounding, crossDistill: wrapper }))
          .catch(() => undefined);
      } else if (wrapper.steps.every(item => item.status === 'completed')) {
        this.save({ ...current, status: 'completed', phase: '验证', ended_at: now() });
        void groundQuotes({ outDir: crossOut, sourcesDir: join(out, 'references', 'sources'), templateDir: this.skillDir, targetName: state.target.name })
          .then(grounding => saveCorrectionData(join(this.root, 'corrections'), state.id, { timestamp: now(), grounding, crossDistill: wrapper }))
          .catch(() => undefined);
      } else {
        const failed = wrapper.steps.find(item => item.status === 'failed');
        this.save(recordFailure({ ...current, ended_at: now() }, '成形', failed?.error ?? 'Cross-distillation paused before completion'));
      }
    }).catch(error => {
      this.running.delete(state.id);
      const current = this.load(state.id);
      this.save(recordFailure({ ...current, ended_at: now() }, '成形', error instanceof Error ? error.message : 'Cross-distillation could not start'));
    });
    this.running.set(state.id, { result: completion.then(() => ({ finalMessage: '', exitCode: 0, cancelled })), cancel() { cancelled = true; } });
    this.completions.set(state.id, completion);
    void completion;
    return this.status(state.id);
  }

  private async retryCross(state: NuwaDraftState) {
    const crossOut = join(this.out(state.id), 'cross');
    const wrapper = this.wrapperStatus(this.out(state.id), state.target);
    if (wrapper?.stopped) {
      const stopped = wrapper.steps.find(item => item.id === wrapper.stopped?.stepId);
      if (stopped) {
        stopped.status = 'pending';
        stopped.attempts = 0;
        delete stopped.error;
        delete stopped.started_at;
        delete stopped.ended_at;
      }
      delete wrapper.stopped;
      await persistWrapperState(stateFile(crossOut), wrapper);
    }
    return this.runCross(state, true);
  }

  output(id: string) {
    const state = this.load(id);
    const out = this.out(id);
    const dual = isDualDraft(state);
    const outputDir = dual ? join(out, 'cross') : out;
    const reportPath = join(outputDir, 'QUOTE-GROUNDING.json');
    let grounding_flags: unknown[] = [];
    try {
      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as { findings?: Array<{ status?: string }> };
      grounding_flags = (report.findings ?? []).filter(item => item.status === 'ungrounded' || item.status === 'near-match');
    } catch {
      // An incomplete draft simply has no grounding report yet.
    }
    const output = mapNuwaOutput(outputDir, state.target);
    const sourcesDir = join(out, 'references', 'sources');
    const documents = [output.personality, output.material, output.blind_spots, output.validation].filter(Boolean);
    const copyrightBlocked = existsSync(sourcesDir) && readdirSync(sourcesDir, { withFileTypes: true, recursive: true })
      .filter(entry => entry.isFile())
      .some(entry => {
        const source = readFileSync(join(entry.parentPath, entry.name), 'utf8');
        return documents.some(document => hasLongVerbatimOverlap(document, source));
      });
    return {
      ...output,
      ...(copyrightBlocked ? { copyright_blocked: true } : {}),
      grounding_flags,
      ...(dual ? { cross_distill_summary: crossDistillSummary(outputDir) } : {}),
    };
  }

  /** Preserve a completed individual candidate when cross-distillation has stopped. */
  async selectFallback(id: string, provider: 'claude' | 'codex') {
    const state = this.load(id);
    if (!isDualDraft(state)) throw { code: 'invalid_state', detail: 'This draft is not using cross-distillation.' };
    if (this.running.has(id)) throw { code: 'runner_active' };
    const out = this.out(id);
    const crossOut = join(out, 'cross');
    const candidate = join(crossOut, provider);
    if (!existsSync(join(candidate, 'SKILL.md'))) {
      throw { code: 'invalid_state', detail: `${provider} has not produced a complete candidate.` };
    }
    for (const file of ['SKILL.md', 'FIDELITY.md']) {
      if (existsSync(join(candidate, file))) cpSync(join(candidate, file), join(crossOut, file), { force: true });
    }
    for (const file of ['casebook.md', 'voice.md']) {
      const from = join(candidate, 'references', file);
      if (existsSync(from)) cpSync(from, join(crossOut, 'references', file), { force: true });
    }
    const wrapperPath = stateFile(crossOut);
    const wrapper = this.wrapperStatus(out, state.target);
    if (wrapper) {
      wrapper.fallback = provider;
      await persistWrapperState(wrapperPath, wrapper);
    }
    const grounding = await groundQuotes({ outDir: crossOut, sourcesDir: join(out, 'references', 'sources'), templateDir: this.skillDir, targetName: state.target.name });
    await saveCorrectionData(join(this.root, 'corrections'), id, { timestamp: now(), grounding, crossDistill: { fallback: provider } });
    this.save({ ...state, phase: '验证', status: 'completed', ended_at: now(), final_message: `${provider} candidate saved as fallback.` });
    return this.status(id);
  }

  async appendFeedback(id: string, feedback: { targetExcerpt: string; comment: string }) {
    const out = this.out(id);
    await appendFeedback(out, feedback);
    return { accepted: true };
  }

  /** Materialize append-only criticism, then send the saved skill through its update path. */
  async redistill(id: string, kind?: NuwaKind) {
    const state = this.load(id);
    requireGenerationAllowed(state);
    if (state.mode === 'dual-verification') {
      const out = this.out(id);
      await renderFeedbackSources(out, join(out, 'references', 'sources'));
      const cross = join(out, 'cross');
      // Keep the prior assembled candidate recoverable while starting a fresh
      // dual run; completed WRAPPER-STATE files deliberately never rerun.
      if (existsSync(cross)) renameSync(cross, join(out, `cross-revision-${Date.now()}`));
      return this.runCross(state, false);
    }
    const selected = kind ?? state.kind;
    if (!selected) throw { code: 'invalid_argument', detail: 'CLI seat is required for re-distillation' };
    await renderFeedbackSources(this.out(id), join(this.out(id), 'references', 'sources'));
    const config = await this.prepareSkillConfig(state, selected);
    return this.launch(state, selected, true,
      'ユーザーの違和感・訂正を references/sources/user-feedback-*.md から読み、証拠ではなく更新要求として扱って、huashu-nuwa skill の update path で再蒸留してください。', config);
  }

  async deleteCorrectionData(id: string): Promise<void> {
    await deletePersonaCorrectionData(join(this.root, 'corrections'), id);
  }
}

/**
 * Bridges cross-distill's provider-neutral runner to the same persisted device
 * job implementation used by the single-model flow.  Each candidate is a
 * normal Nuwa draft below `cross/`, so transcripts, session ids, integrity
 * checks and Phase 2 checkpoints survive a facade restart unchanged.
 */
class DeviceNuwaRunner implements NuwaRunner {
  constructor(
    private readonly configs: Partial<Record<NuwaKind, CliSeatConfig>>,
    private readonly skillDir: string,
    private readonly starter: NuwaStarter,
  ) {}

  run(request: { target: string; focus: string; tier: string; sourcesDir: string; outDir: string; provider: string; outputLanguage?: string }) {
    return this.execute(request, false);
  }

  resume(request: { target: string; focus: string; tier: string; sourcesDir: string; outDir: string; provider: string; outputLanguage?: string }) {
    return this.execute(request, true);
  }

  private async execute(request: { target: string; focus: string; tier: string; sourcesDir: string; outDir: string; provider: string; outputLanguage?: string }, resume: boolean) {
    const provider = request.provider as NuwaKind;
    if (provider !== 'claude' && provider !== 'codex') throw new Error(`Unsupported Nuwa provider: ${request.provider}`);
    const root = dirname(request.outDir);
    const id = provider;
    const statePath = join(request.outDir, 'nuwa-state.json');
    const service = new NuwaService(root, this.configs, this.skillDir, this.starter);
    if (!existsSync(statePath)) {
      mkdirSync(join(request.outDir, 'references'), { recursive: true });
      // Source evidence is immutable to the skill; `create` retains this staged copy.
      cpSync(request.sourcesDir, join(request.outDir, 'references', 'sources'), { recursive: true, force: true });
      service.create(id, { name: request.target, focus: request.focus, tier: request.tier as NuwaTarget['tier'], outputLanguage: request.outputLanguage ?? 'ja' }, []);
    }
    if (resume) await service.resume(id, provider); else await service.run(id, provider);
    await service.waitForCompletion(id);
    const status = service.status(id);
    if (status.status === 'checkpoint') {
      throw new WrapperCheckpointError(status.checkpoint?.summary ?? 'Nuwa Phase 2 checkpoint is ready.');
    }
    if (status.status !== 'completed') {
      throw new Error(status.stopped_reason ?? status.final_message ?? `Nuwa ${provider} run ended with ${status.status}`);
    }
    return { outDir: request.outDir };
  }
}

/** Wrapper compare/review/assemble calls use the same signed-in on-device CLIs. */
class DeviceWrapperModelInvoker implements WrapperModelInvoker {
  constructor(
    private readonly configs: Partial<Record<NuwaKind, CliSeatConfig>>,
    private readonly startInvocation: WrapperStarter,
  ) {}

  async invoke(request: { provider: string; prompt: string; outputPath: string }): Promise<void> {
    const provider = request.provider as NuwaKind;
    const config = this.configs[provider];
    if (!config) throw new Error(`No signed-in ${provider} seat is available.`);
    const out = dirname(request.outputPath);
    mkdirSync(out, { recursive: true });
    const transcriptPath = join(out, 'transcripts', 'wrapper', `${provider}-${Date.now()}.ndjson`);
    const invocation = await this.startInvocation({ config, out, prompt: [COPYRIGHT_PROMPT_DIRECTIVE, request.prompt].join('\n\n'), transcriptPath });
    const result = await invocation.result;
    if (result.cancelled) throw new Error(`${provider} wrapper invocation was cancelled`);
    if (result.exitCode !== 0) throw new Error(`${provider} wrapper invocation exited with code ${result.exitCode}`);
    if (!result.finalMessage.trim()) throw new Error(`${provider} wrapper invocation returned no text`);
    writeFileSync(request.outputPath, `${result.finalMessage.trim()}\n`, 'utf8');
  }
}

function crossDistillSummary(outDir: string): { agreements: string[]; disagreements: string[] } {
  try {
    const comparison = JSON.parse(readFileSync(join(outDir, 'CROSS-COMPARE.json'), 'utf8')) as {
      agreements?: Record<string, unknown[]>;
      disagreements?: Record<string, Array<{ id?: string; claim?: string }>>;
    };
    const agreements = Object.entries(comparison.agreements ?? {}).flatMap(([category, items]) =>
      items.map((item, index) => {
        const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
        const label = typeof record.claim === 'string' ? record.claim :
          typeof record.id === 'string' ? record.id : index + 1;
        return `${category}:${label}`;
      }),
    ).slice(0, 8);
    const disagreements = Object.entries(comparison.disagreements ?? {}).flatMap(([category, items]) =>
      items.map((item, index) => `${category}:${item.id ?? item.claim ?? index + 1}`),
    ).slice(0, 8);
    return { agreements, disagreements };
  } catch {
    return { agreements: [], disagreements: [] };
  }
}
