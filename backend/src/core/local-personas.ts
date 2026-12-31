import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { personaId, personasDirectory } from './personas.js';
import type { PersonaDisplay, PersonaEntry, PersonaRegistry } from './personas.js';
import { blank, fail, requireArgument } from './validation.js';

/**
 * Personas the user created in the app (creative type). They live in a JSON file on the device,
 * next to the bundled personas directory, and are merged into the persona registry so friend and
 * group meetings can run them. Nothing here leaves the device: the store is a local file and the
 * registry only feeds prompts for the user's own CLI seats.
 */
export interface LocalPersonaRecord {
  id: string;
  name: string;
  /** Free-text personality / speaking-style rules written by the user. */
  personality: string;
  /** The user's own pasted source text (setting memo, diary, own writing). May be empty. */
  material: string;
  created_at: string;
  updated_at: string;
  provenance?: unknown;
  blind_spots?: string;
  casebook?: string;
  voice?: string;
  /**
   * Who can see this persona. User-created personas are private by default and the app has no
   * publishing path, so every stored record is 'private'. A future sharing feature must add an
   * explicit opt-in here (and the rights-holder takedown route) rather than flip the default.
   */
  visibility?: 'private';
}

export interface LocalPersonaInput {
  id: string;
  name: string;
  personality: string;
  material: string;
  provenance?: unknown;
  blind_spots?: string;
  casebook?: string;
  voice?: string;
}

const MAX_NAME_CHARS = 100;
const MAX_PERSONALITY_CHARS = 20_000;

export function localPersonaStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.OSHI_LOCAL_PERSONAS_PATH ?? join(personasDirectory(env), '..', 'local-personas.json');
}

function isRecord(value: unknown): value is LocalPersonaRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.name === 'string' &&
    typeof record.personality === 'string' && typeof record.material === 'string' &&
    typeof record.created_at === 'string' && typeof record.updated_at === 'string';
}

function validateInput(input: LocalPersonaInput): LocalPersonaInput {
  requireArgument(personaId(input.id) && input.id.startsWith('local-'));
  requireArgument(typeof input.name === 'string' && !blank(input.name) && input.name.length <= MAX_NAME_CHARS);
  requireArgument(typeof input.personality === 'string' && input.personality.length <= MAX_PERSONALITY_CHARS);
  requireArgument(typeof input.material === 'string');
  return {
    id: input.id, name: input.name.trim(), personality: input.personality, material: input.material,
    ...(input.provenance === undefined ? {} : { provenance: input.provenance }),
    ...(input.blind_spots === undefined ? {} : { blind_spots: input.blind_spots }),
    ...(input.casebook === undefined ? {} : { casebook: input.casebook }),
    ...(input.voice === undefined ? {} : { voice: input.voice }),
  };
}

/**
 * The persona body handed to the CLI seat. The fixed local-persona preamble is
 * still applied by context-bundle; these are the distinct Nuwa artefacts kept
 * with the local record so a concrete question can draw on its case and voice
 * references without losing the compact core skill.
 */
export function composeLocalPersonaBody(record: LocalPersonaRecord): string {
  const sections = [`# あなたの役柄：${record.name}`, '以下は、このキャラクターを作ったユーザーが書いた設定です。'];
  if (record.personality.trim()) sections.push(`## 性格・話し方\n${record.personality.trim()}`);
  if (record.material.trim()) {
    sections.push(`## 参考材料（ユーザーの設定メモ・文章）\n${record.material.trim()}`);
  }
  if (record.casebook?.trim()) {
    sections.push(`## 参照用のケースブック\n${record.casebook.trim()}`);
  }
  if (record.voice?.trim()) {
    sections.push(`## 参照用の声・原話集\n${record.voice.trim()}`);
  }
  return sections.join('\n\n');
}

function displayOf(record: LocalPersonaRecord): PersonaDisplay {
  const summary = record.personality.trim().replace(/\s+/gu, ' ');
  return {
    id: record.id,
    name: record.name,
    description: summary ? summary.slice(0, 80) : '自分で作った人格',
    tags: [],
    blind_spots: record.blind_spots ?? 'ユーザーが作成した人格です。設定（性格・材料）はプロフィール画面でいつでも確認・変更・削除できます。',
    validation: 'user-created',
  };
}

export class LocalPersonaStore {
  private records = new Map<string, LocalPersonaRecord>();

  constructor(private readonly path: string) {
    this.reload();
  }

  private reload() {
    this.records.clear();
    if (!existsSync(this.path)) return;
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(this.path)));
      if (!Array.isArray(parsed)) return;
      for (const value of parsed) {
        if (isRecord(value) && personaId(value.id) && value.id.startsWith('local-')) {
          this.records.set(value.id, value);
        }
      }
    } catch {
      // A corrupt store must not take the facade down; local personas simply read as absent.
      this.records.clear();
    }
  }

  private persist() {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, JSON.stringify([...this.records.values()], null, 2));
    renameSync(temporary, this.path);
  }

  list(): LocalPersonaRecord[] {
    return [...this.records.values()].map(record => structuredClone(record));
  }

  get(id: string): LocalPersonaRecord | undefined {
    const record = this.records.get(id);
    return record ? structuredClone(record) : undefined;
  }

  /** Creates or replaces a local persona. Returns the stored record. */
  upsert(input: LocalPersonaInput, now = new Date().toISOString()): LocalPersonaRecord {
    const valid = validateInput(input);
    const existing = this.records.get(valid.id);
    const record: LocalPersonaRecord = {
      ...valid,
      visibility: 'private',
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.records.set(record.id, record);
    this.persist();
    return structuredClone(record);
  }

  remove(id: string): boolean {
    if (!this.records.delete(id)) return false;
    this.persist();
    return true;
  }

  /** Registry view over the store, in the same shape as the bundled personas registry. */
  registry(): PersonaRegistry {
    const entry = (record: LocalPersonaRecord): PersonaEntry => ({
      display: displayOf(record), body: composeLocalPersonaBody(record), origin: 'local',
    });
    return {
      get: (id: string) => {
        const record = this.records.get(id);
        return record ? entry(record) : undefined;
      },
      list: () => [...this.records.values()].map(record => displayOf(record)),
    };
  }
}

export function createLocalPersonaStore(env: NodeJS.ProcessEnv = process.env): LocalPersonaStore {
  return new LocalPersonaStore(localPersonaStorePath(env));
}

export function parseLocalPersonaInput(value: unknown): LocalPersonaInput {
  if (value === null || typeof value !== 'object') fail('invalid_argument');
  const body = value as Record<string, unknown>;
  requireArgument(Object.keys(body).every(key => ['id', 'name', 'personality', 'material', 'provenance', 'blind_spots', 'casebook', 'voice'].includes(key)));
  const { id, name, personality, material, provenance, blind_spots, casebook, voice } = body;
  requireArgument(typeof id === 'string' && typeof name === 'string' &&
    typeof personality === 'string' && typeof material === 'string');
  requireArgument((blind_spots === undefined || typeof blind_spots === 'string') && (casebook === undefined || typeof casebook === 'string') && (voice === undefined || typeof voice === 'string'));
  return validateInput({ id, name, personality, material,
    ...(provenance === undefined ? {} : { provenance }),
    ...(blind_spots === undefined ? {} : { blind_spots }),
    ...(casebook === undefined ? {} : { casebook }),
    ...(voice === undefined ? {} : { voice }),
  });
}
