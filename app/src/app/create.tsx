import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import {
  cancelNuwaDraft, createNuwaDraft, deleteMeeting, fetchCliSeatKinds, fetchMeeting, fetchNuwaDraft, fetchNuwaOutput, fetchRunner, findNuwaDraft,
  resumeNuwaDraft, retryNuwaDraft, runNuwaDraft,
} from '../api';
import type { NuwaDraftState } from '../api';
import { confirmMaterialConsent } from '../components/materialConsentPrompt';
import { checkChatInput, moderateChatReply, replyModerationId, showModerationAppeal, type ModeratedChatMessage } from '../components/moderationNotice';
import { useTheme } from '../components/styles';
import { createFriendMeeting, FRIEND_SEAT_ID, OPENING_NOTE_TEXT, upsertLocalPersona } from '../friendApi';
import { cleanReplyText, stripReplyHeading } from '../replyText';
import { useShowSources } from '../useShowSources';
import { navigation } from '../navigation';
import { clearNuwaCreateDraft, loadNuwaCreateDraft, saveNuwaCreateDraft } from '../nuwa-create-draft';
import type { NuwaCreateDraft } from '../nuwa-create-draft';
import { extractMaterialText, materialCharacterCount, materialProvenance } from '../nuwaMaterials';
import type { NuwaMaterial } from '../nuwaMaterials';
import { NUWA_PROVENANCE } from '../nuwaProvenance';
import { phaseLabel, TIER_LABELS, TIERS, type NuwaTier } from '../nuwaLabels';
import { AVATAR_COLORS, clearPendingDraft, newLocalPersonaId, savePersonaWithinSlots, stashPendingDraft } from '../localPersonas';
import { loadProductState, PROVIDERS } from '../product';
import { loadSettings } from '../storage';
import { isPacketKind } from '../types';
import type { MeetingData } from '../types';
import { councilHost } from '../../modules/council-host';

const PHASES = ['定题', '先验快照', '采集・封存', '提炼', '成形', '验证'];
const TIER_ESTIMATES: Record<NuwaTier, string> = {
  快速: TIER_LABELS.快速.note,
  标准: TIER_LABELS.标准.note,
  深度: TIER_LABELS.深度.note,
};



interface NuwaOutput {
  name?: string;
  personality?: string;
  core?: string;
  material?: string;
  copyright_blocked?: boolean;
  casebook?: string;
  voice?: string;
  blind_spots?: string;
  validation?: string;
  grounding_flags?: Array<{ file?: string; line?: number; quote?: string; status?: string }>;
}

