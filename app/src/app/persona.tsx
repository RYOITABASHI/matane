import { confirmMaterialConsent } from '../components/materialConsentPrompt';
import { AI_PERSONA_DISCLOSURE } from '../productConfig';
import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { appendNuwaFeedback, deleteMeeting } from '../api';
import { ChatHeader } from '../components/ChatHeader';
import { AiBadge, localPersonaColor, PersonaAvatar, personaColor } from '../components/PersonaAvatar';
import { ReportDialog } from '../components/ReportDialog';
import { useTheme } from '../components/styles';
import { navigation } from '../navigation';
import {
  deleteLocalPersonaRegistration, fetchFriendMeetings, fetchPersonas, upsertLocalPersona,
} from '../friendApi';
import type { Persona } from '../friendApi';
import { deleteLocalPersona, loadLocalPersonas, updateLocalPersona } from '../localPersonas';
import type { LocalPersona } from '../localPersonas';
import { loadProductState, updateProductState } from '../product';
import { loadSettings } from '../storage';
import { extractMaterialText, materialCharacterCount, materialProvenance } from '../nuwaMaterials';
import type { NuwaMaterial } from '../nuwaMaterials';
import { NUWA_LICENSE, NUWA_PROVENANCE } from '../nuwaProvenance';
import { redistillNuwaCreateDraft } from '../nuwa-create-draft';

