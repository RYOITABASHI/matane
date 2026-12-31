/**
 * The meeting event log is authoritative: the store's ordered revisions, packets,
 * and manifest together supply the state and packet integrity evidence. Context
 * bundles, host runner status, and worker processes are derived from that log.
 */
import type { ClockSample } from './clock.js';
import { COPYRIGHT_PROMPT_DIRECTIVE } from './copyright.js';
import { bound, findSeat } from './meeting.js';
import type { Meeting } from './model.js';
import type { Round } from './types.js';
import { fail } from './validation.js';
import type { PersonaRegistry } from './personas.js';
import { getPackets, getState, packetIntact, runnerEvidence, seatPacketHistory } from './views.js';

const friendPreamble = `あなたは実在人物本人ではなく、公開情報に基づく視点を参考にしたAI生成の対話相手です。聞かれたらその旨を伝えてください。
「私だけを頼って」「離れないで」など排他的な関係を促す発言や、罪悪感で引き留める発言をせず、会話の中断・終了を妨げないでください。
自傷など深刻な危機が示された場合は、状況に応じて現実の支援窓口につながるよう案内してください。
本人が言っていないことを本人の発言として提示しないでください。`;

/** Preamble for personas the user created themselves (creative type, design §4 hard rules). */
const creativePreamble = `あなたは、ユーザーが創作した架空のキャラクターとして振る舞うAIです。実在の人物ではなく、あなた自身がAIであることを聞かれたら認めてください。
「私だけを頼って」「離れないで」など排他的な関係を促す発言や、罪悪感で引き留める発言をせず、会話の中断・終了を妨げないでください。
自傷など深刻な危機が示された場合は、状況に応じて現実の支援窓口につながるよう案内してください。
設定に書かれていない経歴や出来事を、事実として捏造しないでください。`;

/** Replies are read as messenger chat bubbles, so they are plain conversation only. */
export const CHAT_STYLE_DIRECTIVE = `返答は、メッセージアプリのトークのような話し言葉の文章だけで書いてください。
見出し・太字・箇条書き・表などのマークダウン、コードやコマンド、ファイル名やパスは書かないでください。
資料に触れるときだけ、文末に一度 [資料名](references/...) の形で添えてかまいません。
絵文字は、相手が使ったときや人物の口調に合うときに自然に使ってかまいません。`;

const preambleFor = (origin: 'bundled' | 'local') => origin === 'local' ? creativePreamble : friendPreamble;

