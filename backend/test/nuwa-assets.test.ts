import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundledSkillSha256 } from '../src/nuwa.js';

const bundledSkill = fileURLToPath(new URL('../nuwa-skill/', import.meta.url));
const androidAssetSkill = fileURLToPath(new URL('../../app/modules/council-host/android/src/main/assets/council-facade/nuwa-skill/', import.meta.url));
const manifestPath = fileURLToPath(new URL('../nuwa-skill.manifest.json', import.meta.url));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { supply_commit: string; files: Record<string, string> };

describe('bundled huashu-nuwa v2.0.2', () => {
  it('is byte-for-byte the LF git blobs from the supply commit and contains no Git checkout', () => {
    expect(manifest.supply_commit).toBe('c40cebb');
    expect(existsSync(`${bundledSkill}.git`)).toBe(false);
    expect(bundledSkillSha256(bundledSkill)).toEqual(manifest.files);
  });

  it('ships that same exact tree in the Android facade assets', () => {
    expect(existsSync(`${androidAssetSkill}.git`)).toBe(false);
    expect(bundledSkillSha256(androidAssetSkill)).toEqual(manifest.files);
  });
});
