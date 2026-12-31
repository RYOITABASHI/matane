import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ElementRef } from 'react';
import {
  ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { deleteMeeting, describeFacadeError, FacadeError, fetchMeeting, fetchRunner, postMention } from '../api';
import { ChatHeader, HeaderIcon } from '../components/ChatHeader';
import { AiBadge, localPersonaColor, PersonaAvatar, personaColor } from '../components/PersonaAvatar';
import { ReportDialog } from '../components/ReportDialog';
import { ActionSheet } from '../components/ActionSheet';
import { CrisisSupportCard } from '../components/CrisisSupportCard';
import { threadItems } from '../chatThread';
import { suggestsCrisis } from '../crisisSupport';
import { bodyLineHeightFor, formatTime, lineHeightFor, useTheme } from '../components/styles';
import { checkChatInput, moderateChatReply, replyModerationId, showModerationAppeal, type ModeratedChatMessage } from '../components/moderationNotice';
import { cleanReplyText, stripReplyHeading } from '../replyText';
import { useShowSources } from '../useShowSources';
import { navigation } from '../navigation';
import {
  createFriendMeeting, fetchFriendMeetings, fetchPersonas, FRIEND_SEAT_ID, OPENING_NOTE_TEXT,
  stopMeeting, upsertLocalPersona,
} from '../friendApi';
import type { Persona } from '../friendApi';
import { loadLocalPersonas, seatKindOf } from '../localPersonas';
import type { LocalPersona } from '../localPersonas';
import { pairIfUnconfigured } from '../pairing';
import { loadProductState, PROVIDERS, providerOf, updateProductState } from '../product';
import type { ProductState } from '../product';
import { loadSettings } from '../storage';
import { isPacketKind } from '../types';
import type { MeetingData, SeatKind } from '../types';

interface ChatMessage extends ModeratedChatMessage {
  at: string;
}

function messagesOf(data: MeetingData, personaName: string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const entry of data.packets.new_packets) {
    if (entry.packet_state.version !== 'current') continue;
    const { header } = entry.packet;
    if (isPacketKind(entry, 'note')) {
      const text = entry.packet.body.text;
      messages.push(text === OPENING_NOTE_TEXT
        ? { id: header.packet_id, who: 'system', text: '会話が始まりました', at: header.created_at }
        : { id: header.packet_id, who: 'me', text, at: header.created_at });
    } else if (isPacketKind(entry, 'answer')) {
      messages.push({
        id: header.packet_id, who: 'persona',
        text: stripReplyHeading(entry.packet.body.body, personaName), at: header.created_at,
      });
    }
  }
  return messages.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export default function FriendScreen() {
  const { colors, ui } = useTheme();
  const showSources = useShowSources();
  const [showSupport, setShowSupport] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [messageMenu, setMessageMenu] = useState<string>();
  const params = useLocalSearchParams<{ personaId?: string; localId?: string }>();
  const personaId = typeof params.personaId === 'string' ? params.personaId : undefined;
  const localId = typeof params.localId === 'string' ? params.localId : undefined;

  const [persona, setPersona] = useState<Persona>();
  const [local, setLocal] = useState<LocalPersona>();
  const [seatKind, setSeatKind] = useState<SeatKind>('codex-cli');
  const [product, setProduct] = useState<ProductState>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [meetingId, setMeetingId] = useState<string>();
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string>();
  const [reportOpen, setReportOpen] = useState(false);
  const [reportMessageId, setReportMessageId] = useState<string>();
  const connection = useRef<{ facadeUrl: string; token: string; kind: SeatKind } | undefined>(undefined);
  const pollTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const loggedReplies = useRef(new Set<string>());
  const scrollRef = useRef<ElementRef<typeof ScrollView>>(null);

  const targetId = localId ?? personaId;
  const title = local ? local.name : persona?.name ?? targetId ?? '友だち';
  const kind: SeatKind = local ? seatKindOf(local) : seatKind;
  const provider = PROVIDERS.find(item => item.id === providerOf(kind));
  const blocked = !!targetId && !!product?.blockedPersonaIds.includes(targetId);
  const providerStopped = product ? !product.providerEnabled[providerOf(kind)] : false;
  const consentMissing = product ? !product.aiConsent[providerOf(kind)] : false;
  const chatUnavailable = blocked || providerStopped || consentMissing;

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== undefined) {
      clearInterval(pollTimer.current);
      pollTimer.current = undefined;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const refreshMessages = useCallback(async (id: string, name: string) => {
    const conn = connection.current;
    if (!conn) return;
    const data = await fetchMeeting(conn.facadeUrl, conn.token, id);
    setMessages(messagesOf(data, name).map(message =>
      moderateChatReply(message, { personaId: targetId, meetingId: id }, loggedReplies.current)));
  }, [targetId]);

  const pollUntilIdle = useCallback((id: string, name: string) => {
    stopPolling();
    let ticks = 0;
    pollTimer.current = setInterval(() => {
      ticks += 1;
      void (async () => {
        const conn = connection.current;
        if (!conn) return;
        try {
          const [runner] = await Promise.all([
            fetchRunner(conn.facadeUrl, conn.token, id),
            refreshMessages(id, name),
          ]);
          if (runner.phase !== 'running' || ticks > 90) {
            stopPolling();
            setGenerating(false);
            if (runner.phase === 'error') {
              setError('返事の生成に失敗しました。提供元の上限や認証の状態が原因のことがあります。時間をおいて再度お試しください。');
            }
            await refreshMessages(id, name).catch(() => undefined);
          }
        } catch {
          if (ticks > 90) {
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
        setProduct(await loadProductState());
        await pairIfUnconfigured();
        const settings = await loadSettings();
        if (!settings.facadeUrl.trim()) {
          if (active) setError('端末内の実行環境に接続できていません。設定画面から接続を確認してください。');
          return;
        }
        // A persona created in the app runs on the seat it was distilled with (set below).
        let resolvedKind: SeatKind = 'codex-cli';
        let facadePersonaId: string | undefined;
        let personaName: string | undefined;
        if (localId) {
          const locals = await loadLocalPersonas();
          const found = locals.find(item => item.id === localId);
          if (!active) return;
          setLocal(found);
          if (!found) {
            setError('この人格は見つかりませんでした。');
            return;
          }
          resolvedKind = seatKindOf(found);
          facadePersonaId = found.id;
          personaName = found.name;
          // Make sure the facade can run this persona (registration is idempotent).
          await upsertLocalPersona(settings.facadeUrl, settings.token, {
            id: found.id, name: found.name, personality: found.personality, material: found.material,
            provenance: found.provenance,
            blind_spots: found.blind_spots,
            casebook: found.casebook,
            voice: found.voice,
          });
        } else if (personaId) {
          const personas = await fetchPersonas(settings.facadeUrl, settings.token);
          if (!active) return;
          const found = personas.find(item => item.id === personaId);
          setPersona(found);
          facadePersonaId = personaId;
          personaName = found?.name ?? personaId;
        }
        if (!active || !facadePersonaId || !personaName) return;
        setSeatKind(resolvedKind);
        connection.current = { facadeUrl: settings.facadeUrl, token: settings.token, kind: resolvedKind };
        const meetings = await fetchFriendMeetings(settings.facadeUrl, settings.token, facadePersonaId);
        if (!active) return;
        const latest = [...meetings].sort((a, b) =>
          (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at))[0];
        if (latest) {
          setMeetingId(latest.meeting_id);
          await refreshMessages(latest.meeting_id, personaName);
        }
      } catch (cause) {
        if (active) {
          setError(cause instanceof FacadeError ? describeFacadeError(cause) : '会話の読み込みに失敗しました');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [personaId, localId, refreshMessages]);

  async function ensureMeeting(): Promise<string | undefined> {
    const conn = connection.current;
    if (!conn || !targetId) return undefined;
    if (meetingId) return meetingId;
    const created = await createFriendMeeting(conn.facadeUrl, conn.token,
      { id: targetId, name: title, description: '', tags: [], blind_spots: '', validation: '' }, conn.kind);
    setMeetingId(created.meeting_id);
    return created.meeting_id;
  }

  async function startConversation() {
    const conn = connection.current;
    if (!conn || generating || chatUnavailable) return;
    setError(undefined);
    setGenerating(true);
    try {
      const id = await ensureMeeting();
      if (!id) throw new Error('no meeting');
      await postMention(conn.facadeUrl, conn.token, id,
        { seat_id: FRIEND_SEAT_ID, text: OPENING_NOTE_TEXT });
      await refreshMessages(id, title).catch(() => undefined);
      pollUntilIdle(id, title);
    } catch (cause) {
      setGenerating(false);
      setError(cause instanceof FacadeError ? describeFacadeError(cause) : '会話を始められませんでした');
    }
  }

  async function send() {
    const conn = connection.current;
    const text = draft.trim();
    if (!conn || !text || generating || chatUnavailable) return;
    if (!checkChatInput(text, { personaId: targetId, meetingId })) return;
    if (suggestsCrisis(text)) setShowSupport(true);
    setDraft('');
    setError(undefined);
    setGenerating(true);
    try {
      const id = await ensureMeeting();
      if (!id) throw new Error('no meeting');
      await postMention(conn.facadeUrl, conn.token, id, { seat_id: FRIEND_SEAT_ID, text });
      await refreshMessages(id, title).catch(() => undefined);
      pollUntilIdle(id, title);
    } catch (cause) {
      setGenerating(false);
      setError(cause instanceof FacadeError ? describeFacadeError(cause) : '送信に失敗しました');
    }
  }

  async function stop() {
    const conn = connection.current;
    if (!conn || !meetingId) return;
    try {
      await stopMeeting(conn.facadeUrl, conn.token, meetingId);
    } catch (cause) {
      setError(cause instanceof FacadeError ? describeFacadeError(cause) : '停止に失敗しました');
    }
  }

  function startNewConversation() {
    Alert.alert('新しい会話を始めますか', '今の会話は一覧に残り、新しい会話が始まります。', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '始める',
        onPress: () => {
          stopPolling();
          setGenerating(false);
          setMeetingId(undefined);
          setMessages([]);
        },
      },
    ]);
  }

  function deleteHistory() {
    const conn = connection.current;
    if (!conn || !meetingId) return;
    const id = meetingId;
    Alert.alert('この会話の履歴を削除しますか', '削除した履歴は元に戻せません。', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '削除',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            try {
              await deleteMeeting(conn.facadeUrl, conn.token, id);
              stopPolling();
              setGenerating(false);
              setMeetingId(undefined);
              setMessages([]);
            } catch (cause) {
              setError(cause instanceof FacadeError ? describeFacadeError(cause) : '削除に失敗しました');
            }
          })();
        },
      },
    ]);
  }

  async function toggleBlock() {
    if (!targetId || !product) return;
    const next = blocked
      ? product.blockedPersonaIds.filter(id => id !== targetId)
      : [...product.blockedPersonaIds, targetId];
    setProduct(await updateProductState({ blockedPersonaIds: next }));
  }

  const avatarColor = local ? localPersonaColor(local.colorIndex) : personaColor(targetId ?? '');

  function renderMessage(message: ChatMessage, first: boolean) {
    if (message.who === 'system') {
      return (
        <View key={message.id} style={styles.pillRow}>
          <Text style={[styles.pill, { backgroundColor: colors.pill, color: colors.pillInk }]}>{message.text}</Text>
          {message.moderation && <Pressable accessibilityRole="button" style={ui.button}
            onPress={() => {
              if (message.moderation) showModerationAppeal(replyModerationId(message.id), message.moderation,
                { personaId: targetId, meetingId, messageId: message.id });
            }}>
            <Text style={[ui.label, ui.buttonText]}>誤判定の申告</Text>
          </Pressable>}
        </View>
      );
    }
    if (message.who === 'me') {
      return (
        <View key={message.id} style={[styles.bubbleRow, styles.ownRow, first && styles.runStart]}>
          <Text style={[styles.time, { color: colors.meta }]}>{formatTime(message.at)}</Text>
          <View style={[styles.bubble, { backgroundColor: colors.ownBubble }]}>
            <Text selectable style={[styles.bubbleText, { color: colors.ownInk }]}>{message.text}</Text>
          </View>
        </View>
      );
    }
    return (
      <View key={message.id} style={[styles.bubbleRow, first && styles.runStart]}>
        {first ? <PersonaAvatar name={title} color={avatarColor} size={36} /> : <View style={styles.avatarSpace} />}
        <View style={styles.personaColumn}>
          {first && <Text style={[styles.speaker, { color: colors.meta }]}>{title}</Text>}
          <View style={styles.personaLine}>
            <Pressable accessibilityHint="長押しでメニュー" onLongPress={() => setMessageMenu(message.id)}
              style={[styles.bubble, { backgroundColor: colors.bubble }]}>
              <Text style={[styles.bubbleText, { color: colors.bubbleInk }]}>{cleanReplyText(message.text, showSources)}</Text>
            </Pressable>
            <Text style={[styles.time, { color: colors.meta }]}>{formatTime(message.at)}</Text>
          </View>
        </View>
      </View>
    );
  }

  const header = (
    <ChatHeader title={title} onBack={() => navigation.back()} backgroundColor={colors.header}>
      {(personaId || localId) && (
        <HeaderIcon glyph="ⓘ" label="プロフィール" onPress={() => navigation.push({
          pathname: '/persona', params: personaId ? { personaId } : { localId: localId ?? '' },
        })} />
      )}
      <HeaderIcon glyph="⋯" label="その他の操作" onPress={() => setMenuOpen(true)} />
    </ChatHeader>
  );

  return (
    <View style={[styles.screen, { backgroundColor: colors.chatBg }]}>
      {header}
      <View style={[styles.notice, { backgroundColor: colors.announce }]}>
        <AiBadge />
        <Text style={[styles.noticeText, { color: colors.meta }]}>
          AI生成の対話相手です。この会話の履歴だけが文脈に使われ、会話をまたぐ自動記憶はありません。
        </Text>
      </View>

      {blocked && (
        <View style={[styles.banner, { backgroundColor: colors.redBackground }]}>
          <Text style={ui.body}>この人格はブロック中です。会話はできません。</Text>
          <Pressable accessibilityRole="button" style={ui.button} onPress={() => void toggleBlock()}>
            <Text style={[ui.label, ui.buttonText]}>ブロックを解除する</Text>
          </Pressable>
        </View>
      )}
      {!blocked && providerStopped && (
        <View style={[styles.banner, { backgroundColor: colors.announce }]}>
          <Text style={ui.body}>
            {provider?.label}は設定で停止中です。会話を再開するには設定画面で提供元を再開してください。
          </Text>
        </View>
      )}
      {!blocked && !providerStopped && consentMissing && (
        <View style={[styles.banner, { backgroundColor: colors.announce }]}>
          <Text style={ui.body}>
            {provider?.label}への送信同意がないため、会話できません。設定画面の「AI提供元」から同意できます。
          </Text>
        </View>
      )}

      {loading ? (
        <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.center} />
      ) : (
        <ScrollView ref={scrollRef} style={styles.flex} contentContainerStyle={styles.thread}
          onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}>
          {messages.length === 0 && !error && (
            <View style={styles.centerBlock}>
              <PersonaAvatar name={title}
                color={local ? localPersonaColor(local.colorIndex) : personaColor(targetId ?? '')} size={64} />
              <Text style={[ui.muted, styles.centerText]}>
                まだ会話がありません。「会話をはじめる」を押すと、{title}から最初の一言が届きます。
              </Text>
              <Pressable accessibilityRole="button" style={[ui.button, ui.primary, chatUnavailable && ui.disabled]}
                disabled={chatUnavailable || generating} onPress={() => void startConversation()}>
                <Text style={[ui.primaryText, ui.buttonText]}>会話をはじめる</Text>
              </Pressable>
            </View>
          )}
          {threadItems(messages, new Date()).map(item => item.kind === 'date' ? (
            <View key={item.key} style={styles.pillRow}>
              <Text style={[styles.pill, { backgroundColor: colors.pill, color: colors.pillInk }]}>{item.label}</Text>
            </View>
          ) : renderMessage(item.message, item.first))}
          {generating && (
            <View style={styles.bubbleRow}>
              <PersonaAvatar name={title} color={avatarColor} size={36} />
              <View style={[styles.bubble, { backgroundColor: colors.bubble }]}>
                <Text style={[styles.bubbleText, { color: colors.meta }]}>…</Text>
              </View>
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

      <View style={[styles.composer, { backgroundColor: colors.composerBar, borderTopColor: colors.border }]}>
        <TextInput value={draft} onChangeText={setDraft} placeholder="メッセージを入力"
          placeholderTextColor={colors.muted} multiline accessibilityLabel="メッセージ入力"
          editable={!chatUnavailable}
          style={[styles.input, { backgroundColor: colors.inputBg, color: colors.ink }]} />
        {generating ? (
          <Pressable accessibilityRole="button" accessibilityLabel="返事を止める" onPress={() => void stop()}
            style={[ui.button, styles.sendButton]}>
            <Text style={[ui.label, ui.buttonText]}>停止</Text>
          </Pressable>
        ) : (
          <Pressable accessibilityRole="button" accessibilityLabel="送信" onPress={() => void send()}
            disabled={!draft.trim() || chatUnavailable}
            style={[ui.button, ui.primary, styles.sendButton, (!draft.trim() || chatUnavailable) && ui.disabled]}>
            <Text style={[ui.primaryText, ui.buttonText]}>送信</Text>
          </Pressable>
        )}
      </View>

      <ReportDialog visible={reportOpen} personaId={targetId} personaName={title}
        messageId={reportMessageId} meetingId={reportMessageId ? meetingId : undefined}
        onClose={() => { setReportOpen(false); setReportMessageId(undefined); }} />
      <ActionSheet visible={menuOpen} title={title} onClose={() => setMenuOpen(false)} actions={[
        ...(meetingId && !generating ? [
          { label: '新しい会話をはじめる', onPress: startNewConversation },
          { label: '会話の履歴を削除', onPress: deleteHistory, destructive: true },
        ] : []),
        { label: '通報する', onPress: () => setReportOpen(true) },
        { label: blocked ? 'ブロックを解除する' : 'ブロックする', onPress: () => void toggleBlock(), destructive: !blocked },
      ]} />
      <ActionSheet visible={!!messageMenu} title="メッセージ" onClose={() => setMessageMenu(undefined)} actions={[
        { label: 'このメッセージを通報する', onPress: () => { setReportMessageId(messageMenu); setReportOpen(true); } },
      ]} />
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
  banner: { padding: 12, gap: 8 },
  thread: { padding: 12, gap: 4 },
  runStart: { marginTop: 8 },
  avatarSpace: { width: 36 },
  pillRow: { alignItems: 'center', marginVertical: 8, gap: 6 },
  pill: {
    overflow: 'hidden', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3,
    fontSize: 12, lineHeight: lineHeightFor(12),
  },
  sendButton: { minWidth: 64 },
  bubbleRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  ownRow: { justifyContent: 'flex-end' },
  personaColumn: { flex: 1, minWidth: 0, gap: 2 },
  personaLine: { flexDirection: 'row', alignItems: 'flex-end', gap: 6 },
  speaker: { fontSize: 12, lineHeight: lineHeightFor(12), marginLeft: 2 },
  bubble: { maxWidth: '78%', borderRadius: 18, paddingHorizontal: 13, paddingVertical: 9 },
  bubbleText: { fontSize: 15, lineHeight: bodyLineHeightFor(15) },
  time: { fontSize: 11, lineHeight: lineHeightFor(11) },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12, flex: 1 },
  centerBlock: { alignItems: 'center', gap: 12, padding: 24 },
  centerText: { textAlign: 'center' },
  errorBar: { paddingHorizontal: 12, paddingVertical: 8, fontSize: 13, lineHeight: lineHeightFor(13) },
  composer: {
    flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1, minHeight: 44, maxHeight: 120, borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 10, fontSize: 16,
  },
});
