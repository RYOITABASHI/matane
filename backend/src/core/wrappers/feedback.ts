import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const GENERATED_MARKER = '<!-- nuwa-wrapper:user-criticism -->';

export interface PersonaFeedback {
  timestamp: string;
  targetExcerpt: string;
  comment: string;
}

function feedbackFile(personaDir: string): string {
  return join(personaDir, 'feedback.jsonl');
}

function isFeedback(value: unknown): value is PersonaFeedback {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const item = value as Record<string, unknown>;
  return typeof item.timestamp === 'string'
    && typeof item.targetExcerpt === 'string'
    && typeof item.comment === 'string';
}

async function loadFeedback(personaDir: string): Promise<PersonaFeedback[]> {
  let contents: string;
  try {
    contents = await readFile(feedbackFile(personaDir), 'utf8');
  } catch {
    return [];
  }
  return contents
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map((line, index) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`invalid feedback JSONL record ${index + 1}`);
      }
      if (!isFeedback(parsed)) {
        throw new Error(`invalid feedback JSONL record ${index + 1}`);
      }
      return parsed;
    });
}

function fencedText(value: string): string {
  const longestRun = Math.max(0, ...[...value.matchAll(/~+/gu)].map((match) => match[0].length));
  const fence = '~'.repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${value}\n${fence}`;
}

function renderFeedback(item: PersonaFeedback): string {
  return `${GENERATED_MARKER}\n# User criticism (user supplied)\n\nThis is user criticism for a re-distillation. It is feedback, not evidence for new persona claims. Follow the skill's update path when considering it.\n\n- Timestamp: ${fencedText(item.timestamp)}\n- Target excerpt:\n\n${fencedText(item.targetExcerpt)}\n\n## Comment\n\n${fencedText(item.comment)}\n`;
}

export async function appendFeedback(
  personaDir: string,
  feedback: Omit<PersonaFeedback, 'timestamp'> & { timestamp?: string },
): Promise<void> {
  await mkdir(personaDir, { recursive: true });
  const entry: PersonaFeedback = {
    timestamp: feedback.timestamp ?? new Date().toISOString(),
    targetExcerpt: feedback.targetExcerpt,
    comment: feedback.comment,
  };
  await appendFile(feedbackFile(personaDir), `${JSON.stringify(entry)}\n`, 'utf8');
}

/**
 * Materializes append-only feedback in JSONL order. Existing generated files
 * are updated safely, while a user-owned filename collision is never clobbered.
 */
export async function renderFeedbackSources(personaDir: string, sourcesDir: string): Promise<string[]> {
  await mkdir(sourcesDir, { recursive: true });
  const entries = await loadFeedback(personaDir);
  const paths: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const path = join(sourcesDir, `user-feedback-${String(index + 1).padStart(3, '0')}.md`);
    try {
      const existing = await readFile(path, 'utf8');
      if (!existing.includes(GENERATED_MARKER)) {
        throw new Error(`refusing to overwrite user material: ${path}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    await writeFile(path, renderFeedback(entry), 'utf8');
    paths.push(path);
  }
  return paths;
}
