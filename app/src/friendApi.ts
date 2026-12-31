import { createMeeting, FacadeError } from './api';
import type { CreateMeetingResponse, SeatKind } from './types';

/** GET /personas display data (F0). Persona bodies are never returned by the facade. */
export interface Persona {
  id: string;
  name: string;
  description: string;
  tags: string[];
  blind_spots: string;
  validation: string;
}

/** A friend-mode meeting as listed by GET /meetings?persona_id=… */
export interface FriendMeetingSummary {
  meeting_id: string;
  topic: string;
  meeting_state: string;
  created_at: string;
  updated_at: string;
  seat_ids: string[];
  mode?: string;
  persona_id?: string;
}

function base(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isPersona(value: unknown): value is Persona {
  return isObject(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.description === 'string' && Array.isArray(value.tags) &&
    value.tags.every(tag => typeof tag === 'string') &&
    typeof value.blind_spots === 'string' && typeof value.validation === 'string';
}

function isFriendMeeting(value: unknown): value is FriendMeetingSummary {
  return isObject(value) && typeof value.meeting_id === 'string' && typeof value.topic === 'string' &&
    typeof value.meeting_state === 'string' && typeof value.created_at === 'string' &&
    typeof value.updated_at === 'string' && Array.isArray(value.seat_ids) &&
    value.seat_ids.every(seat => typeof seat === 'string');
}

async function authedJson<T>(
  url: string, token: string, isValid: (data: unknown) => boolean,
  method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new FacadeError('unreachable');
    }
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => undefined);
      const code = isObject(data) && typeof data.code === 'string' ? data.code : undefined;
      if (response.status === 401 || response.status === 403) throw new FacadeError('unauthorized', response.status, code);
      if (response.status === 404) throw new FacadeError('not_found', response.status, code);
      throw new FacadeError('http', response.status, code);
    }
    const data: unknown = await response.json().catch(() => undefined);
    if (!isValid(data)) throw new FacadeError('http', response.status);
    return data as T;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function fetchPersonas(baseUrl: string, token: string): Promise<Persona[]> {
  const data = await authedJson<{ personas: Persona[] }>(
    `${base(baseUrl)}/personas`, token,
    value => isObject(value) && Array.isArray(value.personas) && value.personas.every(isPersona),
  );
  return data.personas;
}

export function fetchFriendMeetings(baseUrl: string, token: string, personaId: string): Promise<FriendMeetingSummary[]> {
  return authedJson<FriendMeetingSummary[]>(
    `${base(baseUrl)}/meetings?persona_id=${encodeURIComponent(personaId)}`, token,
    data => Array.isArray(data) && data.every(isFriendMeeting),
  );
}

/** GET /meetings — every conversation on the device, friend and group, for the talk list. */
export function fetchAllMeetings(baseUrl: string, token: string): Promise<FriendMeetingSummary[]> {
  return authedJson<FriendMeetingSummary[]>(
    `${base(baseUrl)}/meetings`, token, data => Array.isArray(data) && data.every(isFriendMeeting),
  );
}

/** The single seat id friend meetings are created and mentioned with (the F0 facade's own shape). */
export const FRIEND_SEAT_ID = 'friend';

export function createFriendMeeting(
  baseUrl: string, token: string, persona: Persona, kind: SeatKind,
): Promise<CreateMeetingResponse> {
  return createMeeting(baseUrl, token, {
    topic: `${persona.name}との会話`,
    mode: 'friend',
    seats: [{ seat_id: FRIEND_SEAT_ID, kind, persona_id: persona.id }],
  });
}

/** POST /meetings/:id/stop — stops the running generation; the conversation stays open. */
export async function stopMeeting(baseUrl: string, token: string, meetingId: string): Promise<boolean> {
  const data = await authedJson<{ stopped: boolean }>(
    `${base(baseUrl)}/meetings/${encodeURIComponent(meetingId)}/stop`, token,
    value => isObject(value) && typeof value.stopped === 'boolean', 'POST', {},
  );
  return data.stopped;
}

/** The note that opens a conversation; the persona speaks first in reply to it. */
export const OPENING_NOTE_TEXT = '（会話のはじまり）あなたから最初の一言を話してください。';

/** True for personas created in the app: the facade registers them under a local- id. */
export const isLocalPersonaId = (id: string): boolean => id.startsWith('local-');

export interface LocalPersonaRegistration {
  id: string;
  name: string;
  personality: string;
  material: string;
  provenance?: unknown;
  blind_spots?: string;
  casebook?: string;
  voice?: string;
}

/** POST /personas/local — creates or replaces the on-device registration of a user persona. */
export async function upsertLocalPersona(
  baseUrl: string, token: string, registration: LocalPersonaRegistration,
): Promise<Persona> {
  const data = await authedJson<{ persona: Persona }>(
    `${base(baseUrl)}/personas/local`, token,
    value => isObject(value) && isPersona(value.persona), 'POST', registration,
  );
  return data.persona;
}

/** DELETE /personas/local/:id — removes the on-device registration of a user persona. */
export async function deleteLocalPersonaRegistration(
  baseUrl: string, token: string, personaId: string,
): Promise<void> {
  await authedJson<{ deleted: boolean }>(
    `${base(baseUrl)}/personas/local/${encodeURIComponent(personaId)}`, token,
    value => isObject(value) && value.deleted === true, 'DELETE',
  );
}

/** Seat ids inside a group meeting, in member order. */
export const groupSeatId = (index: number): string => `p${index + 1}`;

/** The mention addressee that broadcasts to every persona in a group meeting. */
export const GROUP_BROADCAST_SEAT_ID = 'group';

export function createGroupMeeting(
  baseUrl: string, token: string, topic: string,
  members: { persona: Persona; kind: SeatKind }[],
): Promise<CreateMeetingResponse> {
  return createMeeting(baseUrl, token, {
    topic,
    mode: 'group',
    seats: members.map((member, index) => ({
      seat_id: groupSeatId(index), kind: member.kind, persona_id: member.persona.id,
    })),
  });
}
