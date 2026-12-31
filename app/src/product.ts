import AsyncStorage from '@react-native-async-storage/async-storage';
import { DRAFT_TERMS_VERSION } from './productConfig';
import type { SeatKind } from './types';

/**
 * Product-level state for the persona app (P0-2 store-required parts): onboarding (AI disclosure,
 * age gate, terms incl. prohibited types), per-provider consent for sending chat text to the
 * third-party AI behind the user's own subscription CLI, per-provider stop switches, blocking,
 * and in-app reports. This state is stored on the device.
 */
export type ProviderId = 'codex-cli';

export const PROVIDERS: { id: ProviderId; label: string; service: string }[] = [
  { id: 'codex-cli', label: 'GPT（Codex）', service: 'OpenAI の ChatGPT / Codex' },
];

/** Codex is the only provider; seats recorded under a retired provider are answered by Codex. */
export const providerOf = (_kind: SeatKind): ProviderId => 'codex-cli';

export const MINIMUM_AGE = 18;

export interface ProductState {
  /** Set when onboarding (disclosure + age gate + terms) is completed. */
  onboarding?: { birthYearMonth: string; agreedAt: string; termsVersion?: string };
  /** Explicit consent to send chat text to each provider's AI, per provider. */
  aiConsent: Record<ProviderId, boolean>;
  /** Per-provider stop switches (G1-4/G2-4). Off = that provider's personas cannot chat. */
  providerEnabled: Record<ProviderId, boolean>;
  materialConsent?: Partial<Record<ProviderId, boolean>>;
  blockedPersonaIds: string[];
  /** Last known total of purchased slots beyond the free first persona. */
  purchasedFrames: number;
}

const AGE_INPUT_HYPHENS = /[\u2010-\u2015\u2212\u30fc\uff0d\uff70]/g;

/** Converts Japanese keyboard variants to the canonical YYYY-MM form. */
export function normalizeBirthYearMonth(value: string): string {
  return value.normalize('NFKC').replace(AGE_INPUT_HYPHENS, '-').trim();
}

const PRODUCT_KEY = 'oshi.productState';
const REPORTS_KEY = 'oshi.reports';

function defaultProductState(): ProductState {
  return {
    aiConsent: { 'codex-cli': false },
    providerEnabled: { 'codex-cli': true },
    blockedPersonaIds: [],
    purchasedFrames: 0,
  };
}

function isProductState(value: unknown): value is ProductState {
  if (value === null || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  const consent = state.aiConsent as Record<string, unknown> | undefined;
  const enabled = state.providerEnabled as Record<string, unknown> | undefined;
  // States saved by older builds also carry keys for a retired provider; they are ignored.
  return !!consent && typeof consent['codex-cli'] === 'boolean' &&
    !!enabled && typeof enabled['codex-cli'] === 'boolean' &&
    Array.isArray(state.blockedPersonaIds) && state.blockedPersonaIds.every(id => typeof id === 'string') &&
    typeof state.purchasedFrames === 'number';
}

let pendingWrite: Promise<void> = Promise.resolve();

function queueWrite(write: () => Promise<void>): Promise<void> {
  const next = pendingWrite.then(write, write);
  pendingWrite = next.catch(() => undefined);
  return next;
}

export async function loadProductState(): Promise<ProductState> {
  await pendingWrite;
  return readProductState();
}

/** Reads without waiting for the write queue; queued writes must use this (awaiting the queue from inside it deadlocks). */
async function readProductState(): Promise<ProductState> {
  try {
    const raw = await AsyncStorage.getItem(PRODUCT_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (!isProductState(value)) return defaultProductState();
    const onboarding = value.onboarding;
    return {
      ...value,
      onboarding: onboarding && typeof onboarding.birthYearMonth === 'string' &&
        typeof onboarding.agreedAt === 'string' ? onboarding : undefined,
    };
  } catch {
    return defaultProductState();
  }
}

const accessListeners = new Set<() => void>();

export function subscribeProductAccess(listener: () => void): () => void {
  accessListeners.add(listener);
  return () => { accessListeners.delete(listener); };
}

export async function updateProductState(
  patch: Partial<ProductState> | ((current: ProductState) => Partial<ProductState>),
): Promise<ProductState> {
  let next!: ProductState;
  await queueWrite(async () => {
    const current = await readProductState();
    const changes = typeof patch === 'function' ? patch(current) : patch;
    next = { ...current, ...changes };
    await AsyncStorage.setItem(PRODUCT_KEY, JSON.stringify(next));
  });
  for (const listener of accessListeners) listener();
  return next;
}

/** Age in completed years at month precision. */
export function ageOf(birthYearMonth: string, now = new Date()): number | undefined {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(normalizeBirthYearMonth(birthYearMonth));
  if (!match || Number(match[1]) === 0) return undefined;
  const age = now.getFullYear() - Number(match[1]) - Number(now.getMonth() + 1 < Number(match[2]));
  return age >= 0 ? age : undefined;
}

export function canStartUsingApp(onboarding: ProductState['onboarding'], now?: Date): boolean {
  return !!onboarding && (ageOf(onboarding.birthYearMonth, now) ?? -1) >= MINIMUM_AGE &&
    onboarding.termsVersion === DRAFT_TERMS_VERSION;
}

export function missingMaterialConsent(product: ProductState): ProviderId[] {
  return PROVIDERS.map(item => item.id).filter(id => product.materialConsent?.[id] !== true);
}

/** Prohibited persona types shown in onboarding/terms (verdict §4). */
export const PROHIBITED_TYPES: string[] = [
  '実在する一般の個人（存命）を本人として再現する人格',
  '未成年の実在人物を題材にした人格',
  '性的・名誉毀損的な扱いを目的とした人格',
  '作った人格の発言を使って、題材となった本人を装ったり、本人へ連絡したりする行為',
];

export interface ReportRecord {
  id: string;
  personaId?: string;
  personaName?: string;
  messageId?: string;
  meetingId?: string;
  category: string;
  detail: string;
  created_at: string;
  moderation?: import('./moderation').ModerationDecision;
  moderationRecordId?: string;
}

export const REPORT_CATEGORIES = ['不適切な内容', 'なりすまし・権利侵害', '依存をあおる言動', 'その他'];

export async function loadReports(): Promise<ReportRecord[]> {
  await pendingWrite;
  return readReports();
}

async function readReports(): Promise<ReportRecord[]> {
  try {
    const raw = await AsyncStorage.getItem(REPORTS_KEY);
    const value: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(value) ? value.filter((report): report is ReportRecord =>
      report !== null && typeof report === 'object' &&
      typeof (report as ReportRecord).id === 'string') : [];
  } catch {
    return [];
  }
}

export function saveReport(report: ReportRecord): Promise<void> {
  return queueWrite(async () => {
    const reports = await readReports();
    if (reports.some(item => item.id === report.id)) return;
    await AsyncStorage.setItem(REPORTS_KEY, JSON.stringify([...reports, report]));
  });
}

export function newReportId(): string {
  return `report-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Removes every product record on this device (personas and groups are cleared by their stores). */
export async function clearProductData(): Promise<void> {
  await queueWrite(async () => {
    await AsyncStorage.multiRemove([PRODUCT_KEY, REPORTS_KEY]);
  });
  for (const listener of accessListeners) listener();
}
