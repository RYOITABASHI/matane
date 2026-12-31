import AsyncStorage from '@react-native-async-storage/async-storage';
import { getInternalConnection } from '../modules/council-host';

export interface Settings {
  facadeUrl: string;
  token: string;
  /** Show the sources a persona cites in its replies (labels only; internal paths never show). */
  showSources: boolean;
}

const SETTINGS_KEY = 'council.settings';
function defaultSettings(): Settings {
  return { facadeUrl: '', token: '', showSources: true };
}

async function readSettings(): Promise<Settings> {
  const raw = await AsyncStorage.getItem(SETTINGS_KEY);
  try {
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultSettings();
    const settings = value as Record<string, unknown>;
    return {
      facadeUrl: typeof settings.facadeUrl === 'string' ? settings.facadeUrl : '',
      token: typeof settings.token === 'string' ? settings.token : '',
      showSources: settings.showSources !== false,
    };
  } catch {
    return defaultSettings();
  }
}

export async function loadSavedSettings(): Promise<Settings> {
  try {
    await pendingWrite;
    return await readSettings();
  } catch {
    return defaultSettings();
  }
}

export async function loadSettings(): Promise<Settings> {
  const [saved, internal] = await Promise.all([loadSavedSettings(), getInternalConnection()]);
  return internal ? { ...saved, ...internal } : saved;
}

let pendingWrite: Promise<void> = Promise.resolve();

/**
 * Saves a connection only if none is saved yet, checked and written inside the same write queue as
 * saveSettings, so a connection saved by hand (before or meanwhile) always wins. Resolves to
 * whether it was written.
 */
export function saveConnectionIfUnset(connection: Pick<Settings, 'facadeUrl' | 'token'>): Promise<boolean> {
  const write = pendingWrite.then(async () => {
    const settings = await readSettings();
    if (settings.facadeUrl.trim() || settings.token.trim()) return false;
    await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, ...connection }));
    return true;
  });
  pendingWrite = write.then(() => undefined, () => undefined);
  return write;
}

export function saveSettings(patch: Partial<Settings>): Promise<void> {
  const write = pendingWrite.then(async () => {
    const settings = await readSettings();
    await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, ...patch }));
  });
  pendingWrite = write.catch(() => undefined);
  return write;
}
