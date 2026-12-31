import { describe, expect, it } from 'vitest';
import { composeLocalPersonaBody, parseLocalPersonaInput } from '../src/core/local-personas.js';

describe('Nuwa local persona artefacts', () => {
  it('keeps the core skill, casebook, and voice references distinct in a runnable persona prompt', () => {
    const persona = parseLocalPersonaInput({
      id: 'local-nuwa',
      name: 'Nuwa persona',
      personality: '# Core skill',
      material: 'source provenance',
      casebook: '# Cases',
      voice: '# Voice',
    });

    const body = composeLocalPersonaBody({
      ...persona,
      created_at: '2026-12-03T00:00:00.000Z',
      updated_at: '2026-12-03T00:00:00.000Z',
    });

    expect(body).toContain('# Core skill');
    expect(body).toContain('## 参照用のケースブック\n# Cases');
    expect(body).toContain('## 参照用の声・原話集\n# Voice');
  });
});
