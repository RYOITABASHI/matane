import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
export const MAX_STEP_FAILURES = 2;
function now() {
    return new Date().toISOString();
}
/** A model skill reached Nuwa's intentional Phase 2 user checkpoint. */
export class WrapperCheckpointError extends Error {
    summary;
    constructor(summary) {
        super('Nuwa Phase 2 checkpoint');
        this.summary = summary;
        this.name = 'WrapperCheckpointError';
    }
}
/** A deterministic guard failed in an operator-requested re-distillation. */
export class WrapperImmediateStopError extends Error {
    constructor(message) {
        super(message);
        this.name = 'WrapperImmediateStopError';
    }
}
export async function loadWrapperState(path, initial) {
    try {
        const contents = await readFile(path, 'utf8');
        return JSON.parse(contents);
    }
    catch {
        await persistWrapperState(path, initial);
        return initial;
    }
}
export async function persistWrapperState(path, state) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}
export async function runPersistedSteps(statePath, state, handlers) {
    await persistWrapperState(statePath, state);
    for (const step of state.steps) {
        if (step.status === 'completed') {
            continue;
        }
        if (state.stopped) {
            break;
        }
        step.status = 'running';
        step.started_at = now();
        delete step.ended_at;
        await persistWrapperState(statePath, state);
        try {
            const outputPath = await handlers[step.id]?.();
            step.outputPath = outputPath ?? step.outputPath;
            step.status = 'completed';
            step.ended_at = now();
            delete step.error;
            if (state.checkpoint?.stepId === step.id)
                delete state.checkpoint;
            await persistWrapperState(statePath, state);
        }
        catch (error) {
            if (error instanceof WrapperCheckpointError) {
                step.status = 'checkpoint';
                step.ended_at = now();
                delete step.error;
                state.checkpoint = { stepId: step.id, summary: error.summary };
                await persistWrapperState(statePath, state);
                break;
            }
            step.attempts += 1;
            step.status = 'failed';
            step.ended_at = now();
            step.error = error instanceof Error ? error.message : String(error);
            await persistWrapperState(statePath, state);
            if (error instanceof WrapperImmediateStopError || step.attempts >= MAX_STEP_FAILURES) {
                state.stopped = {
                    stepId: step.id,
                    reason: error instanceof WrapperImmediateStopError ? step.error : `step failed ${step.attempts} times: ${step.error}`,
                };
                await persistWrapperState(statePath, state);
                break;
            }
            break;
        }
    }
    return state;
}
export function step(id) {
    return { id, status: 'pending', attempts: 0 };
}
export function stateFile(outDir) {
    return join(outDir, 'WRAPPER-STATE.json');
}