function elapsedText(milliseconds?: number): string {
  if (!milliseconds) return '0分';
  const seconds = Math.floor(milliseconds / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (hours) return `${hours}時間${minutes}分`;
  return `${minutes}分`;
}

function previewMessagesOf(data: MeetingData, personaName: string): ModeratedChatMessage[] {
  const messages: ModeratedChatMessage[] = [];
  for (const entry of data.packets.new_packets) {
    if (entry.packet_state.version !== 'current') continue;
    if (isPacketKind(entry, 'note')) {
      const text = entry.packet.body.text;
      messages.push({
        id: entry.packet.header.packet_id,
        who: text === OPENING_NOTE_TEXT ? 'system' : 'me',
        text: text === OPENING_NOTE_TEXT ? '会話が始まりました' : text,
      });
    }
    if (isPacketKind(entry, 'answer')) {
      messages.push({
        id: entry.packet.header.packet_id,
        who: 'persona',
        text: stripReplyHeading(entry.packet.body.body, personaName),
      });
    }
  }
  return messages;
}

function materialBody(materials: readonly NuwaMaterial[]): NuwaMaterial[] {
  return materials.map(material => ({ ...material }));
}

function newMaterial(name: string, text: string, origin: NuwaMaterial['origin'], type = 'text/plain'): NuwaMaterial {
  return {
    id: `material-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    text,
    type,
    origin,
    created_at: new Date().toISOString(),
  };
}

export default function CreatePersonaScreen() {
  const { colors, ui } = useTheme();
  const showSources = useShowSources();
  const [ready, setReady] = useState(false);
  const [restorePending, setRestorePending] = useState(false);
  const [id, setId] = useState(() => newLocalPersonaId());
  const [name, setName] = useState('');
  const [focus, setFocus] = useState('');
  const [tier, setTier] = useState<'快速' | '标准' | '深度'>('标准');
  const [webResearch, setWebResearch] = useState(true);
  const [subject, setSubject] = useState<'historical' | 'living'>('historical');
  const [webDeclared, setWebDeclared] = useState(false);
  const [seatNote, setSeatNote] = useState('AI のサインイン状態を確認中です。');
  const [colorIndex, setColorIndex] = useState(0);
  const [materials, setMaterials] = useState<NuwaMaterial[]>([]);
  const [state, setState] = useState<NuwaDraftState>();
  const [output, setOutput] = useState<NuwaOutput>();
  const [error, setError] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [previewMeetingId, setPreviewMeetingId] = useState<string>();
  const [previewMessages, setPreviewMessages] = useState<ModeratedChatMessage[]>([]);
  const [previewText, setPreviewText] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const connection = useRef<{ url: string; token: string } | undefined>(undefined);
  const pollTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const previewTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const previewMeetingRef = useRef<string | undefined>(undefined);
  const savedRef = useRef(false);
  const createdRemotely = useRef(false);

  const running = state?.status === 'running';
  // Distillation needs at least one material with text; the facade refuses a material-free draft too.
  const hasMaterialText = materials.some(material => material.text.trim());
  // Web research may stand in for materials once the user accepts the declaration for the subject.
  const sourcesReady = webResearch ? webDeclared : hasMaterialText;
  const completed = state?.status === 'completed' || state?.phase === '验证';
  const provider = PROVIDERS.find(item => item.id === 'codex-cli');

  const ensureConnection = useCallback(async () => {
    if (connection.current) return connection.current;
    const settings = await loadSettings();
    if (!settings.facadeUrl.trim()) {
      throw new Error('端末内の実行環境に接続できませんでした。設定画面で接続を確認してください。');
    }
    const next = { url: settings.facadeUrl, token: settings.token };
    connection.current = next;
    return next;
  }, []);

  const refresh = useCallback(async () => {
    const conn = await ensureConnection();
    const next = await fetchNuwaDraft(conn.url, conn.token, id);
    setState(next);
    if (next.status === 'completed' || next.phase === '验证') {
      const value = await fetchNuwaOutput(conn.url, conn.token, id);
      setOutput(value as NuwaOutput);
    }
    return next;
  }, [ensureConnection, id]);

  const restoreRemoteDraft = useCallback(async (draftId: string, isActive: () => boolean = () => true) => {
    setRestorePending(true);
    setError('');
    try {
      const conn = await ensureConnection();
      const next = await findNuwaDraft(conn.url, conn.token, draftId);
      if (!isActive()) return;
      createdRemotely.current = next !== undefined;
      if (next) {
        setState(next);
        if (next.status === 'completed' || next.phase === '验证') {
          const value = await fetchNuwaOutput(conn.url, conn.token, draftId);
          if (isActive()) setOutput(value as NuwaOutput);
        }
      }
      if (isActive()) setRestorePending(false);
    } catch {
      if (isActive()) {
        connection.current = undefined;
        setError('下書きを取得できませんでした。接続を確認して再試行してください。');
      }
    }
  }, [ensureConnection]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) clearInterval(pollTimer.current);
    pollTimer.current = undefined;
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const draft = await loadNuwaCreateDraft();
      if (!active) return;
      if (draft) {
        setId(draft.id);
        setName(draft.name);
        setFocus(draft.focus);
        setTier(draft.tier);
        setWebResearch(draft.webResearch === true);
        setSubject(draft.subject === 'living' ? 'living' : 'historical');
        setWebDeclared(draft.webDeclared === true);
        setColorIndex(draft.colorIndex);
        setMaterials(draft.materials);
        createdRemotely.current = true;
        await restoreRemoteDraft(draft.id, () => active);
      }
      try {
        let codexSignedIn: boolean;
        if (councilHost?.getCodexLoginStatus) {
          codexSignedIn = (await councilHost.getCodexLoginStatus()).state === 'signed_in';
        } else {
          // Outside the native app, /health is the best available indication that Codex can run.
          const settings = await loadSettings();
          const seats = settings.facadeUrl.trim() ? await fetchCliSeatKinds(settings.facadeUrl) : undefined;
          codexSignedIn = seats?.codex === true;
        }
        if (!active) return;
        setSeatNote(codexSignedIn
          ? 'Codex で作成し、独立した新規セッションで検証します。'
          : 'Codex にサインインすると作成できます（設定画面から）。');
      } catch {
        if (active) setSeatNote('AI のサインイン状態を確認できませんでした。');
      }
      if (active) setReady(true);
    })();
    return () => { active = false; };
  }, [restoreRemoteDraft]);

  useEffect(() => {
    if (!ready || savedRef.current) return;
    const draft: NuwaCreateDraft = {
      id,
      name,
      focus,
      tier,
      seat: 'codex',
      colorIndex,
      webResearch,
      subject,
      webDeclared,
      materials: materialBody(materials),
      created_at: new Date().toISOString(),
    };
    void saveNuwaCreateDraft(draft);
  }, [ready, id, name, focus, tier, colorIndex, webResearch, subject, webDeclared, materials]);

  useEffect(() => {
    if (!running) {
      stopPolling();
      return undefined;
    }
    void refresh().catch(cause => setError(cause instanceof Error ? cause.message : '進捗を取得できませんでした'));
    pollTimer.current = setInterval(() => {
      void refresh().catch(() => undefined);
    }, 3_000);
    return stopPolling;
  }, [running, refresh, stopPolling]);

  useEffect(() => () => {
    stopPolling();
    if (previewTimer.current) clearInterval(previewTimer.current);
    const conn = connection.current;
    const meetingId = previewMeetingRef.current;
    if (conn && meetingId && !savedRef.current) {
      void deleteMeeting(conn.url, conn.token, meetingId).catch(() => undefined);
    }
  }, [stopPolling]);

  async function addPastedMaterial() {
    setMaterials(current => [...current, newMaterial(`貼り付け ${current.length + 1}`, '', 'pasted_text')]);
  }

  async function pickFiles(replaceId?: string) {
    setFileBusy(true);
    setError('');
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        multiple: !replaceId,
        copyToCacheDirectory: true,
        type: ['text/plain', 'text/markdown', 'application/json', 'text/html', 'text/csv', 'application/javascript'],
      });
      if (picked.canceled) return;
      const next: NuwaMaterial[] = [];
      for (const asset of picked.assets) {
        const raw = await new File(asset.uri).text();
        next.push(newMaterial(
          asset.name,
          extractMaterialText(asset.name, raw),
          'file',
          asset.mimeType ?? 'text/plain',
        ));
      }
      setMaterials(current => {
        if (!replaceId) return [...current, ...next];
        const replacement = next[0];
        if (!replacement) return current;
        return current.map(item => item.id === replaceId ? replacement : item);
      });
    } catch {
      setError('ファイルを読み込めませんでした。.txt、.md、SNSのテキスト書き出しを選んでください。');
    } finally {
      setFileBusy(false);
    }
  }

  function updateMaterial(idToChange: string, patch: Partial<NuwaMaterial>) {
    setMaterials(current => current.map(item => item.id === idToChange ? { ...item, ...patch } : item));
  }

  async function start() {
    if (!name.trim() || !sourcesReady || actionBusy || running || restorePending) return;
    setActionBusy(true);
    setError('');
    try {
      if (!await confirmMaterialConsent()) return;
      const conn = await ensureConnection();
      if (!createdRemotely.current) {
        await createNuwaDraft(conn.url, conn.token, id, {
          name: name.trim(),
          focus: focus.trim(),
          tier,
          ...(webResearch ? { web_research: true, subject } : {}),
          materials: materialBody(materials),
        });
        createdRemotely.current = true;
      }
      setState(await runNuwaDraft(conn.url, conn.token, id, 'codex'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '蒸留を開始できませんでした');
    } finally {
      setActionBusy(false);
    }
  }

  async function resume() {
    setActionBusy(true);
    setError('');
    try {
      if (!await confirmMaterialConsent()) return;
      const conn = await ensureConnection();
      setState(await resumeNuwaDraft(conn.url, conn.token, id, 'codex'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '再開できませんでした');
    } finally {
      setActionBusy(false);
    }
  }

  async function cancel() {
    setActionBusy(true);
    try {
      const conn = await ensureConnection();
      setState(await cancelNuwaDraft(conn.url, conn.token, id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '停止できませんでした');
    } finally {
      setActionBusy(false);
    }
  }

  async function retry() {
    setActionBusy(true);
    setError('');
    try {
      if (!await confirmMaterialConsent()) return;
      const conn = await ensureConnection();
      setState(await retryNuwaDraft(conn.url, conn.token, id, 'codex'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '手動再試行を開始できませんでした');
    } finally {
      setActionBusy(false);
    }
  }

  const loggedPreviewReplies = useRef(new Set<string>());
  const pollPreview = useCallback((meetingId: string, personaName: string) => {
    if (previewTimer.current) clearInterval(previewTimer.current);
    let ticks = 0;
    previewTimer.current = setInterval(() => {
      ticks += 1;
      void (async () => {
        const conn = connection.current;
        if (!conn) return;
        try {
          const [runner, meeting] = await Promise.all([
            fetchRunner(conn.url, conn.token, meetingId),
            fetchMeeting(conn.url, conn.token, meetingId),
          ]);
          setPreviewMessages(previewMessagesOf(meeting, personaName).map(message =>
            moderateChatReply(message, { personaId: id, meetingId }, loggedPreviewReplies.current)));
          if (runner.phase !== 'running' || ticks > 90) {
            if (previewTimer.current) clearInterval(previewTimer.current);
            previewTimer.current = undefined;
            setPreviewBusy(false);
          }
        } catch {
          if (ticks > 90) setPreviewBusy(false);
        }
      })();
    }, 2_000);
  }, [id]);

  async function startPreview() {
    if (!output || output.copyright_blocked) return;
    const text = previewText.trim();
    if (previewMeetingId && text && !checkChatInput(text, { personaId: id, meetingId: previewMeetingId })) return;
    setPreviewBusy(true);
    setError('');
    try {
      if (!await confirmMaterialConsent()) {
        setPreviewBusy(false);
        return;
      }
      const product = await loadProductState();
      const providerId = 'codex-cli';
      if (!product.aiConsent[providerId] || !product.providerEnabled[providerId]) {
        throw new Error(`${provider?.label ?? '選択したAI'}への送信同意と利用設定を確認してください。`);
      }
      const conn = await ensureConnection();
      const personality = String(output.personality ?? output.core ?? '');
      const casebook = String(output.casebook ?? '');
      const voice = String(output.voice ?? '');
      const material = String(output.material ?? [casebook, voice].filter(Boolean).join('\n\n'));
      await upsertLocalPersona(conn.url, conn.token, {
        id,
        name: String(output.name ?? name.trim()),
        personality,
        material,
        provenance: { type: webResearch ? 'web-research' : 'user-materials', count: materials.length, created_at: new Date().toISOString() },
        blind_spots: String(output.blind_spots ?? ''),
        casebook,
        voice,
      });
      let meetingId = previewMeetingId;
      if (!meetingId) {
        const created = await createFriendMeeting(conn.url, conn.token, {
          id,
          name: String(output.name ?? name.trim()),
          description: '',
          tags: [],
          blind_spots: String(output.blind_spots ?? ''),
          validation: String(output.validation ?? ''),
        }, 'codex-cli');
        meetingId = created.meeting_id;
        setPreviewMeetingId(meetingId);
        previewMeetingRef.current = meetingId;
        await (await import('../api')).postMention(conn.url, conn.token, meetingId, {
          seat_id: FRIEND_SEAT_ID,
          text: OPENING_NOTE_TEXT,
        });
      } else if (text) {
        await (await import('../api')).postMention(conn.url, conn.token, meetingId, {
          seat_id: FRIEND_SEAT_ID,
          text,
        });
        setPreviewText('');
      }
      pollPreview(meetingId, String(output.name ?? name.trim()));
    } catch (cause) {
      setPreviewBusy(false);
      setError(cause instanceof Error ? cause.message : '試しの返事を取得できませんでした');
    }
  }

  async function save() {
    if (!output || output.copyright_blocked || saving || savedRef.current) return;
    setSaving(true);
    setError('');
    try {
      const personality = String(output.personality ?? output.core ?? '');
      const casebook = String(output.casebook ?? '');
      const voice = String(output.voice ?? '');
      const draft = {
        name: String(output.name ?? name.trim()),
        colorIndex,
        personality,
        material: String(output.material ?? [casebook, voice].filter(Boolean).join('\n\n')),
        materialDeclaredOwn: true,
        seatKind: 'codex-cli' as const,
        provenance: materialProvenance(materials),
        sourceMaterials: materialBody(materials),
        blind_spots: String(output.blind_spots ?? ''),
        validation: String(output.validation ?? ''),
        grounding_flags: output.grounding_flags ?? [],
        casebook,
        voice,
      };
      if (!await savePersonaWithinSlots({ ...draft, id, created_at: new Date().toISOString() })) {
        await stashPendingDraft(draft);
        navigation.push('/paywall');
        return;
      }
      savedRef.current = true;
      await Promise.allSettled([clearNuwaCreateDraft(id), clearPendingDraft()]);
      const conn = connection.current;
      if (conn && previewMeetingId) await deleteMeeting(conn.url, conn.token, previewMeetingId).catch(() => undefined);
      navigation.replace({ pathname: '/friend', params: { localId: id } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存に失敗しました');
    } finally {
      setSaving(false);
    }
  }

  if (!ready) return <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.center} />;

  const phaseStates: Array<{ phase: string; status: 'not_started' | 'running' | 'done' | 'stopped'; reason?: string; failures: number }> = state?.phases ?? PHASES.map(phase => ({
    phase,
    status: phase === state?.phase ? 'running' : 'not_started' as const,
    failures: state?.failures[phase] ?? 0,
  }));
  const canStart = !!name.trim() && sourcesReady && !running && !createdRemotely.current &&
    !restorePending;
  const checkpoint = state?.checkpoint?.summary ?? state?.final_message;

  return (
    <ScrollView style={{ backgroundColor: colors.page }} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={ui.title}>人格を蒸留する</Text>
      <Text style={ui.body}>名前 → 材料 → 蒸留（途中確認あり）→ 試しの返事 → 保存</Text>
      <Text style={ui.muted}>{NUWA_PROVENANCE.author} / {NUWA_PROVENANCE.name} v{NUWA_PROVENANCE.version} を端末内の bundled CLI で実行します。{webResearch ? 'あなたの材料を優先し、足りない分はWebで本人の言葉を調べます。' : '外部のWeb検索・取得は使わず、あなたの材料だけを使います。'}</Text>

      <View style={ui.card}>
        <Text style={ui.label}>名前</Text>
        <TextInput value={name} editable={!createdRemotely.current} onChangeText={setName}
          placeholder="対象の名前（例：坂本龍馬）" placeholderTextColor={colors.muted} accessibilityLabel="対象の名前"
          style={[ui.input, { backgroundColor: colors.surface }]} />
        <Text style={ui.label}>焦点</Text>
        <TextInput value={focus} editable={!createdRemotely.current} onChangeText={setFocus}
          placeholder="何を再現したいか" placeholderTextColor={colors.muted} accessibilityLabel="焦点"
          style={[ui.input, { backgroundColor: colors.surface }]} />
        <Text style={ui.label}>アイコン</Text>
        <View style={styles.row}>
          {AVATAR_COLORS.map((color, index) => <Pressable key={color} accessibilityRole="button"
            accessibilityState={{ selected: index === colorIndex }} disabled={createdRemotely.current}
            onPress={() => setColorIndex(index)} style={[styles.color, { backgroundColor: color }, index === colorIndex && styles.selectedColor]} />)}
        </View>
        <Text style={ui.label}>仕上がり</Text>
        <View style={styles.row}>{TIERS.map(value => <Pressable key={value}
          accessibilityRole="button" disabled={createdRemotely.current} onPress={() => setTier(value)}
          style={[ui.button, tier === value && ui.primary]}><Text style={tier === value ? ui.primaryText : ui.buttonText}>{TIER_LABELS[value].label}</Text></Pressable>)}</View>
        <Text style={ui.muted}>{TIER_ESTIMATES[tier]}</Text>
        <Text style={ui.label}>実行するAI</Text>
        <Text style={ui.body}>GPT（Codex）</Text>
        <Text style={ui.muted}>{seatNote}</Text>
      </View>

      <View style={ui.card}>
        <Text style={ui.label}>資料の集め方</Text>
        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: webResearch }}
          disabled={createdRemotely.current} onPress={() => setWebResearch(value => !value)}
          style={[ui.button, webResearch && ui.primary, createdRemotely.current && ui.disabled]}>
          <Text style={webResearch ? ui.primaryText : ui.buttonText}>Webで資料を集める</Text>
        </Pressable>
        <Text style={ui.muted}>
          {webResearch
            ? 'AIが本人の言葉をWebで調べて蒸留します。資料の追加は任意です。'
            : '下に入れた材料だけで蒸留します。材料が1つ以上必要です。'}
        </Text>
        {webResearch && <>
          <View style={styles.row}>{([['historical', '歴史上の人物'], ['living', '存命の人物']] as const).map(([value, label]) =>
            <Pressable key={value} accessibilityRole="radio" accessibilityState={{ selected: subject === value }}
              disabled={createdRemotely.current}
              onPress={() => { setSubject(value); setWebDeclared(false); }}
              style={[ui.button, subject === value && ui.primary, createdRemotely.current && ui.disabled]}>
              <Text style={subject === value ? ui.primaryText : ui.buttonText}>{label}</Text>
            </Pressable>)}
          </View>
          <Text style={ui.muted}>
            {subject === 'historical'
              ? '著作・書簡・発言記録などの一次資料を調べます。存命の人物だと分かった場合、作成は中止されます。'
              : '本人が公に発信した言葉（インタビュー、著書、公式の発信など）だけを調べます。私生活の詮索や噂は使いません。'}
          </Text>
          <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: webDeclared }}
            disabled={createdRemotely.current} onPress={() => setWebDeclared(value => !value)}
            style={styles.declaration}>
            <View style={[styles.checkBox, { borderColor: colors.accent }, webDeclared && { backgroundColor: colors.accent }]}>
              {webDeclared && <Text style={[ui.primaryText, styles.checkMark]}>✓</Text>}
            </View>
            <Text style={[ui.body, styles.declarationText]}>
              {subject === 'historical'
                ? 'この人物は亡くなった歴史上の人物です'
                : '作った人物は公開・共有せず、個人で楽しむ範囲で使います。本人になりすます使い方や、本人を傷つける使い方はしません'}
            </Text>
          </Pressable>
        </>}
      </View>

      <View style={ui.card}>
        <Text style={ui.label}>{webResearch ? '材料（任意）' : '材料（必須）'}</Text>
        <Text style={ui.label}>材料を追加する前の注意</Text>
        <Text style={ui.body}>名前を変えても、声・言い回し・経歴などから実在人物を容易に特定できる場合は、プライバシーや権利に関するリスクが残ります。</Text>
        <Text style={ui.body}>第三者の私的なメッセージや録音、非公開の文章などを、本人の許可なく材料に入れないでください。</Text>
        <Text style={ui.muted}>貼り付けた文章と .txt / .md / .json / .js / .html / .csv の文字だけを入れられます。上限は設けません。</Text>
        <View style={styles.row}>
          <Pressable accessibilityRole="button" disabled={createdRemotely.current} style={[ui.button, ui.primary, createdRemotely.current && ui.disabled]} onPress={() => void addPastedMaterial()}><Text style={[ui.primaryText, ui.buttonText]}>文章を貼り付ける</Text></Pressable>
          <Pressable accessibilityRole="button" disabled={createdRemotely.current || fileBusy} style={[ui.button, createdRemotely.current && ui.disabled]} onPress={() => void pickFiles()}><Text style={[ui.label, ui.buttonText]}>{fileBusy ? '読み込み中…' : 'ファイルを追加'}</Text></Pressable>
        </View>
        <Text style={ui.muted}>{materials.length}件・{materialCharacterCount(materials).toLocaleString()}文字</Text>
        {materials.map((item, index) => <View key={item.id} style={[styles.material, { borderColor: colors.border }]}>
          <TextInput value={item.name} editable={!createdRemotely.current} onChangeText={value => updateMaterial(item.id, { name: value })}
            accessibilityLabel={`材料${index + 1}の名前`} style={[ui.input, { backgroundColor: colors.surface }]} />
          <TextInput value={item.text} editable={!createdRemotely.current} multiline onChangeText={value => updateMaterial(item.id, { text: value })}
            accessibilityLabel={`材料${index + 1}の本文`} placeholder="ここに文章を貼り付ける" placeholderTextColor={colors.muted}
            style={[ui.input, styles.materialText, { backgroundColor: colors.surface }]} />
          <Text style={ui.muted}>{Array.from(item.text).length.toLocaleString()}文字・{item.type}</Text>
          {!createdRemotely.current && <View style={styles.row}>
            <Pressable accessibilityRole="button" style={ui.button} onPress={() => void pickFiles(item.id)}><Text style={[ui.label, ui.buttonText]}>ファイルで置換</Text></Pressable>
            <Pressable accessibilityRole="button" style={ui.button} onPress={() => setMaterials(current => current.filter(material => material.id !== item.id))}><Text style={[ui.label, ui.buttonText, { color: colors.red }]}>削除</Text></Pressable>
          </View>}
        </View>)}
        {createdRemotely.current && <Text style={ui.muted}>実行を始めた材料はこの下書きに保管されています。保存後はプロフィールから素材を確認・置換・削除できます。</Text>}
      </View>

      <View style={ui.card}>
        <Text style={ui.label}>蒸留の進捗</Text>
        <Text style={ui.muted}>経過 {elapsedText(state?.elapsed_ms)} / 目安 {state?.estimate_minutes ? `${state.estimate_minutes}分` : TIER_ESTIMATES[tier]}</Text>
        {!!state?.subagents_status && <Text style={ui.muted}>{state.subagents_status}</Text>}
        {phaseStates.map(phase => <View key={phase.phase} style={styles.phaseLine}>
          <Text style={ui.body}>{phase.status === 'done' ? '●' : phase.status === 'running' ? '◐' : phase.status === 'stopped' ? '!' : '○'} {phaseLabel(phase.phase)}</Text>
          {!!phase.reason && <Text style={[ui.muted, styles.phaseReason]}>{phase.reason}</Text>}
          {phase.failures > 0 && <Text style={ui.muted}>失敗 {phase.failures}/2</Text>}
        </View>)}
        {!!state?.stopped_reason && <Text style={[ui.body, { color: colors.red }]}>停止理由：{state.stopped_reason}</Text>}
        {!!checkpoint && <View style={styles.checkpoint}><Text style={ui.label}>途中確認</Text><Text style={ui.body}>{checkpoint}</Text></View>}
        {(state?.transcript?.tail ?? []).slice(-5).map((line, index) => <Text key={`${line}-${index}`} style={ui.muted}>› {line}</Text>)}
        <View style={styles.row}>
          {restorePending && <Pressable accessibilityRole="button" disabled={actionBusy} style={ui.button}
            onPress={() => {
              setActionBusy(true);
              void restoreRemoteDraft(id).finally(() => setActionBusy(false));
            }}><Text style={ui.buttonText}>下書きの取得を再試行</Text></Pressable>}
          <Pressable accessibilityRole="button" disabled={!canStart || actionBusy} style={[ui.button, ui.primary, (!canStart || actionBusy) && ui.disabled]} onPress={() => void start()}><Text style={[ui.primaryText, ui.buttonText]}>{actionBusy ? '準備中…' : '蒸留を開始'}</Text></Pressable>
          {running && <Pressable accessibilityRole="button" disabled={actionBusy} style={ui.button} onPress={() => void cancel()}><Text style={[ui.label, ui.buttonText]}>停止</Text></Pressable>}
          {state?.can_resume && <Pressable accessibilityRole="button" disabled={actionBusy} style={[ui.button, ui.primary]} onPress={() => void resume()}><Text style={[ui.primaryText, ui.buttonText]}>続ける</Text></Pressable>}
          {state?.can_retry && <Pressable accessibilityRole="button" disabled={actionBusy} style={ui.button} onPress={() => void retry()}><Text style={[ui.label, ui.buttonText]}>手動で再試行</Text></Pressable>}
        </View>
      </View>

      {completed && output?.copyright_blocked && <View style={ui.card}>
        <Text accessibilityLiveRegion="polite" style={ui.body}>元の材料と長く一致する文章が見つかりました。この成果物は保存やお試し会話に使えません。</Text>
      </View>}

      {completed && output && !output.copyright_blocked && <View style={ui.card}>
        <Text style={ui.label}>試しの返事</Text>
        <Text style={ui.muted}>保存する前に、蒸留された人格と会話できます。</Text>
        {previewMessages.map(message => <View key={message.id}>
          <Text style={message.who === 'system' ? ui.muted : ui.body}>{message.who === 'persona' ? `${output.name ?? name}：${cleanReplyText(message.text, showSources)}` : message.text}</Text>
          {message.moderation && <Pressable accessibilityRole="button" style={ui.button} onPress={() => {
            if (message.moderation) showModerationAppeal(replyModerationId(message.id), message.moderation,
              { personaId: id, meetingId: previewMeetingId, messageId: message.id });
          }}>
            <Text style={[ui.label, ui.buttonText]}>誤判定の申告</Text>
          </Pressable>}
        </View>)}
        {previewMeetingId && <View style={styles.previewRow}><TextInput value={previewText} onChangeText={setPreviewText} placeholder="試しに話しかける" placeholderTextColor={colors.muted} style={[ui.input, styles.previewInput, { backgroundColor: colors.surface }]} /><Pressable accessibilityRole="button" disabled={previewBusy || !previewText.trim()} style={[ui.button, ui.primary]} onPress={() => void startPreview()}><Text style={[ui.primaryText, ui.buttonText]}>送る</Text></Pressable></View>}
        <Pressable accessibilityRole="button" disabled={previewBusy} style={[ui.button, ui.primary, previewBusy && ui.disabled]} onPress={() => void startPreview()}><Text style={[ui.primaryText, ui.buttonText]}>{previewBusy ? '取得中…' : previewMeetingId ? 'もう一度見る' : '試しの返事を見る'}</Text></Pressable>
        <Pressable accessibilityRole="button" disabled={saving} style={[ui.button, ui.primary, saving && ui.disabled]} onPress={() => void save()}><Text style={[ui.primaryText, ui.buttonText]}>{saving ? '保存中…' : 'この人格を保存する'}</Text></Pressable>
        <Text style={ui.muted}>保存した時点で作成枠を使います。最初の1人は無料です。</Text>
      </View>}
      {!!error && <Text accessibilityLiveRegion="polite" style={[ui.body, { color: colors.red }]}>{error}</Text>}
      {actionBusy && <ActivityIndicator color={colors.accent} />}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  declaration: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
  declarationText: { flex: 1 },
  checkBox: { width: 24, height: 24, borderRadius: 6, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  checkMark: { fontSize: 14, lineHeight: 18 },
  content: { padding: 16, gap: 12 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  color: { width: 34, height: 34, borderRadius: 17 },
  selectedColor: { borderWidth: 3, borderColor: '#111827' },
  material: { gap: 7, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 },
  materialText: { minHeight: 120, textAlignVertical: 'top', paddingTop: 10 },
  phaseLine: { gap: 2, paddingVertical: 2 },
  phaseReason: { paddingLeft: 20 },
  checkpoint: { gap: 4, paddingTop: 8 },
  previewRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-end' },
  previewInput: { flex: 1 },
});
