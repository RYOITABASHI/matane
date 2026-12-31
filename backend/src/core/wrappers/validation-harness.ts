import { createHash, randomUUID } from 'node:crypto';
import { link, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VALIDATION_HARNESS_VERSION = 'nuwa-phase5-v2';

function digest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function optionalRead(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function validationInputDigests(directory: string, answers = false): Promise<Record<string, string>> {
  const runtimeDir = answers ? join(directory, 'skill-arm') : directory;
  const files: Record<string, string> = {};
  for (const name of ['SKILL.md', 'casebook.md', 'voice.md']) {
    const nested = name !== 'SKILL.md' ? await optionalRead(join(runtimeDir, 'references', name)) : undefined;
    files[name] = digest(nested ?? await readFile(join(runtimeDir, name)));
  }
  if (answers) {
    for (const [arm, answer] of [['skill-arm', 'answers-a.md'], ['bare-arm', 'answers-b.md']] as const) {
      const armDir = join(directory, arm);
      const records = (await readdir(armDir)).filter(name => /^fresh-session-\d+\.json$/u.test(name)).sort();
      for (const name of [answer, ...records]) {
        files[`${arm}/${name}`] = digest(await readFile(join(armDir, name)));
      }
    }
  }
  return files;
}

export async function lockEvaluationHarness(options: {
  evaluationDir: string;
  lane: string;
  packet: string;
  procedure: Readonly<Record<string, string>>;
  settings: Readonly<Record<string, string | null>>;
  candidates: Array<{ id: string; inputDir: string; statePath: string }>;
  reuseAnswers?: boolean;
}): Promise<void> {
  const extension = fileURLToPath(import.meta.url).endsWith('.ts') ? '.ts' : '.js';
  const implementation = await Promise.all(
    ['pc-runner', 'state-machine', 'validation-packet', 'validation-harness'].map(async name => [
      name,
      digest(await readFile(new URL(`./${name}${extension}`, import.meta.url))),
    ]),
  );
  const candidates = await Promise.all(options.candidates.map(async ({ id, inputDir }) => ({
    id,
    inputs: await validationInputDigests(inputDir, options.reuseAnswers),
  })));
  const manifest = JSON.stringify({
    version: VALIDATION_HARNESS_VERSION,
    hashAlgorithm: 'sha256',
    settings: options.settings,
    implementation: Object.fromEntries(implementation),
    procedure: Object.fromEntries(Object.entries(options.procedure).sort().map(([name, content]) => [name, digest(content)])),
    holdoutSha256: digest(options.packet),
    candidates,
  }, null, 2) + '\n';
  const path = join(options.evaluationDir, `HARNESS${options.lane}.json`);
  let existing = await optionalRead(path);
  if (!existing) {
    for (const candidate of options.candidates) {
      if (await optionalRead(candidate.statePath)) {
        throw new Error(`Legacy validation state at ${candidate.statePath}; use a new evaluation generation.`);
      }
    }
    // Publish a complete manifest atomically, including when two processes start together.
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, manifest, { flag: 'wx' });
    try {
      await link(temporaryPath, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      await rm(temporaryPath, { force: true });
    }
    existing = await readFile(path);
  }
  if (existing.toString('utf8') !== manifest) {
    throw new Error(`Validation harness or inputs changed since ${path}; use a new evaluation generation.`);
  }
}