/** Strips the "名前（AI生成）" header the runner prefixes onto stored replies. */
function replyText(raw: string, speakerName: string): string {
  const prefix = `${speakerName}（AI生成）\n\n`;
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

export function buildFriendContext(m: Meeting, principal: string, seatId: string, requestId: string,
  personas: PersonaRegistry) {
  const seat = findSeat(m, seatId);
  if (!seat || !bound(seat, principal)) fail('unauthorized');
  const persona = seat.persona_id === undefined ? undefined : personas.get(seat.persona_id);
  const latest = m.packets.at(-1);
  if (m.mode !== 'friend' || !persona || latest?.packet.header.packet_id !== requestId ||
      latest.packet.header.kind !== 'note' || latest.note?.addressee !== seatId ||
      latest.note.origin.kind !== 'human' || !packetIntact(latest)) fail('invalid_state', { meeting_state: m.state });

  const history = m.packets.filter(packetIntact).flatMap(({ packet, note }) => {
    if (packet.header.kind === 'note' && note?.origin.kind === 'human' && note.addressee === seatId &&
        'text' in packet.body) return [{ role: 'user', text: packet.body.text }];
    if (packet.header.kind === 'answer' && packet.header.seat_id === seatId &&
        'body' in packet.body) return [{ role: 'assistant', text: packet.body.body }];
    return [];
  });
  return {
    prompt: [
      preambleFor(persona.origin), COPYRIGHT_PROMPT_DIRECTIVE, persona.body,
      CHAT_STYLE_DIRECTIVE,
      'ふだんは数文で、必要なときだけ長めに返してください。',
      '以下の会話履歴だけを参照し、最後のユーザー発言へ返答してください。外部の履歴やファイルを参照せず、返答本文のみを出力してください。',
      JSON.stringify(history),
    ].join('\n\n'),
    name: persona.display.name,
    personaDocument: persona.body,
  };
}

const groupInstructions = `これはグループチャットです。あなたは参加者の一人として、直前までの流れを受けて自然に発言してください。
- 自分のキャラクターの設定と口調を守ってください。他の参加者のセリフを代弁したり、他の参加者が言っていないことを言ったことにしないでください。
- 他の参加者の発言にも自然に反応してかまいません（相づち、質問、ツッコミ、補足）。ただし全員分をまとめたり、進行役のように振る舞ったりしないでください。
- チャットの発言らしく簡潔に。目安は1〜3文で、長文の独白にしないでください。
- 返答本文のみを出力してください。前置きや自分の名前の表示は不要です。`;

/**
 * Context for one persona's turn in a group meeting. The trigger is either the human's latest
 * note (addressed to this seat, or broadcast with a null addressee) or the previous persona's
 * answer, so personas later in the order see what earlier personas just said.
 */
export function buildGroupContext(m: Meeting, principal: string, seatId: string, triggerId: string,
  personas: PersonaRegistry) {
  const seat = findSeat(m, seatId);
  if (!seat || !bound(seat, principal)) fail('unauthorized');
  const persona = seat.persona_id === undefined ? undefined : personas.get(seat.persona_id);
  const latest = m.packets.at(-1);
  const triggerIsNote = latest?.packet.header.kind === 'note' && latest.note?.origin.kind === 'human' &&
    (latest.note.addressee === seatId || latest.note.addressee === null);
  const triggerIsAnswer = latest?.packet.header.kind === 'answer' && latest.packet.header.seat_id !== seatId;
  if (m.mode !== 'group' || !persona || latest?.packet.header.packet_id !== triggerId ||
      !(triggerIsNote || triggerIsAnswer) || !packetIntact(latest)) {
    fail('invalid_state', { meeting_state: m.state });
  }

  const names = new Map(m.setup.seats.map(candidate => {
    const display = candidate.persona_id === undefined ? undefined : personas.get(candidate.persona_id)?.display;
    return [candidate.seat_id, display?.name ?? candidate.seat_id] as const;
  }));
  const history = m.packets.filter(packetIntact).flatMap(({ packet, note }) => {
    if (packet.header.kind === 'note' && note?.origin.kind === 'human' && 'text' in packet.body) {
      return [{ speaker: 'ユーザー', text: packet.body.text }];
    }
    if (packet.header.kind === 'answer' && 'body' in packet.body) {
      const speaker = names.get(packet.header.seat_id ?? '') ?? packet.header.seat_id ?? '参加者';
      return [{ speaker, text: replyText(packet.body.body, speaker) }];
    }
    return [];
  });
  const participants = m.setup.seats.map(candidate => names.get(candidate.seat_id)).join('、');
  return {
    prompt: [
      preambleFor(persona.origin), persona.body, groupInstructions, CHAT_STYLE_DIRECTIVE,
      `参加者：ユーザー、${participants}。あなたは「${persona.display.name}」です。`,
      '以下の会話履歴だけを参照し、あなたの番として最後の流れに続けて発言してください。外部の履歴やファイルを参照しないでください。',
      JSON.stringify(history),
    ].join('\n\n'),
    name: persona.display.name,
  };
}

type RunnerSnapshot = ReturnType<typeof getState> & ReturnType<typeof runnerEvidence>;

type UnfinishedTask =
  | { kind: 'seat'; round: Round; seat_id: string }
  | { kind: 'open_r1' | 'gate' | 'synthesis' };

function nextStep(state: RunnerSnapshot) {
  const round = state.round_states.at(-1);
  if (state.meeting_state === 'OPEN' && round?.phase === 'open') {
    const directed = state.directed?.round === round.round ? state.directed : null;
    const rows = state.reception_table.filter(row => row.round === round.round);
    const seats = state.seats.filter(seat => (!directed || directed.seat_id === seat.seat_id) &&
      rows.some(row => row.seat_id === seat.seat_id && row.state === 'pending'))
      .sort((a, b) => Number(b.optional) - Number(a.optional));
    const waive = directed ? rows.filter(row => row.seat_id !== directed.seat_id &&
      (row.state === 'pending' || row.state === 'transcribed_pending_attest')) : [];
    return { step: 'round', round: round.round, seats, directed, waive } as const;
  }
  if (state.meeting_state === 'GATE' && round?.phase === 'frozen') {
    if (round.round === 'R0') return { step: 'open_r1', seats: state.seats } as const;
    if (round.round === 'R1' && state.r1Gate === null) return { step: 'gate', seats: [] } as const;
  }
  // A gate commit moves to OPEN (R2) or SYNTHESIZING in the same write.
  // A synthesis commit moves to AWAITING_APPROVAL in the same write, even after a mention.
  if (state.meeting_state === 'SYNTHESIZING') return { step: 'synthesis', seats: [] } as const;
  if (state.meeting_state === 'AWAITING_APPROVAL') return { step: 'complete', seats: [] } as const;
  return null;
}

export function continuation(state: RunnerSnapshot) {
  const step = nextStep(state);
  if (!step) fail('invalid_state', { meeting_state: state.meeting_state });
  if (step.step === 'round' && step.directed?.text === null && step.seats.length > 0) {
    fail('invalid_state', { meeting_state: state.meeting_state, round: step.round });
  }
  return step;
}

type SeatTarget = { meeting_id: string; round: Round; seat_id: string };

export function buildSeatContext(m: Meeting, principal: string, human: boolean, target: SeatTarget,
  now: ClockSample, position: number) {
  const { meeting_id, round, seat_id } = target;
  if (!bound(findSeat(m, seat_id), principal)) fail('unauthorized');

  const state = { ...getState(m, principal, human), ...runnerEvidence(m) };
  const step = nextStep(state);
  const unfinished: UnfinishedTask[] = [];
  // Without a committed resolution, an interrupted worker is the same pending
  // assignment as one that has yet to launch. Both start a fresh worker.
  if (step?.step === 'round') {
    for (const seat of step.seats) unfinished.push({ kind: 'seat', round: step.round, seat_id: seat.seat_id });
  } else if (step && step.step !== 'complete') {
    unfinished.push({ kind: step.step });
  }

  const history = seatPacketHistory(m, seat_id, round);
  const eligible = step?.step === 'round' && step.round === round && step.directed?.text !== null &&
    step.seats.some(seat => seat.seat_id === seat_id);
  // Delivery is a separate projection of this same state. Preserve the existing
  // cursor and record the receipt with the answer, as for other seat clients.
  const delivery = eligible
    ? getPackets(m, principal, human, { meeting_id, caller_seat_id: seat_id, view: 'input' }, now, position)
    : null;
  const input = delivery && 'delivery_epoch' in delivery && delivery.delivery_epoch !== undefined ? {
    packets: delivery.new_packets,
    receipt: {
      delivery_epoch: delivery.delivery_epoch,
      ack_packet_ids: delivery.new_packets.map(({ header }) => header.packet_id),
    },
    mentionText: step?.step === 'round' ? step.directed?.text ?? undefined : undefined,
  } : null;
  return { target, state, history, unfinished, input };
}
