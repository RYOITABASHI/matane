import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import {
  ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { describeFacadeError, FacadeError } from '../api';
import { ChatHeader } from '../components/ChatHeader';
import { localPersonaColor, PersonaAvatar } from '../components/PersonaAvatar';
import { useTheme } from '../components/styles';
import { navigation } from '../navigation';
import { createGroupMeeting, groupSeatId, upsertLocalPersona } from '../friendApi';
import { saveGroup } from '../groups';
import { loadLocalPersonas, seatKindOf } from '../localPersonas';
import type { LocalPersona } from '../localPersonas';
import { pairIfUnconfigured } from '../pairing';
import { loadProductState } from '../product';
import { loadSettings } from '../storage';

export default function GroupCreateScreen() {
  const { colors, ui } = useTheme();
  const [locals, setLocals] = useState<LocalPersona[]>([]);
  const [blockedIds, setBlockedIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();

  useFocusEffect(useCallback(() => {
    let active = true;
    void (async () => {
      setLoading(true);
      try {
        const [stored, product] = await Promise.all([loadLocalPersonas(), loadProductState()]);
        if (!active) return;
        setLocals(stored);
        setBlockedIds(product.blockedPersonaIds);
        setSelected(current => current.filter(id => stored.some(item => item.id === id)));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []));

  const selectable = locals.filter(item => !blockedIds.includes(item.id));

  function toggle(id: string) {
    setSelected(current => current.includes(id)
      ? current.filter(item => item !== id)
      : [...current, id]);
  }

  async function create() {
    if (selected.length < 2 || creating) return;
    setCreating(true);
    setError(undefined);
    let createdMeetingId: string | undefined;
    try {
      await pairIfUnconfigured();
      const settings = await loadSettings();
      if (!settings.facadeUrl.trim()) {
        setError('端末内の実行環境に接続できていません。設定画面から接続を確認してください。');
        return;
      }
      const chosen = selected.map(id => locals.find(item => item.id === id)!);
      for (const found of chosen) {
        await upsertLocalPersona(settings.facadeUrl, settings.token, {
          id: found.id, name: found.name, personality: found.personality, material: found.material,
        });
      }
      const groupName = name.trim() || chosen.map(item => item.name).join('・');
      const created = await createGroupMeeting(settings.facadeUrl, settings.token, groupName,
        chosen.map(found => ({
          persona: {
            id: found.id, name: found.name, description: '', tags: [], blind_spots: '', validation: '',
          },
          kind: seatKindOf(found),
        })));
      await saveGroup({
        meetingId: created.meeting_id,
        name: groupName,
        members: chosen.map((found, index) => ({
          personaId: found.id, seatId: groupSeatId(index), kind: seatKindOf(found),
        })),
        created_at: new Date().toISOString(),
      });
      createdMeetingId = created.meeting_id;
    } catch (cause) {
      setError(cause instanceof FacadeError ? describeFacadeError(cause) : 'グループを作成できませんでした');
      return;
    } finally {
      setCreating(false);
    }
    if (createdMeetingId) navigation.replace({ pathname: '/group', params: { groupId: createdMeetingId } });
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.chatBg }]}>
      <ChatHeader title="グループを作る" onBack={() => navigation.back()} backgroundColor={colors.header} />
      <ScrollView contentContainerStyle={styles.body}>
        <Text style={ui.muted}>
          あなたが作った人物を2人以上選ぶと、あなたを含めたグループチャットが始まります。
          全員の発言はAI生成で、あなたが話しかけるとメンバーが順番に返事をします。
        </Text>

        {loading ? (
          <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" />
        ) : selectable.length < 2 ? (
          <View style={styles.empty}>
            <Text style={ui.body}>グループには人物が2人以上必要です（現在 {selectable.length} 人）。</Text>
            <Pressable accessibilityRole="button" style={[ui.button, ui.primary]}
              onPress={() => navigation.push('/create')}>
              <Text style={[ui.primaryText, ui.buttonText]}>人物をつくる</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Text style={ui.label}>メンバーを選ぶ（{selected.length} 人選択中）</Text>
            {selectable.map(item => {
              const on = selected.includes(item.id);
              return (
                <Pressable key={item.id} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
                  style={[styles.row, { backgroundColor: colors.surface, borderColor: colors.border }]}
                  onPress={() => toggle(item.id)}>
                  <PersonaAvatar name={item.name} color={localPersonaColor(item.colorIndex)} size={40} />
                  <Text style={[ui.body, styles.rowName]}>{item.name}</Text>
                  <Text style={[ui.muted]}>{on ? '✓ 選択中' : 'タップで選択'}</Text>
                </Pressable>
              );
            })}

            <Text style={ui.label}>グループ名（任意）</Text>
            <TextInput value={name} onChangeText={setName} placeholder="例：いつもの3人"
              placeholderTextColor={colors.muted} accessibilityLabel="グループ名"
              style={[styles.input, { backgroundColor: colors.inputBg, color: colors.ink }]} />

            {!!error && (
              <Text accessibilityLiveRegion="polite" style={[ui.body, { color: colors.red }]}>{error}</Text>
            )}
            <Pressable accessibilityRole="button"
              style={[ui.button, ui.primary, (selected.length < 2 || creating) && ui.disabled]}
              disabled={selected.length < 2 || creating} onPress={() => void create()}>
              <Text style={[ui.primaryText, ui.buttonText]}>
                {creating ? '作成中…' : 'グループを作る'}
              </Text>
            </Pressable>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { padding: 16, gap: 12 },
  empty: { gap: 12, alignItems: 'flex-start' },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 10,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: 12,
  },
  rowName: { flex: 1 },
  input: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
});
