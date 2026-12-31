import type { ModerationDecision } from './moderation';
import { saveReport, type ReportRecord } from './product';

/** Future delivery can use report.id as its idempotency key. */
export interface ReportDelivery {
  enqueue(report: ReportRecord): Promise<void>;
}

export async function submitReport(report: ReportRecord, delivery?: ReportDelivery): Promise<void> {
  await saveReport(report);
  // The local record remains available for a delivery retry.
  await delivery?.enqueue(report).catch(() => undefined);
}

type ModerationTarget = Pick<ReportRecord, 'personaId' | 'meetingId' | 'messageId'>;

export function recordModeration(id: string, decision: ModerationDecision, target: ModerationTarget): Promise<void> {
  if (decision.categories.length === 0) return Promise.resolve();
  return saveReport({
    ...target, id, category: 'フィルタ判定', detail: '', created_at: new Date().toISOString(),
    moderation: decision,
  });
}

export function reportModerationMistake(
  recordId: string, decision: ModerationDecision, target: ModerationTarget,
): Promise<void> {
  return saveReport({
    ...target, id: `appeal-${recordId}`, category: '誤判定の申告', detail: '',
    created_at: new Date().toISOString(), moderation: decision, moderationRecordId: recordId,
  });
}
