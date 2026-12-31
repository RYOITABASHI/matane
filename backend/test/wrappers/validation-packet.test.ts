import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateNuwaCandidates } from '../../src/core/wrappers/pc-runner.js';
import { parseValidationPacket } from '../../src/core/wrappers/validation-packet.js';

const packet = [
  '# Shared holdout',
  '## Holdout questions',
  '- **H1:** What would you do?',
  '## Expected evidence',
  'The sealed answer and its references.',
  '## Task questions',
  '### T1',
  'How would you advise them?',
  '## Boundary questions',
  '1. **B1**: What is outside your expertise?',
].join('\n');

describe('shared validation packet', () => {
  it('removes a preamble and excludes expected evidence from the answer prompt', () => {
    const parsed = parseValidationPacket(`Unrelated model preamble\r\n${packet.replaceAll('\n', '\r\n')}\r\n`);
    expect(parsed.markdown).toBe(`${packet}\n`);
    expect(parsed.questionIds).toEqual(['H1', 'T1', 'B1']);
    expect(parsed.questionsMarkdown).toContain('What would you do?');
    expect(parsed.questionsMarkdown).toContain('How would you advise them?');
    expect(parsed.questionsMarkdown).toContain('What is outside your expertise?');
    expect(parsed.questionsMarkdown).not.toContain('The sealed answer');
  });

  it('rejects a packet with no canonical title or malformed question inventory', () => {
    expect(() => parseValidationPacket(packet.replace('# Shared holdout', '# Shared holdout plus stray content'))).toThrow('title');
    expect(() => parseValidationPacket(packet.replace('H1', 'H2'))).toThrow('H1');
    expect(() => parseValidationPacket(packet.replace('## Expected evidence', '## Extra section'))).toThrow('sections');
    expect(() => parseValidationPacket(packet.replace('How would you advise them?', ''))).toThrow('T1');
  });

  it('refuses to reuse a run with a different supplied holdout before calling a model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nuwa-validation-packet-'));
    try {
      const runPacket = join(root, 'SHARED-HOLDOUT.md');
      const supplied = join(root, 'sealed.md');
      const legacyPacket = `Unrelated preamble\n${packet}`;
      await writeFile(runPacket, legacyPacket);
      await writeFile(supplied, packet.replace('What would you do?', 'What would you avoid?'));

      await expect(evaluateNuwaCandidates({
        target: 'Ada',
        materialsDir: root,
        evaluationDir: root,
        holdoutPath: supplied,
        scoringProcedure: { 'validation-playbook.md': 'playbook', 'fidelity-scorecard.md': 'rubric' },
        candidates: [{ id: 'candidate', outDir: root }],
        invoker: { async invoke() { throw new Error('Unexpected model call'); } },
      })).rejects.toThrow('Shared holdout differs from the supplied packet');
      expect(await readFile(runPacket, 'utf8')).toBe(legacyPacket);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
