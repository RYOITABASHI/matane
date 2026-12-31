import type { FriendMeetingSummary } from './friendApi';
import type { GroupRecord } from './groups';
import { firstCharacter } from './initials';
import type { LocalPersona } from './localPersonas';

export interface TalkRow {
  key: string;
  kind: 'friend' | 'group';
  /** The local persona id (friend) or the group's meeting id (group). */
  id: string;
  title: string;
  subtitle: string;
  updatedAt: string;
  colorIndex?: number;
  initials?: string;
}

const stamp = (meeting: FriendMeetingSummary) => meeting.updated_at || meeting.created_at;

/**
 * One row per persona with at least one conversation (its latest one, which is the one the chat
 * screen opens) and one per group, most recent first. Blocked personas and groups containing one
 * are left out, as in the friends list.
 */
export function talkRows(
  meetings: FriendMeetingSummary[], locals: LocalPersona[], groups: GroupRecord[], blockedIds: string[] = [],
): TalkRow[] {
  const visible = locals.filter(local => !blockedIds.includes(local.id));
  const byId = new Map(visible.map(local => [local.id, local]));
  const latest = new Map<string, string>();
  for (const meeting of meetings) {
    if (meeting.mode === 'group' || !meeting.persona_id || !byId.has(meeting.persona_id)) continue;
    const previous = latest.get(meeting.persona_id);
    if (!previous || stamp(meeting) > previous) latest.set(meeting.persona_id, stamp(meeting));
  }
  const rows: TalkRow[] = [...latest].map(([id, updatedAt]) => {
    const local = byId.get(id)!;
    return {
      key: `friend:${id}`, kind: 'friend', id, title: local.name, updatedAt, colorIndex: local.colorIndex,
      subtitle: local.personality.split('\n').map(line => line.trim()).find(Boolean) ?? '',
    };
  });
  const groupStamps = new Map(meetings.map(meeting => [meeting.meeting_id, stamp(meeting)]));
  for (const group of groups) {
    if (group.members.some(member => !byId.has(member.personaId))) continue;
    const names = group.members.map(member => byId.get(member.personaId)!.name);
    rows.push({
      key: `group:${group.meetingId}`, kind: 'group', id: group.meetingId, title: group.name,
      subtitle: names.join('・'), updatedAt: groupStamps.get(group.meetingId) ?? group.created_at,
      initials: names.slice(0, 2).map(firstCharacter).join(''),
    });
  }
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key));
}

/** Today: 14:05. Yesterday: 昨日. This year: 3/14. Earlier: 2025/3/14. */
export function talkTimeLabel(value: string, now: Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  if (days === 0) return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  if (days === 1) return '昨日';
  const monthDay = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === now.getFullYear() ? monthDay : `${date.getFullYear()}/${monthDay}`;
}
