import { createCliEnvironment } from './cli-env.js';
import { withCouncilPythonEnvironment } from './python-env.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { basename } from 'node:path';
import { startClaudeProxy, startCodexProxy } from './claude.js';
import type { Round } from '../core/types.js';
import type { AnswerBody, Packet } from '../packet/types.js';
export { createMcpToolCaller } from './mcp-client.js';

export interface SeatAssignment {
  meeting_id: string;
  round: Round;
  seat_id: string;
  supersedes?: string | null;
}

export interface SeatPrompt extends SeatAssignment {
  prompt: string;
}

export type ToolCaller = (
  name: string, args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export const CLI_PRESETS = {
  codex: { command: 'codex', args: ['exec', '--skip-git-repo-check', '-'] },
  claude: { command: 'claude', args: ['-p'] },
  antigravity: { command: 'agy', args: ['-p'] },
} as const;

export type ExecutionDisposition = 'execution_timeout' | 'execution_error' | 'output_overflow' | 'unparseable_output';

export class CliExecutionError extends Error {
  constructor(readonly disposition: ExecutionDisposition, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CliExecutionError';
  }
}

export const DEFAULT_EXECUTION_BOUNDS = { timeoutMs: 600000, outputLimitBytes: 4194304 } as const;

export interface CliSeatConfig {
  kind: keyof typeof CLI_PRESETS;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  claudeLauncherEnv?: NodeJS.ProcessEnv;
  codexLauncherEnv?: NodeJS.ProcessEnv;
  /** Absolute path of the pinned Codex model catalog (Codex seats only). */
  codexModelCatalog?: string;
  timeoutMs?: number;
  outputLimitBytes?: number;
}

/**
 * The bundled Codex catalog declares code_mode_only for every model, which
 * fails closed on Android because no code-mode host executable can be placed
 * beside the bundled binary. When a pinned catalog is configured, pass it via
 * model_catalog_json so tool calls resolve to direct mode instead. The pair
 * is inserted before a trailing '-' stdin marker so option parsing never
 * depends on argument position, and an explicit model_catalog_json already
 * present in the arguments is left untouched.
 */
export function codexCatalogArgs(config: CliSeatConfig): string[] {
  if (config.kind !== 'codex' || !config.codexModelCatalog) return [];
  return ['-c', `model_catalog_json=${JSON.stringify(config.codexModelCatalog)}`];
}

export function withCodexCatalogArgs(config: CliSeatConfig, args: readonly string[]): string[] {
  const catalog = codexCatalogArgs(config);
  if (catalog.length === 0 || args.some(arg => arg.includes('model_catalog_json'))) return [...args];
  const stdinMarker = args.length - 1;
  if (args[stdinMarker] === '-') return [...args.slice(0, stdinMarker), ...catalog, '-'];
  return [...args, ...catalog];
}

export function formatSeatPrompt(
  { meeting_id, round, seat_id }: SeatAssignment,
  packets: readonly Packet[],
): string {
  const task = round === 'R0' ? '議題に回答してください。' : round === 'R1' ? '凍結された回答を批評してください。' :
    '議長が指定した論点の範囲で回答してください。';
  return [
    `会議: ${meeting_id} / ラウンド: ${round} / 席: ${seat_id}`,
    task,
    '回答は自然文、または次の形の JSON オブジェクトで返してください。',
    '{"body":"回答本文","claims":[{"statement":"主張","reversal_condition":"判断が変わる条件"}]}',
    JSON.stringify(packets, null, 2),
    '',
  ].join('\n');
}

export async function getSeatInput(assignment: SeatAssignment, call: ToolCaller) {
  const args = { meeting_id: assignment.meeting_id, caller_seat_id: assignment.seat_id, view: 'input' };
  const result = await call('council.get_packets', args);
  const { new_packets, delivery_epoch } = result;
  if (!Array.isArray(new_packets) || typeof delivery_epoch !== 'number') {
    throw new Error('council.get_packets did not return seat input and delivery_epoch');
  }
  const packets = new_packets as Packet[];
  const receipt = { delivery_epoch, ack_packet_ids: packets.map(({ header }) => header.packet_id) };
  return {
    receipt,
    prompt: formatSeatPrompt(assignment, packets),
    packets,
    notices: result.notices,
    async acknowledge() {
      if (packets.length > 0) {
        return call('council.get_packets', { ...args, ...receipt });
      }
    },
  };
}

function readAnswer(stdout: string): AnswerBody {
  const content = stdout.trim();
  if (!content) throw new Error('CLI returned an empty answer');

  let json = content;
  if (/^```json[ \t]*\r?\n/i.test(stdout.trimStart())) {
    const block = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(content);
    if (!block) throw new CliExecutionError('unparseable_output', 'Malformed CLI JSON answer fence');
    json = block[1];
  } else if (!content.startsWith('{')) {
    return { body: stdout };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new CliExecutionError('unparseable_output', 'Invalid JSON in structured CLI answer', { cause });
  }
  if (parsed === null || typeof parsed !== 'object' || !('body' in parsed) ||
      typeof parsed.body !== 'string' || !parsed.body.trim()) {
    throw new CliExecutionError('unparseable_output', 'Structured CLI answer must have a nonempty string body');
  }
  if (!('claims' in parsed)) return { body: parsed.body };
  if (!Array.isArray(parsed.claims)) {
    throw new CliExecutionError('unparseable_output', 'Structured CLI answer claims must be an array');
  }
  const claims = parsed.claims.map((claim: unknown) => {
    if (claim === null || typeof claim !== 'object' || Array.isArray(claim)) {
      throw new CliExecutionError('unparseable_output', 'Each CLI claim must be an object');
    }
    const fields: NonNullable<AnswerBody['claims']>[number] = {};
    for (const key of ['statement', 'reversal_condition'] as const) {
      if (!Object.hasOwn(claim, key)) continue;
      const value = (claim as Record<string, unknown>)[key];
      if (value !== null && typeof value !== 'string') {
        throw new CliExecutionError('unparseable_output', `CLI claim ${key} must be a string or null`);
      }
      fields[key] = value;
    }
    return fields;
  });
  return { body: parsed.body, claims };
}

export const CLI_STDERR_TAIL_BYTES = 4096;

export async function runCli(config: CliSeatConfig, prompt: string, signal?: AbortSignal): Promise<string> {
  const result = await runCliProcess(config, prompt, signal);
  if ('error' in result) throw result.error;
  return result.stdout;
}

/** Start a fresh friend session with persistence disabled for the built-in CLI presets. */
export const runFriendCli: typeof runCli = (config, prompt, signal) => {
  if (config.kind === 'codex') {
    const wrapped = basename(config.command ?? '') === 'codex_exec';
    const args = config.args ?? (wrapped ? ['--skip-git-repo-check', '-'] : CLI_PRESETS.codex.args);
    if ((wrapped && args[0] === '--skip-git-repo-check') || args[0] === 'exec') {
      // Friend chat never searches the web. (Skill runs may: the pinned catalog
      // turns use_responses_lite off, which is what made the API reject Codex's
      // web.run tool; see app/scripts/codex-catalog.mjs.)
      const ephemeral = ['--ephemeral', '-c', 'features.memories=false', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"'];
      const sessionArgs = wrapped ? [...ephemeral, ...args] : ['exec', ...ephemeral, ...args.slice(1)];
      return runCli({ ...config, args: sessionArgs }, prompt, signal);
    }
  }
  if (config.kind === 'claude' && config.args === undefined) {
    return runCli({ ...config, args: ['-p', '--no-session-persistence', '--tools', ''] }, prompt, signal);
  }
  return runCli(config, prompt, signal);
};

export async function runCliProcess(config: CliSeatConfig, prompt: string, signal?: AbortSignal): Promise<
  { stdout: string; stderrTail: string } | { error: CliExecutionError; stderrTail: string }
> {
  signal?.throwIfAborted();
  const preset = CLI_PRESETS[config.kind];
  const command = config.command ?? preset.command;
  const args = withCodexCatalogArgs(config, config.args ?? preset.args);
  const { timeoutMs = DEFAULT_EXECUTION_BOUNDS.timeoutMs, outputLimitBytes = DEFAULT_EXECUTION_BOUNDS.outputLimitBytes } = config;
  const deadline = performance.now() + timeoutMs;
  const baseEnv = withCouncilPythonEnvironment(createCliEnvironment(config.env ?? process.env));
  let launcher: Awaited<ReturnType<typeof startClaudeProxy>> | undefined;
  const launcherEnv = config.kind === 'codex' ? config.codexLauncherEnv : config.claudeLauncherEnv;
  if (launcherEnv) {
    const startProxy = config.kind === 'codex' ? startCodexProxy : startClaudeProxy;
    try {
      launcher = await startProxy(createCliEnvironment({ ...baseEnv, ...launcherEnv }), timeoutMs, signal);
    } catch (cause) {
      signal?.throwIfAborted();
      return { error: new CliExecutionError('execution_error', `Could not start ${config.kind === 'codex' ? 'Codex' : 'Claude'} proxy`, { cause }), stderrTail: '' };
    }
  }
  if (signal?.aborted) {
    launcher?.stop();
    signal.throwIfAborted();
  }
  return new Promise(resolve => {
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let termination: CliExecutionError | undefined;

    let stderr = Buffer.alloc(0);

    function settle(result: string | CliExecutionError) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      launcher?.stop();
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      const tail = stderr.toString('utf8');
      const stderrTail = launcher?.redact(tail) ?? tail;
      resolve(typeof result === 'string'
        ? { stdout: launcher?.redact(result) ?? result, stderrTail }
        : { error: result, stderrTail });
    }

    function startError(cause: unknown) {
      const message = (cause as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? `CLI executable not found or working directory missing: ${command}`
        : `Could not start CLI: ${command}`;
      settle(new CliExecutionError('execution_error', message, { cause }));
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      const env = launcher?.env ?? baseEnv;
      delete env.COUNCIL_EXECUTOR_TOKEN;
      child = spawn(command, args, { cwd: config.cwd, env, stdio: 'pipe', detached: true });
    } catch (cause) {
      startError(cause);
      return;
    }
    const group = child.pid === undefined ? undefined : -child.pid;
    function signalGroup(signal: NodeJS.Signals | 0) {
      if (group === undefined) return false;
      try {
        process.kill(group, signal);
        return true;
      } catch (error) {
        // ESRCH is the only failure that confirms the group has exited.
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    }

    function terminate(error: CliExecutionError) {
      if (settled || termination) return;
      termination = error;
      clearTimeout(timeoutTimer);
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalGroup('SIGKILL');
        settle(error);
      }, 5000);
    }

    function cancel() {
      terminate(new CliExecutionError('execution_error', 'CLI execution stopped'));
    }

    function terminateForTimeout() {
      terminate(new CliExecutionError('execution_timeout', `${command} exceeded its ${timeoutMs} ms execution timeout`));
    }

    function checkDeadline() {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        terminateForTimeout();
      } else {
        // Node clamps delays beyond the signed 32-bit range to 1 ms.
        timeoutTimer = setTimeout(checkDeadline, Math.min(Math.ceil(remaining), 2147483647));
      }
    }
    checkDeadline();

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let inputError: Error | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled || termination) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > outputLimitBytes) {
        terminate(new CliExecutionError('output_overflow', `${command} exceeded its ${outputLimitBytes}-byte stdout limit`));
      } else {
        stdout.push(chunk);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const tail = chunk.subarray(-CLI_STDERR_TAIL_BYTES);
      const previousBytes = CLI_STDERR_TAIL_BYTES - tail.length;
      stderr = Buffer.concat([stderr.subarray(Math.max(0, stderr.length - previousBytes)), tail]);
    });
    child.stdin.on('error', (error: Error) => { inputError = error; });
    child.once('error', error => {
      if (!settled && !termination) startError(error);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      if (!termination && performance.now() >= deadline) terminateForTimeout();
      if (termination) {
        // Closed stdio does not imply that descendants in the group have exited.
        if (!signalGroup(0)) settle(termination);
      } else if (code !== 0 || signal) {
        const reason = signal ? `signal ${signal}` : `exit code ${code}`;
        const output = stderr.toString('utf8').trim();
        const tail = launcher?.redact(output) ?? output;
        settle(new CliExecutionError('execution_error', `${command} failed with ${reason}${tail ? `: ${tail}` : ''}`));
      } else if (inputError) {
        settle(new CliExecutionError('execution_error', `Could not send the prompt to ${command}`, { cause: inputError }));
      } else {
        settle(Buffer.concat(stdout, stdoutBytes).toString('utf8'));
      }
    });
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdin.end(prompt, 'utf8');
  });
}

export async function runCliSeat(
  { prompt, meeting_id, round, seat_id, supersedes }: SeatPrompt,
  config: CliSeatConfig,
  call: ToolCaller,
  execute = runCli,
) {
  const answer = readAnswer(await execute(config, prompt));
  return call('council.submit_answer', {
    meeting_id, round, seat_id, ...answer, ...(supersedes === undefined ? {} : { supersedes }),
  });
}
