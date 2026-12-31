import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ElementRef } from 'react';
import {
  ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { describeFacadeError, FacadeError, fetchMeeting, fetchRunner, postMention } from '../api';
import { ChatHeader } from '../components/ChatHeader';
import { AiBadge, localPersonaColor, PersonaAvatar } from '../components/PersonaAvatar';
import { ReportDialog } from '../components/ReportDialog';
import { CrisisSupportCard } from '../components/CrisisSupportCard';
import { threadItems } from '../chatThread';
import { suggestsCrisis } from '../crisisSupport';
import { checkChatInput } from '../components/moderationNotice';
import { bodyLineHeightFor, formatTime, lineHeightFor, useTheme } from '../components/styles';
import { cleanReplyText, stripReplyHeading } from '../replyText';
import { useShowSources } from '../useShowSources';
import { navigation } from '../navigation';
import { GROUP_BROADCAST_SEAT_ID, OPENING_NOTE_TEXT, stopMeeting, upsertLocalPersona } from '../friendApi';
import { loadGroups } from '../groups';
import type { GroupMember, GroupRecord } from '../groups';
import { loadLocalPersonas } from '../localPersonas';
import type { LocalPersona } from '../localPersonas';
import { pairIfUnconfigured } from '../pairing';
import { loadSettings } from '../storage';
import { isPacketKind } from '../types';
import type { MeetingData } from '../types';

interface GroupMessage {
  id: string;
  who: 'me' | 'persona' | 'system';
  text: string;
  at: string;
  seatId?: string;
  addressedTo?: string;
}

type DisplayMember = GroupMember & { name: string };

function messagesOf(data: MeetingData, members: DisplayMember[]): GroupMessage[] {
  const messages: GroupMessage[] = [];
  for (const entry of data.packets.new_packets) {
    if (entry.packet_state.version !== 'current') continue;
    const { header } = entry.packet;
    if (isPacketKind(entry, 'note')) {
      // A mention is stored as a note whose seat_id is the addressee ('group' = everyone).
      const text = entry.packet.body.text;
      const seatId = header.seat_id ?? undefined;
      messages.push(text === OPENING_NOTE_TEXT
        ? { id: header.packet_id, who: 'system', text: '会話が始まりました', at: header.created_at }
        : {
            id: header.packet_id, who: 'me', text, at: header.created_at, seatId,
            addressedTo: seatId && seatId !== GROUP_BROADCAST_SEAT_ID
              ? members.find(member => member.seatId === seatId)?.name
              : undefined,
          });
    } else if (isPacketKind(entry, 'answer')) {
      const member = members.find(item => item.seatId === header.seat_id);
      messages.push({
        id: header.packet_id, who: 'persona',
        text: stripReplyHeading(entry.packet.body.body, member?.name),
        at: header.created_at, seatId: header.seat_id ?? undefined,
      });
    }
  }
  return messages.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export default function GroupScreen() {
  const { colors, ui } = useTheme();
  const showSources = useShowSources();
  const [showSupport, setShowSupport] = useState(false);
  const params = useLocalSearchParams<{ groupId?: string }>();
  const groupId = typeof params.groupId === 'string' ? params.groupId : undefined;

  const [group, setGroup] = useState<GroupRecord>();
  const [displayMembers, setDisplayMembers] = useState<DisplayMember[]>([]);
  const [locals, setLocals] = useState<LocalPersona[]>([]);
  const displayMembersRef = useRef<DisplayMember[]>([]);
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [targetSeat, setTargetSeat] = useState<string>(GROUP_BROADCAST_SEAT_ID);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string>();
  const [reportSeat, setReportSeat] = useState<DisplayMember>();
  const connection = useRef<{ facadeUrl: string; token: string } | undefined>(undefined);
  const pollTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const scrollRef = useRef<ElementRef<typeof ScrollView>>(null);

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== undefined) {
      clearInterval(pollTimer.current);
      pollTimer.current = undefined;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const refreshMessages = useCallback(async (record: GroupRecord) => {
    const conn = connection.current;
    if (!conn) return;
    const data = await fetchMeeting(conn.facadeUrl, conn.token, record.meetingId);
    setMessages(messagesOf(data, displayMembersRef.current));
  }, []);

  const pollUntilIdle = useCallback((record: GroupRecord) => {
    stopPolling();
    let ticks = 0;
    pollTimer.current = setInterval(() => {
      ticks += 1;
      void (async () => {
        const conn = connection.current;
        if (!conn) return;
        try {
          const [runner] = await Promise.all([
            fetchRunner(conn.facadeUrl, conn.token, record.meetingId),
            refreshMessages(record),
          ]);
          if (runner.phase !== 'running' || ticks > 120) {
            stopPolling();
            setGenerating(false);
            if (runner.phase === 'error') {
              setError('返事の生成に失敗しました。提供元の上限や認証の状態が原因のことがあります。時間をおいて再度お試しください。');
            }
            await refreshMessages(record).catch(() => undefined);
          }
        } catch {
          if (ticks > 120) {
            stopPolling();
            setGenerating(false);
          }
        }
      })();
    }, 2_000);
  }, [refreshMessages, stopPolling]);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError(undefined);
      try {
        if (!groupId) throw new Error('no group');
        const record = (await loadGroups()).find(item => item.meetingId === groupId);
        if (!active) return;
        if (!record) {
          setError('このグループは見つかりませんでした。');
          return;
        }
        setGroup(record);
        const storedLocals = await loadLocalPersonas();
        setLocals(storedLocals);
        const display = record.members.map(member => ({
          ...member,
          name: storedLocals.find(item => item.id === member.personaId)?.name ?? 'メンバー',
        }));
        displayMembersRef.current = display;
        setDisplayMembers(display);
        await pairIfUnconfigured();
        const settings = await loadSettings();
        if (!settings.facadeUrl.trim()) {
          if (active) setError('端末内の実行環境に接続できていません。設定画面から接続を確認してください。');
          return;
        }
        connection.current = { facadeUrl: settings.facadeUrl, token: settings.token };
        // Registration is idempotent: make sure every member is runnable.
        for (const member of record.members) {
          const found = storedLocals.find(item => item.id === member.personaId);
          if (found) {
            await upsertLocalPersona(settings.facadeUrl, settings.token, {
              id: found.id, name: found.name, personality: found.personality, material: found.material,
            });
          }
        }
        await refreshMessages(record);
      } catch (cause) {
        if (active) {
          setError(cause instanceof FacadeError ? describeFacadeError(cause) : 'グループの読み込みに失敗しました');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [groupId, refreshMessages]);

  async function send() {
    const conn = connection.current;
    const text = draft.trim();
    if (!conn || !group || !text || generating) return;
    if (!checkChatInput(text, { meetingId: group.meetingId })) return;
    if (suggestsCrisis(text)) setShowSupport(true);
    setDraft('');
    setError(undefined);
    setGenerating(true);
    try {
      await postMention(conn.facadeUrl, conn.token, group.meetingId, { seat_id: targetSeat, text });
      await refreshMessages(group).catch(() => undefined);
      pollUntilIdle(group);
    } catch (cause) {
      setGenerating(false);
      setError(cause instanceof FacadeError ? describeFacadeError(cause) : '送信に失敗しました');
    }
  }

  async function stop() {
    const conn = connection.current;
    if (!conn || !group) return;
    try {
      await stopMeeting(conn.facadeUrl, conn.token, group.meetingId);
    } catch (cause) {
      setError(cause instanceof FacadeError ? describeFacadeError(cause) : '停止に失敗しました');
    }
  }

  function memberOf(message: GroupMessage): DisplayMember | undefined {
    return displayMembers.find(member => member.seatId === message.seatId);
  }

  function colorOf(member: DisplayMember): string {
    const found = locals.find(item => item.id === member.personaId);
    return localPersonaColor(found ? found.colorIndex : 0);
  }

  function renderMessage(message: GroupMessage, first: boolean) {
    if (message.who === 'system') {
      return (
        <View key={message.id} style={styles.pillRow}>
          <Text style={[styles.pill, { backgroundColor: colors.pill, color: colors.pillInk }]}>{message.text}</Text>
        </View>
      );
    }
    if (message.who === 'me') {
      return (
        <View key={message.id} style={[styles.bubbleRow, styles.ownRow, first && styles.runStart]}>
          <Text style={[styles.time, { color: colors.meta }]}>{formatTime(message.at)}</Text>
          <View style={[styles.bubble, { backgroundColor: colors.ownBubble }]}>
            {!!message.addressedTo && (
              <Text style={[styles.addressed, { color: colors.ownInk }]}>{message.addressedTo} へ</Text>
            )}
            <Text selectable style={[styles.bubbleText, { color: colors.ownInk }]}>{message.text}</Text>
          </View>
        </View>
      );
    }
    const member = memberOf(message);
    return (
      <View key={message.id} style={[styles.bubbleRow, first && styles.runStart]}>
        {first
          ? <PersonaAvatar name={member?.name ?? '?'} color={member ? colorOf(member) : colors.accent} size={36} />
          : <View style={styles.avatarSpace} />}
        <View style={styles.personaColumn}>
          {first && <Text style={[styles.speaker, { color: colors.meta }]}>{member?.name ?? 'メンバー'}</Text>}
          <View style={styles.personaLine}>
            <Pressable accessibilityHint="長押しで通報" onLongPress={() => { if (member) setReportSeat(member); }}
              style={[styles.bubble, { backgroundColor: colors.bubble }]}>
              <Text style={[styles.bubbleText, { color: colors.bubbleInk }]}>{cleanReplyText(message.text, showSources)}</Text>
            </Pressable>
            <Text style={[styles.time, { color: colors.meta }]}>{formatTime(message.at)}</Text>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.chatBg }]}>
      <ChatHeader title={group?.name ?? 'グループ'} onBack={() => navigation.back()} backgroundColor={colors.header} />
      <View style={[styles.notice, { backgroundColor: colors.announce }]}>
        <AiBadge />
        <Text style={[styles.noticeText, { color: colors.meta }]}>
          グループ内の発言はすべてAI生成です。あなたが送ると、メンバーが順番に返事をします。メッセージを長押しすると通報できます。
        </Text>
      </View>

      {loading ? (
        <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.center} />
      ) : (
        <ScrollView ref={scrollRef} style={styles.flex} contentContainerStyle={styles.thread}
          onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}>
          {messages.length === 0 && !error && (
            <Text style={[ui.muted, styles.centerText]}>
              まだ発言がありません。下の入力欄から話しかけると、メンバー全員が順番に返事をします。
            </Text>
          )}
          {threadItems(messages.map(message => ({ ...message, speaker: message.seatId })), new Date()).map(item =>
            item.kind === 'date' ? (
              <View key={item.key} style={styles.pillRow}>
                <Text style={[styles.pill, { backgroundColor: colors.pill, color: colors.pillInk }]}>{item.label}</Text>
              </View>
            ) : renderMessage(item.message, item.first))}
          {generating && (
            <View style={styles.pillRow}>
              <Text style={[styles.pill, { backgroundColor: colors.pill, color: colors.pillInk }]}>メンバーが考え中…</Text>
            </View>
          )}
          {showSupport && <CrisisSupportCard onClose={() => setShowSupport(false)} />}
        </ScrollView>
      )}

      {!!error && (
        <Text accessibilityLiveRegion="polite" style={[styles.errorBar, { color: colors.red, backgroundColor: colors.redBackground }]}>
          {error}
        </Text>
      )}

      {!!group && (
        <View style={[styles.targetRow, { backgroundColor: colors.composerBar, borderTopColor: colors.border }]}>
          <Text style={[styles.targetLabel, { color: colors.meta }]}>宛先</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.targetChips}>
            <Pressable accessibilityRole="button"
              style={[styles.chip, targetSeat === GROUP_BROADCAST_SEAT_ID && styles.chipActive,
                { borderColor: colors.border }]}
              onPress={() => setTargetSeat(GROUP_BROADCAST_SEAT_ID)}>
              <Text style={ui.label}>全員</Text>
            </Pressable>
            {displayMembers.map(member => (
              <Pressable key={member.seatId} accessibilityRole="button"
                style={[styles.chip, targetSeat === member.seatId && styles.chipActive, { borderColor: colors.border }]}
                onPress={() => setTargetSeat(member.seatId)}>
                <Text style={ui.label}>{member.name}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}

      <View style={[styles.composer, { backgroundColor: colors.composerBar, borderTopColor: colors.border }]}>
        <TextInput value={draft} onChangeText={setDraft} placeholder="グループに話しかける"
          placeholderTextColor={colors.muted} multiline accessibilityLabel="メッセージ入力"
          style={[styles.input, { backgroundColor: colors.inputBg, color: colors.ink }]} />
        {generating ? (
          <Pressable accessibilityRole="button" accessibilityLabel="返事を止める" onPress={() => void stop()}
            style={[ui.button, styles.sendButton]}>
            <Text style={[ui.label, ui.buttonText]}>停止</Text>
          </Pressable>
        ) : (
          <Pressable accessibilityRole="button" accessibilityLabel="送信" onPress={() => void send()}
            disabled={!draft.trim()}
            style={[ui.button, ui.primary, styles.sendButton, !draft.trim() && ui.disabled]}>
            <Text style={[ui.primaryText, ui.buttonText]}>送信</Text>
          </Pressable>
        )}
      </View>

      <ReportDialog visible={!!reportSeat} personaId={reportSeat?.personaId}
        personaName={reportSeat?.name} onClose={() => setReportSeat(undefined)} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  notice: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8,
  },
  noticeText: { flex: 1, fontSize: 12, lineHeight: lineHeightFor(12) },
  thread: { padding: 12, gap: 4 },
  bubbleRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  ownRow: { justifyContent: 'flex-end' },
  personaColumn: { flex: 1, minWidth: 0, gap: 2 },
  personaLine: { flexDirection: 'row', alignItems: 'flex-end', gap: 6 },
  speaker: { fontSize: 12, lineHeight: lineHeightFor(12), marginLeft: 2 },
  runStart: { marginTop: 8 },
  avatarSpace: { width: 36 },
  pillRow: { alignItems: 'center', marginVertical: 8 },
  pill: {
    overflow: 'hidden', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3,
    fontSize: 12, lineHeight: lineHeightFor(12),
  },
  sendButton: { minWidth: 64 },
  bubble: { maxWidth: '78%', borderRadius: 18, paddingHorizontal: 13, paddingVertical: 9 },
  bubbleText: { fontSize: 15, lineHeight: bodyLineHeightFor(15) },
  addressed: { fontSize: 12, lineHeight: lineHeightFor(12), marginBottom: 2 },
  time: { fontSize: 11, lineHeight: lineHeightFor(11) },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12, flex: 1 },
  centerText: { textAlign: 'center', padding: 16 },
  errorBar: { paddingHorizontal: 12, paddingVertical: 8, fontSize: 13, lineHeight: lineHeightFor(13) },
  targetRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  targetLabel: { fontSize: 12, lineHeight: lineHeightFor(12) },
  targetChips: { gap: 6, paddingRight: 4 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  chipActive: { borderWidth: 2 },
  composer: {
    flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1, minHeight: 44, maxHeight: 120, borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 10, fontSize: 16,
  },
});
