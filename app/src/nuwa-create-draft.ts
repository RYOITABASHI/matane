import AsyncStorage from '@react-native-async-storage/async-storage';
import { redistillNuwaDraft } from './api';
import type { NuwaMaterial } from './nuwaMaterials';

const DRAFT_KEY = 'oshi.nuwaCreateDraft';

export interface NuwaCreateDraft {
  id: string;
  name: string;
  focus: string;
  tier: '快速' | '标准' | '深度';
  seat: 'codex';
  colorIndex: number;
  /** Let the skill research on the web. Absent in older drafts: off. */
  webResearch?: boolean;
  /** Who web research is about; a living person's persona is for the user's private use only. */
  subject?: 'historical' | 'living';
  /** The user accepted the declaration for the chosen subject (required for web research). */
  webDeclared?: boolean;
  materials: NuwaMaterial[];
  created_at: string;
}

type StoredDraft = Omit<NuwaCreateDraft, 'seat'> & { seat: string; mode?: string; cross_distill?: boolean };

function isDraft(value: unknown): value is StoredDraft {
  if (value === null || typeof value !== 'object') return false;
  const draft = value as Record<string, unknown>;
  return typeof draft.id === 'string' && typeof draft.name === 'string' &&
    typeof draft.focus === 'string' &&
    (draft.tier === '快速' || draft.tier === '标准' || draft.tier === '深度') &&
    // Snapshots from older builds may name the retired Claude seat or the two-AI mode.
    (draft.seat === 'codex' || draft.seat === 'claude') &&
    (draft.mode === undefined || draft.mode === 'dual-verification') &&
    (draft.cross_distill === undefined || typeof draft.cross_distill === 'boolean') &&
    (draft.webResearch === undefined || typeof draft.webResearch === 'boolean') &&
    (draft.subject === undefined || draft.subject === 'historical' || draft.subject === 'living') &&
    (draft.webDeclared === undefined || typeof draft.webDeclared === 'boolean') &&
    typeof draft.colorIndex === 'number' && Array.isArray(draft.materials) &&
    typeof draft.created_at === 'string';
}

export async function loadNuwaCreateDraft(): Promise<NuwaCreateDraft | undefined> {
  try {
    const raw = await AsyncStorage.getItem(DRAFT_KEY);
    const value: unknown = raw === null ? undefined : JSON.parse(raw);
    if (!isDraft(value)) return undefined;
    // Codex is the only agent: legacy seat and mode selections are dropped.
    const { mode: _mode, cross_distill: _crossDistill, ...draft } = value;
    return { ...draft, seat: 'codex' };
  } catch {
    return undefined;
  }
}

export async function saveNuwaCreateDraft(draft: NuwaCreateDraft): Promise<void> {
  await AsyncStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
}

export async function clearNuwaCreateDraft(id?: string): Promise<void> {
  if (id) {
    const current = await loadNuwaCreateDraft();
    if (current?.id !== id) return;
  }
  await AsyncStorage.removeItem(DRAFT_KEY);
}

export async function redistillNuwaCreateDraft(
  baseUrl: string, token: string, draft: NuwaCreateDraft,
): Promise<void> {
  await redistillNuwaDraft(baseUrl, token, draft.id, 'codex');
  await saveNuwaCreateDraft(draft);
}
