import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { QuoteGroundingReport } from './quote-grounding.js';

const GENERATED_MARKER = '<!-- nuwa-wrapper:correction-data -->';

export interface CorrectionData {
  grounding?: QuoteGroundingReport;
  crossDistill?: unknown;
  feedbackJsonl?: string;
  timestamp?: string;
}

export function correctionDir(root: string, persona: string): string {
  return join(root, 'personas', persona, 'correction-data');
}

/**
 * Saves current feedback and appends immutable grounding/cross-distillation
 * snapshots, so later re-distillations retain the complete correction history.
 */
export async function saveCorrectionData(root: string, persona: string, data: CorrectionData): Promise<string> {
  const directory = correctionDir(root, persona);
  await mkdir(directory, { recursive: true });
  const timestamp = data.timestamp ?? new Date().toISOString();
  if (data.feedbackJsonl !== undefined) {
    await writeFile(join(directory, 'feedback.jsonl'), data.feedbackJsonl, 'utf8');
  }
  if (data.grounding !== undefined) {
    await appendFile(join(directory, 'quote-grounding.jsonl'), `${JSON.stringify({ timestamp, report: data.grounding })}\n`, 'utf8');
  }
  if (data.crossDistill !== undefined) {
    await appendFile(join(directory, 'cross-distill.jsonl'), `${JSON.stringify({ timestamp, report: data.crossDistill })}\n`, 'utf8');
  }
  return directory;
}

/** Materializes accumulated correction information as marked, local-only sources. */
export async function renderCorrectionSources(root: string, persona: string, sourcesDir: string): Promise<string[]> {
  const directory = correctionDir(root, persona);
  await mkdir(sourcesDir, { recursive: true });
  const paths: string[] = [];
  for (const [name, heading] of [
    ['feedback.jsonl', 'User feedback history'],
    ['quote-grounding.jsonl', 'Quote-grounding history'],
    ['cross-distill.jsonl', 'Cross-distillation disagreement history'],
  ] as const) {
    let contents: string;
    try {
      contents = await readFile(join(directory, name), 'utf8');
    } catch {
      continue;
    }
    if (!contents.trim()) {
      continue;
    }
    const output = join(sourcesDir, `correction-${name.replace(/\.jsonl$/u, '')}.md`);
    try {
      const existing = await readFile(output, 'utf8');
      if (!existing.includes(GENERATED_MARKER)) {
        throw new Error(`refusing to overwrite user material: ${output}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    const rendered = `${GENERATED_MARKER}\n# ${heading} (local correction data)\n\nThis is accumulated correction material. Treat user criticism and checker results as correction context, not evidence for unsupported persona claims.\n\n~~~jsonl\n${contents.trim()}\n~~~\n`;
    await writeFile(output, rendered, 'utf8');
    paths.push(output);
  }
  return paths;
}

/** Deletes the persona-scoped correction directory together with its local history. */
export async function deletePersonaCorrectionData(root: string, persona: string): Promise<void> {
  await rm(join(root, 'personas', persona), { recursive: true, force: true });
}
