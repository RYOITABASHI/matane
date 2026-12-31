/** A chat thread laid out like a messenger: a date pill when the day changes, and a speaker's
 * avatar and name only on the first of their consecutive messages. */
export interface ThreadMessage {
  id: string;
  who: 'me' | 'persona' | 'system';
  at: string;
  /** Distinguishes speakers in a group; friend chats have one persona. */
  speaker?: string;
}

export type ThreadItem<T extends ThreadMessage> =
  | { kind: 'date'; key: string; label: string }
  | { kind: 'message'; key: string; message: T; first: boolean };

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** 今日 / 昨日 / 12/28(月) / 2025/12/28(日). */
export function dateLabel(date: Date, now: Date): string {
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days === 0) return '今日';
  if (days === 1) return '昨日';
  const monthDay = `${date.getMonth() + 1}/${date.getDate()}(${WEEKDAYS[date.getDay()]})`;
  return date.getFullYear() === now.getFullYear() ? monthDay : `${date.getFullYear()}/${monthDay}`;
}

export function threadItems<T extends ThreadMessage>(messages: readonly T[], now: Date): ThreadItem<T>[] {
  const items: ThreadItem<T>[] = [];
  let day: string | undefined;
  let previous: T | undefined;
  for (const message of messages) {
    const date = new Date(message.at);
    const valid = !Number.isNaN(date.getTime());
    const key = valid ? dayKey(date) : day;
    if (valid && key !== day) {
      items.push({ kind: 'date', key: `date-${key}`, label: dateLabel(date, now) });
      day = key;
      previous = undefined;
    }
    const first = !previous || previous.who !== message.who || previous.speaker !== message.speaker;
    items.push({ kind: 'message', key: message.id, message, first });
    previous = message.who === 'system' ? undefined : message;
  }
  return items;
}
