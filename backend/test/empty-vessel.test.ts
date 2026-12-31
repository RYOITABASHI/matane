import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalPersonaStore, parseLocalPersonaInput } from '../src/core/local-personas.js';

const backend = fileURLToPath(new URL('..', import.meta.url));
const facadeAssets = join(backend, '..', 'app', 'modules', 'council-host', 'android', 'src', 'main', 'assets', 'council-facade');

describe('empty vessel', () => {
  const directories: string[] = [];
  afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  for (const [label, directory] of [['backend bundle', join(backend, 'personas')], ['APK asset', join(facadeAssets, 'personas')]] as const) {
    it(`ships no persona in the ${label}`, () => {
      expect(readdirSync(directory)).toEqual(['manifest.json']);
      expect(JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))).toEqual({ personas: [] });
    });
  }

  it('stores every user-created persona as private and refuses a visibility from the client', () => {
    const directory = mkdtempSync(join(tmpdir(), 'oshi-vessel-'));
    directories.push(directory);
    const store = new LocalPersonaStore(join(directory, 'local-personas.json'));
    const record = store.upsert(parseLocalPersonaInput({ id: 'local-a', name: '坂本龍馬', personality: '# skill', material: '' }));
    expect(record.visibility).toBe('private');
    expect(JSON.parse(readFileSync(join(directory, 'local-personas.json'), 'utf8'))[0].visibility).toBe('private');
    expect(() => parseLocalPersonaInput({ id: 'local-b', name: 'x', personality: '', material: '', visibility: 'public' })).toThrow();
  });
});
