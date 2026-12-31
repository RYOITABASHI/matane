export type NuwaProvider = 'claude' | 'codex' | string;

export interface NuwaRunRequest {
  target: string;
  focus: string;
  tier: string;
  sourcesDir: string;
  outDir: string;
  provider: NuwaProvider;
  /** App-selected language for persona artefacts. Defaults to Japanese. */
  outputLanguage?: 'ja' | string;
}

export interface NuwaRunner {
  run(request: NuwaRunRequest): Promise<{ outDir: string }>;
  resume(request: NuwaRunRequest & { outDir: string }): Promise<{ outDir: string }>;
}

export interface WrapperModelInvoker {
  invoke(request: { provider: NuwaProvider; prompt: string; outputPath: string; sessionRole?: string }): Promise<void>;
}

export interface WrapperStep {
  id: string;
  /** `checkpoint` is a deliberate Phase 2 stop, never a failed attempt. */
  status: 'pending' | 'running' | 'checkpoint' | 'completed' | 'failed';
  attempts: number;
  started_at?: string | undefined;
  ended_at?: string | undefined;
  error?: string | undefined;
  outputPath?: string | undefined;
}

export interface WrapperState {
  version: 1;
  target: string;
  focus: string;
  tier: string;
  sourcesDir: string;
  outDir: string;
  steps: WrapperStep[];
  stopped?: { reason: string; stepId: string };
  checkpoint?: { stepId: string; summary: string };
  /** User-selected intact candidate when the cross pipeline is stopped. */
  fallback?: 'claude' | 'codex';
  /** Durable format used for the assembly artifact. */
  assemblyMethod?: string | undefined;
  /** Evaluation must archive stale dual Phase 5 state before scoring a reassembled skill. */
  phase5InvalidationPending?: 'section-manifest-v3-person-quotes' | 'section-manifest-v4-subsections' | 'redistill' | undefined;
  /** Candidate sections withheld from assembly by the deterministic quote gate. */
  assemblyExclusions?: Array<{
    id: string;
    headingPath: string;
    quotes: Array<{ status: string; text: string }>;
  }> | undefined;
  /** Snapshots retained when a durable wrapper state needs an explicit migration. */
  history?: Array<{
    reason: string;
    migratedAt: string;
    assemblyMethod?: string | undefined;
    stopped?: { reason: string; stepId: string } | undefined;
    steps: WrapperStep[];
    archives?: string[] | undefined;
  }> | undefined;
}

export type JsonRecord = Record<string, unknown>;
