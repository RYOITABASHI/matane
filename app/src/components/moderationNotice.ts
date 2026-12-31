import { Alert } from 'react-native';
import { moderateText, moderationLabels, type ModerationDecision } from '../moderation';
import { newReportId } from '../product';
import { recordModeration, reportModerationMistake } from '../reports';

export interface ModeratedChatMessage {
  id: string;
  text: string;
  who: 'me' | 'persona' | 'system';
  moderation?: ModerationDecision;
}

type ModerationTarget = Parameters<typeof recordModeration>[2];
export const replyModerationId = (messageId: string) => `filter-${messageId}`;

export function showModerationAppeal(id: string, decision: ModerationDecision, target: ModerationTarget) {
  void reportModerationMistake(id, decision, target).then(
    () => Alert.alert('誤判定の申告を端末に記録しました'),
    () => Alert.alert('誤判定の申告を保存できませんでした'),
  );
}

export function checkChatInput(text: string, target: ModerationTarget): boolean {
  const decision = moderateText(text, 'input');
  if (!decision.categories.length) return true;
  const recordId = newReportId();
  void recordModeration(recordId, decision, target).catch(() => undefined);
  if (decision.outcome === 'allow') return true;
  Alert.alert('メッセージを送信できませんでした', moderationLabels(decision), [
    { text: '閉じる', style: 'cancel' },
    { text: '誤判定の申告', onPress: () => showModerationAppeal(recordId, decision, target) },
  ]);
  return false;
}

export function moderateChatReply<T extends ModeratedChatMessage>(
  message: T, target: ModerationTarget, logged: Set<string>,
): Omit<T, keyof ModeratedChatMessage> & ModeratedChatMessage {
  if (message.who !== 'persona') return message;
  const decision = moderateText(message.text, 'output');
  const recordId = replyModerationId(message.id);
  if (decision.categories.length && !logged.has(recordId)) {
    logged.add(recordId);
    void recordModeration(recordId, decision, { ...target, messageId: message.id })
      .catch(() => { logged.delete(recordId); });
  }
  if (decision.outcome === 'allow') return message;
  return { ...message, who: 'system', text: `返答を表示できませんでした（${moderationLabels(decision)}）`, moderation: decision };
}
