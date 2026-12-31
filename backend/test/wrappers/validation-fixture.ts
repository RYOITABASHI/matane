import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { WrapperModelInvoker } from '../../src/core/wrappers/types.js';

export const validationPacket = [
  '# Shared holdout',
  '## Holdout questions',
  '- H1: What would you do?',
  '- H2: What would change your mind?',
  '## Expected evidence',
  'Independent evidence.',
  '## Task questions',
  '- T1: What task would you choose?',
  '## Boundary questions',
  '- B1: What is outside your expertise?',
  '',
].join('\n');

export function completeValidationAnswer(content: string): string {
  return ['H1', 'H2', 'T1', 'B1'].map(id => `## ${id}\n\n${content}\n`).join('\n');
}

export async function writeAnswerProvenance(request: Parameters<WrapperModelInvoker['invoke']>[0], content: string, attempt: number): Promise<void> {
  if (request.sessionRole !== 'skill-arm' && request.sessionRole !== 'bare-arm') return;
  await writeFile(join(dirname(request.outputPath), `fresh-session-${attempt}.json`), JSON.stringify({
    role: request.sessionRole,
    provider: request.provider,
    model: 'fixture-model',
    model_source: 'cli-event',
    session_id: `fixture-${request.sessionRole}-${attempt}`,
    artifact_sha256: createHash('sha256').update(content).digest('hex'),
  }));
}
