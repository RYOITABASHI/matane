import AsyncStorage from '@react-native-async-storage/async-storage';
import { canSavePersona } from './personaSlots';
import { loadProductState } from './product';
import type { NuwaMaterial } from './nuwaMaterials';

/**
 * A persona distilled from user-provided materials. The record lives on-device; the
 * same content is registered with the on-device facade (POST /personas/local) so friend and
 * group meetings can run it with the user's own CLI seat.
 */
export interface LocalPersona {
  id: string;
  name: string;
  /** Index into AVATAR_COLORS. */
  colorIndex: number;
  personality: string;
  /** The pasted source text, if any. Kept with the persona so it can be reviewed and deleted. */
  material: string;
  /** The user declared the material is their own writing (required when material is pasted). */
  materialDeclaredOwn: boolean;
  /**
   * Which CLI seat spoke for this persona when it was saved. Absent in early records. Records from
   * older builds may name the retired 'claude-code-cli' seat; seatKindOf answers them with Codex.
   */
  seatKind?: 'codex-cli' | 'claude-code-cli';
  /** The creation choice, retained so a correction can re-run the same flow. */
  cross_distill?: boolean;
  created_at: string;
  provenance?: { type: string; count: number; created_at: string; items?: unknown[] };
  blind_spots?: string;
  validation?: string;
  casebook?: string;
  voice?: string;
  /** Quote findings shown to the user; they never silently change the persona. */
  grounding_flags?: Array<{ file?: string; line?: number; quote?: string; status?: string }>;
  /** Human-readable agreements and disagreements retained from dual-model cross-distillation. */
  cross_distill_summary?: { agreements: string[]; disagreements: string[] };
  /** Original user material items, retained for review, replacement, and deletion. */
  sourceMaterials?: NuwaMaterial[];
}

/** Codex is the only agent, so every persona (including legacy records) chats through Codex. */
export const seatKindOf = (_persona: LocalPersona): 'codex-cli' => 'codex-cli';

export const AVATAR_COLORS = ['#00813A', '#21538A', '#654386', '#B3541E', '#0F766E', '#9D2C4A'];

const PERSONAS_KEY = 'oshi.localPersonas';
const PENDING_DRAFT_KEY = 'oshi.pendingDraft';

function isLocalPersona(value: unknown): value is LocalPersona {
  if (value === null || typeof value !== 'object') return false;
  const persona = value as Record<string, unknown>;
  return typeof persona.id === 'string' && typeof persona.name === 'string' &&
    typeof persona.colorIndex === 'number' && typeof persona.personality === 'string' &&
    typeof persona.material === 'string' && typeof persona.materialDeclaredOwn === 'boolean' &&
    (persona.provenance === undefined || typeof persona.provenance === 'object') &&
    (persona.blind_spots === undefined || typeof persona.blind_spots === 'string') &&
    (persona.grounding_flags === undefined || Array.isArray(persona.grounding_flags)) &&
    (persona.seatKind === undefined || persona.seatKind === 'codex-cli' || persona.seatKind === 'claude-code-cli') &&
    (persona.cross_distill === undefined || typeof persona.cross_distill === 'boolean') &&
    typeof persona.created_at === 'string';
}

let pendingWrite: Promise<void> = Promise.resolve();

function queueWrite(write: () => Promise<void>): Promise<void> {
  const next = pendingWrite.then(write, write);
  pendingWrite = next.catch(() => undefined);
  return next;
}

export async function loadLocalPersonas(): Promise<LocalPersona[]> {
  await pendingWrite;
  return readLocalPersonas();
}

/** Reads without waiting for the write queue; queued writes must use this (awaiting the queue from inside it deadlocks). */
async function readLocalPersonas(strict = false): Promise<LocalPersona[]> {
  try {
    const raw = await AsyncStorage.getItem(PERSONAS_KEY);
    const value: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isLocalPersona) : [];
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

export function saveLocalPersona(persona: LocalPersona): Promise<void> {
  return queueWrite(async () => {
    const personas = await readLocalPersonas();
    await AsyncStorage.setItem(PERSONAS_KEY, JSON.stringify([...personas, persona]));
  });
}

/** Check capacity and commit in the same queue as deletions and edits. */
export async function savePersonaWithinSlots(persona: LocalPersona): Promise<boolean> {
  let saved = false;
  await queueWrite(async () => {
    const personas = await readLocalPersonas(true);
    const existing = personas.find(item => item.id === persona.id);
    if (!existing && personas.length > 0) {
      const { purchasedFrames } = await loadProductState();
      if (!canSavePersona(personas.length, purchasedFrames)) return;
    }
    const next = existing
      ? personas.map(item => item.id === persona.id ? { ...persona, created_at: item.created_at } : item)
      : [...personas, persona];
    await AsyncStorage.setItem(PERSONAS_KEY, JSON.stringify(next));
    saved = true;
  });
  return saved;
}

export function deleteLocalPersona(id: string): Promise<void> {
  return queueWrite(async () => {
    const personas = await readLocalPersonas();
    await AsyncStorage.setItem(PERSONAS_KEY, JSON.stringify(personas.filter(persona => persona.id !== id)));
  });
}

/** Replaces a saved persona's editable fields (settings editing from the profile screen). */
export function updateLocalPersona(id: string, patch: Partial<Omit<LocalPersona, 'id' | 'created_at'>>): Promise<void> {
  return queueWrite(async () => {
    const personas = await readLocalPersonas();
    await AsyncStorage.setItem(PERSONAS_KEY, JSON.stringify(
      personas.map(persona => persona.id === id ? { ...persona, ...patch } : persona)));
  });
}

export function clearLocalPersonas(): Promise<void> {
  return queueWrite(async () => {
    await AsyncStorage.multiRemove([PERSONAS_KEY, PENDING_DRAFT_KEY]);
  });
}

/** A creation draft held back by the paywall gate; it is not a saved persona. */
export type PersonaDraft = Omit<LocalPersona, 'id' | 'created_at'>;

export function stashPendingDraft(draft: PersonaDraft): Promise<void> {
  return queueWrite(async () => {
    await AsyncStorage.setItem(PENDING_DRAFT_KEY, JSON.stringify(draft));
  });
}

export async function loadPendingDraft(): Promise<PersonaDraft | undefined> {
  try {
    await pendingWrite;
    const raw = await AsyncStorage.getItem(PENDING_DRAFT_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (value === null || typeof value !== 'object') return undefined;
    const draft = value as Record<string, unknown>;
    if (typeof draft.name !== 'string' || typeof draft.colorIndex !== 'number' ||
      typeof draft.personality !== 'string' || typeof draft.material !== 'string' ||
      typeof draft.materialDeclaredOwn !== 'boolean') return undefined;
    return {
      name: draft.name, colorIndex: draft.colorIndex, personality: draft.personality,
      material: draft.material, materialDeclaredOwn: draft.materialDeclaredOwn,
      ...(draft.seatKind === 'codex-cli' ? { seatKind: draft.seatKind } : {}),
    };
  } catch {
    return undefined;
  }
}

export function clearPendingDraft(): Promise<void> {
  return queueWrite(async () => {
    await AsyncStorage.removeItem(PENDING_DRAFT_KEY);
  });
}

export function newLocalPersonaId(): string {
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
