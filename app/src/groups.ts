import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SeatKind } from './types';

/**
 * A group chat the user created: the meeting itself lives in the on-device facade; this record
 * keeps the display name and which persona sits in which seat, so the list and the chat screen
 * can render speakers. Groups contain only personas the user created.
 */
export interface GroupMember {
  personaId: string;
  seatId: string;
  kind: SeatKind;
}

export interface GroupRecord {
  meetingId: string;
  name: string;
  members: GroupMember[];
  created_at: string;
}

const GROUPS_KEY = 'oshi.groups';

function isGroupRecord(value: unknown): value is GroupRecord {
  if (value === null || typeof value !== 'object') return false;
  const group = value as Record<string, unknown>;
  return typeof group.meetingId === 'string' && typeof group.name === 'string' &&
    Array.isArray(group.members) && group.members.every(member =>
      member !== null && typeof member === 'object' &&
      typeof (member as GroupMember).personaId === 'string' &&
      typeof (member as GroupMember).seatId === 'string' &&
      typeof (member as GroupMember).kind === 'string') &&
    typeof group.created_at === 'string';
}

let pendingWrite: Promise<void> = Promise.resolve();

function queueWrite(write: () => Promise<void>): Promise<void> {
  const next = pendingWrite.then(write, write);
  pendingWrite = next.catch(() => undefined);
  return next;
}

export async function loadGroups(): Promise<GroupRecord[]> {
  await pendingWrite;
  return readGroups();
}

/** Reads without waiting for the write queue; queued writes must use this (awaiting the queue from inside it deadlocks). */
async function readGroups(): Promise<GroupRecord[]> {
  try {
    const raw = await AsyncStorage.getItem(GROUPS_KEY);
    const value: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isGroupRecord) : [];
  } catch {
    return [];
  }
}

export function saveGroup(group: GroupRecord): Promise<void> {
  return queueWrite(async () => {
    const groups = await readGroups();
    await AsyncStorage.setItem(GROUPS_KEY, JSON.stringify(
      [...groups.filter(existing => existing.meetingId !== group.meetingId), group]));
  });
}

export function deleteGroupRecord(meetingId: string): Promise<void> {
  return queueWrite(async () => {
    const groups = await readGroups();
    await AsyncStorage.setItem(GROUPS_KEY, JSON.stringify(
      groups.filter(group => group.meetingId !== meetingId)));
  });
}

export function clearGroups(): Promise<void> {
  return queueWrite(async () => {
    await AsyncStorage.removeItem(GROUPS_KEY);
  });
}