export default function PersonaProfileScreen() {
  const { colors, ui } = useTheme();
  const params = useLocalSearchParams<{ personaId?: string; localId?: string }>();
  const personaId = typeof params.personaId === 'string' ? params.personaId : undefined;
  const localId = typeof params.localId === 'string' ? params.localId : undefined;

  const [persona, setPersona] = useState<Persona>();
  const [local, setLocal] = useState<LocalPersona>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [reportOpen, setReportOpen] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [personalityDraft, setPersonalityDraft] = useState<string>();
  const [materialDraft, setMaterialDraft] = useState<string>();
  const [sourceMaterialsDraft, setSourceMaterialsDraft] = useState<NuwaMaterial[]>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [licenseOpen, setLicenseOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [feedbackBusy, setFeedbackBusy] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError(undefined);
      try {
        const product = await loadProductState();
        if (!active) return;
        const target = localId ?? personaId;
        setBlocked(!!target && product.blockedPersonaIds.includes(target));
        if (localId) {
          const locals = await loadLocalPersonas();
          const found = locals.find(item => item.id === localId);
          if (!active) return;
          setLocal(found);
          setSourceMaterialsDraft(found?.sourceMaterials);
          if (!found) setError('この人格は見つかりませんでした。');
          return;
        }
        if (!personaId) return;
        const settings = await loadSettings();
        if (!settings.facadeUrl.trim()) {
          setError('端末内の実行環境に接続できていません。');
          return;
        }
        const personas = await fetchPersonas(settings.facadeUrl, settings.token);
        if (!active) return;
        const found = personas.find(item => item.id === personaId);
        setPersona(found);
        if (!found) setError('この人格は見つかりませんでした。');
      } catch {
        if (active) setError('プロフィールの読み込みに失敗しました');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [personaId, localId]);

  const name = local ? local.name : persona?.name ?? personaId ?? '友だち';
  const targetId = localId ?? personaId;
  const editing = local && personalityDraft !== undefined;
  const personalityText = editing ? personalityDraft : local?.personality ?? '';
  const materialText = local && materialDraft !== undefined ? materialDraft : local?.material ?? '';
  const sourceMaterials = sourceMaterialsDraft ?? local?.sourceMaterials ?? [];

  async function saveLocalEdits() {
    if (!local || saving) return;
    setSaving(true);
    setSaved(false);
    setError(undefined);
    try {
      await updateLocalPersona(local.id, {
        personality: personalityText,
        material: materialText,
        sourceMaterials,
        provenance: sourceMaterials.length ? materialProvenance(sourceMaterials) : local.provenance,
      });
      const updated = {
        ...local,
        personality: personalityText,
        material: materialText,
        sourceMaterials,
        provenance: sourceMaterials.length ? materialProvenance(sourceMaterials) : local.provenance,
      };
      setLocal(updated);
      setPersonalityDraft(undefined);
      setMaterialDraft(undefined);
      setSaved(true);
      const settings = await loadSettings();
      if (settings.facadeUrl.trim()) {
        await upsertLocalPersona(settings.facadeUrl, settings.token, {
          id: updated.id, name: updated.name, personality: updated.personality, material: updated.material,
          provenance: updated.provenance, blind_spots: updated.blind_spots,
          casebook: updated.casebook, voice: updated.voice,
        });
      }
    } catch {
      setError('保存に失敗しました');
    } finally {
      setSaving(false);
    }
  }

  async function deleteMaterialOnly() {
    if (!local) return;
    setMaterialDraft('');
    setPersonalityDraft(current => current ?? local.personality);
  }

  function updateSourceMaterial(id: string, patch: Partial<NuwaMaterial>) {
    setSourceMaterialsDraft(current => (current ?? local?.sourceMaterials ?? []).map(material =>
      material.id === id ? { ...material, ...patch } : material));
  }

  function addPastedSourceMaterial() {
    const now = new Date().toISOString();
    const current = sourceMaterialsDraft ?? local?.sourceMaterials ?? [];
    setSourceMaterialsDraft([...current, {
      id: `material-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: `貼り付け ${current.length + 1}`,
      text: '',
      type: 'text/plain',
      origin: 'pasted_text',
      created_at: now,
    }]);
  }

  async function submitFeedback() {
    if (!local || !feedback.trim() || feedbackBusy) return;
    setFeedbackBusy(true);
    try {
      const settings = await loadSettings();
      await appendNuwaFeedback(settings.facadeUrl, settings.token, local.id, '', feedback.trim());
      setFeedback('');
      setFeedbackOpen(false);
      Alert.alert('違和感を記録しました', 'この内容を材料ではなく訂正要求として、再蒸留に渡せます。', [
        { text: 'あとで', style: 'cancel' },
        { text: '再蒸留', onPress: () => { void redistill(); } },
      ]);
    } catch {
      setError('違和感を記録できませんでした');
    } finally {
      setFeedbackBusy(false);
    }
  }

  async function redistill() {
    if (!local) return;
    try {
      const settings = await loadSettings();
      if (!await confirmMaterialConsent()) return;
      await redistillNuwaCreateDraft(settings.facadeUrl, settings.token, {
        id: local.id, name: local.name, focus: '', tier: '标准', seat: 'codex',
        colorIndex: local.colorIndex, materials: local.sourceMaterials ?? [], created_at: local.created_at,
      });
      navigation.replace('/create');
    } catch {
      setError('再蒸留を開始できませんでした');
    }
  }

  async function replaceSourceMaterial(id?: string) {
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        multiple: !id,
        copyToCacheDirectory: true,
        type: ['text/plain', 'text/markdown', 'application/json', 'text/html', 'text/csv', 'application/javascript'],
      });
      if (picked.canceled) return;
      const additions: NuwaMaterial[] = [];
      for (const asset of picked.assets) {
        const raw = await new File(asset.uri).text();
        additions.push({
          id: `material-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          name: asset.name,
          text: extractMaterialText(asset.name, raw),
          type: asset.mimeType ?? 'text/plain',
          origin: 'file',
          created_at: new Date().toISOString(),
        });
      }
      const current = sourceMaterialsDraft ?? local?.sourceMaterials ?? [];
      if (!id) setSourceMaterialsDraft([...current, ...additions]);
      else if (additions[0]) setSourceMaterialsDraft(current.map(material => material.id === id ? additions[0] : material));
    } catch {
      setError('ファイルを読み込めませんでした。');
    }
  }

  async function toggleBlock(next: boolean) {
    if (!targetId) return;
    setBlocked(next);
    const product = await loadProductState();
    const ids = next
      ? [...product.blockedPersonaIds, targetId]
      : product.blockedPersonaIds.filter(id => id !== targetId);
    await updateProductState({ blockedPersonaIds: [...new Set(ids)] });
  }

  function confirmDeleteLocal() {
    if (!local) return;
    Alert.alert('この人物を削除しますか', '性格・材料・会話の履歴は元に戻せません。作成枠は空きます。', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '削除',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            await deleteLocalPersona(local.id);
            try {
              const settings = await loadSettings();
              if (settings.facadeUrl.trim()) {
                const meetings = await fetchFriendMeetings(settings.facadeUrl, settings.token, local.id)
                  .catch(() => []);
                for (const meeting of meetings) {
                  await deleteMeeting(settings.facadeUrl, settings.token, meeting.meeting_id).catch(() => undefined);
                }
                await deleteLocalPersonaRegistration(settings.facadeUrl, settings.token, local.id)
                  .catch(() => undefined);
              }
            } catch {
              // Best effort: the local copy is already gone.
            }
            navigation.dismissTo('/');
          })();
        },
      },
    ]);
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.chatBg }]}>
          <ChatHeader title="プロフィール" onBack={() => navigation.back()} backgroundColor={colors.header} />
      {loading ? (
        <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.center} />
      ) : (
        <ScrollView contentContainerStyle={styles.body}>
          <View style={styles.identity}>
            <PersonaAvatar name={name}
              color={local ? localPersonaColor(local.colorIndex) : personaColor(targetId ?? '')} size={72} />
            <Text style={ui.title}>{name}</Text>
            <AiBadge />
            <Text style={ui.body}>{AI_PERSONA_DISCLOSURE}</Text>
            {!!error && <Text style={[ui.body, { color: colors.red }]}>{error}</Text>}
          </View>

          {persona && (
            <>
              {!!persona.description && (
                <>
                  <Text style={ui.label}>紹介</Text>
                  <Text style={ui.body}>{persona.description}</Text>
                </>
              )}
              {persona.tags.length > 0 && (
                <>
                  <Text style={ui.label}>タグ</Text>
                  <Text style={ui.body}>{persona.tags.join(' / ')}</Text>
                </>
              )}
              <Text style={ui.label}>AI表示</Text>
              <Text style={ui.body}>この相手はAIです。実在の本人ではありません。</Text>
              {!!persona.validation && (
                <Text style={ui.muted}>検証状態: {persona.validation}</Text>
              )}
            </>
          )}

          {local && (
            <>
              {!!local.blind_spots && <><Text style={ui.label}>盲点・限界</Text><Text style={ui.body}>{local.blind_spots}</Text></>}
              {!!local.validation && <><Text style={ui.label}>検証の要約</Text><Text style={ui.body}>{local.validation}</Text></>}
              {!!local.cross_distill_summary && <>
                <Text style={ui.label}>2つのAIの一致点・相違点</Text>
                {local.cross_distill_summary.agreements.length > 0 && <Text style={ui.body}>一致：{local.cross_distill_summary.agreements.join(' / ')}</Text>}
                {local.cross_distill_summary.disagreements.length > 0 && <Text style={ui.body}>相違：{local.cross_distill_summary.disagreements.join(' / ')}</Text>}
              </>}
              {(local.grounding_flags?.length ?? 0) > 0 && <>
                <Text style={ui.label}>要確認の引用</Text>
                <Text style={[ui.body, { color: colors.red }]}>素材に完全には照合できない引用が {local.grounding_flags!.length} 件あります。人格の内容は自動で変更していません。</Text>
                {local.grounding_flags!.map((flag, index) => <Text key={`${flag.file ?? 'source'}-${flag.line ?? index}`} style={ui.muted}>
                  {flag.status ?? '要確認'}：{flag.file ?? '素材'}{flag.line ? `:${flag.line}` : ''}{flag.quote ? ` — ${flag.quote}` : ''}
                </Text>)}
              </>}
              <Pressable accessibilityRole="button" style={ui.button} onPress={() => setFeedbackOpen(open => !open)}>
                <Text style={[ui.label, ui.buttonText]}>違和感を伝える</Text>
              </Pressable>
              {feedbackOpen && <View style={styles.feedback}><TextInput value={feedback} multiline accessibilityLabel="違和感の内容"
                onChangeText={setFeedback} placeholder="どこが違うか、直してほしい点" placeholderTextColor={colors.muted}
                style={[styles.textArea, { backgroundColor: colors.inputBg, color: colors.ink }]} />
                <Pressable accessibilityRole="button" disabled={feedbackBusy || !feedback.trim()} style={[ui.button, ui.primary, feedbackBusy && ui.disabled]} onPress={() => void submitFeedback()}><Text style={[ui.primaryText, ui.buttonText]}>{feedbackBusy ? '記録中…' : '記録して再蒸留を選ぶ'}</Text></Pressable></View>}
              {!!local.provenance && <Text style={ui.muted}>出典：{NUWA_PROVENANCE.author} / {NUWA_PROVENANCE.repository}・ユーザー素材 {local.provenance.count}件</Text>}
              <Pressable accessibilityRole="button" style={ui.button} onPress={() => setLicenseOpen(open => !open)}>
                <Text style={[ui.label, ui.buttonText]}>huashu-nuwa の出典・LICENSEを{licenseOpen ? '閉じる' : '見る'}</Text>
              </Pressable>
              {licenseOpen && <Text selectable style={ui.muted}>{NUWA_LICENSE}</Text>}
              <Text style={ui.label}>性格（編集できます）</Text>
              <TextInput value={personalityText} multiline accessibilityLabel="性格"
                onChangeText={text => setPersonalityDraft(text)}
                style={[styles.textArea, { backgroundColor: colors.inputBg, color: colors.ink }]} />
              <Text style={ui.label}>蒸留に使った材料</Text>
              <Text style={ui.muted}>素材は端末に残ります。変更後の素材は次の蒸留に使えます。すでに保存した人格の核は自動では上書きしません。</Text>
              <Text style={ui.muted}>{sourceMaterials.length}件・{materialCharacterCount(sourceMaterials).toLocaleString()}文字</Text>
              <View style={styles.rowActions}>
                <Pressable accessibilityRole="button" style={ui.button} onPress={addPastedSourceMaterial}>
                  <Text style={[ui.label, ui.buttonText]}>文章を追加</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={ui.button} onPress={() => void replaceSourceMaterial()}>
                  <Text style={[ui.label, ui.buttonText]}>ファイルを追加</Text>
                </Pressable>
              </View>
              {sourceMaterials.map((material, index) => (
                <View key={material.id} style={[styles.sourceMaterial, { borderColor: colors.border }]}>
                  <TextInput value={material.name} onChangeText={text => updateSourceMaterial(material.id, { name: text })}
                    accessibilityLabel={`材料${index + 1}の名前`}
                    style={[styles.sourceName, { backgroundColor: colors.inputBg, color: colors.ink }]} />
                  <TextInput value={material.text} multiline onChangeText={text => updateSourceMaterial(material.id, { text })}
                    accessibilityLabel={`材料${index + 1}の本文`}
                    style={[styles.textArea, { backgroundColor: colors.inputBg, color: colors.ink }]} />
                  <Text style={ui.muted}>{material.text.length.toLocaleString()}文字・{material.type}</Text>
                  <View style={styles.rowActions}>
                    <Pressable accessibilityRole="button" style={ui.button} onPress={() => void replaceSourceMaterial(material.id)}>
                      <Text style={[ui.label, ui.buttonText]}>ファイルで置換</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" style={ui.button} onPress={() => setSourceMaterialsDraft(current => (current ?? local.sourceMaterials ?? []).filter(item => item.id !== material.id))}>
                      <Text style={[ui.label, ui.buttonText, { color: colors.red }]}>削除</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
              <Text style={ui.label}>会話の参照データ</Text>
              <Text style={ui.muted}>casebook / voice は蒸留結果として会話に参照されます。</Text>
              <TextInput value={materialText} multiline accessibilityLabel="会話の参照データ"
                onChangeText={text => setMaterialDraft(text)}
                style={[styles.textArea, { backgroundColor: colors.inputBg, color: colors.ink }]} />
              <View style={styles.rowActions}>
                <Pressable accessibilityRole="button" style={ui.button}
                  onPress={() => void deleteMaterialOnly()}>
                <Text style={[ui.label, ui.buttonText]}>会話の参照データだけ削除</Text>
                </Pressable>
                <Pressable accessibilityRole="button"
                  style={[ui.button, ui.primary, saving && ui.disabled]}
                  disabled={saving} onPress={() => void saveLocalEdits()}>
                  <Text style={[ui.primaryText, ui.buttonText]}>{saving ? '保存中…' : '保存'}</Text>
                </Pressable>
              </View>
              {saved && <Text style={ui.muted}>保存しました。次に話しかけたときから反映されます。</Text>}
              <Text style={ui.muted}>
                この人物はあなたの端末の中だけにあります。共有・書き出しの機能はありません。
              </Text>
            </>
          )}

          <Text style={ui.label}>安全のための操作</Text>
          <View style={styles.switchRow}>
            <View style={styles.switchLabel}>
              <Text style={ui.label}>この人格をブロックする</Text>
              <Text style={ui.muted}>ブロック中は一覧に表示されず、会話もできません。</Text>
            </View>
            <Switch value={blocked} onValueChange={value => void toggleBlock(value)}
              accessibilityLabel="この人格をブロックする" />
          </View>
          <Pressable accessibilityRole="button" style={ui.button} onPress={() => setReportOpen(true)}>
            <Text style={[ui.label, ui.buttonText]}>通報する</Text>
          </Pressable>

          {local && (
            <Pressable accessibilityRole="button" style={ui.button} onPress={confirmDeleteLocal}>
              <Text style={[ui.label, ui.buttonText, { color: colors.red }]}>この人物を削除する</Text>
            </Pressable>
          )}
        </ScrollView>
      )}
      <ReportDialog visible={reportOpen} personaId={targetId} personaName={name}
        onClose={() => setReportOpen(false)} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24, flex: 1 },
  body: { padding: 16, gap: 10 },
  identity: { alignItems: 'center', gap: 8, paddingVertical: 12 },
  textArea: {
    minHeight: 110, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10,
    fontSize: 15, textAlignVertical: 'top',
  },
  sourceName: {
    minHeight: 42, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, fontSize: 15,
  },
  sourceMaterial: { gap: 7, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 },
  rowActions: { flexDirection: 'row', gap: 8 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  switchLabel: { flex: 1, gap: 2 },
  feedback: { gap: 8 },
});
