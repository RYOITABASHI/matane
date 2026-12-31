import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import {
  ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AiBadge, localPersonaColor, PersonaAvatar, personaColor } from '../../components/PersonaAvatar';
import { useTheme } from '../../components/styles';
import { topInsetPadding } from '../../components/safeArea';
import { navigation } from '../../navigation';
import { fetchPersonas, isLocalPersonaId } from '../../friendApi';
import type { Persona } from '../../friendApi';
import { deleteGroupRecord, loadGroups } from '../../groups';
import type { GroupRecord } from '../../groups';
import { loadLocalPersonas } from '../../localPersonas';
import type { LocalPersona } from '../../localPersonas';
import { loadProductState } from '../../product';
import type { ProductState } from '../../product';
import { firstCharacter } from '../../initials';
import { loadSettings } from '../../storage';

function initialOf(name: string): string {
  return firstCharacter(name);
}

export default function FriendsScreen() {
  const { colors, ui } = useTheme();
  const insets = useSafeAreaInsets();
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [locals, setLocals] = useState<LocalPersona[]>([]);
  const [groups, setGroups] = useState<GroupRecord[]>([]);
  const [product, setProduct] = useState<ProductState>();
  const [loading, setLoading] = useState(true);
  const [facadeError, setFacadeError] = useState<string>();

  useFocusEffect(useCallback(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setFacadeError(undefined);
      try {
        const state = await loadProductState();
        if (!active) return;
        setProduct(state);
        const [storedLocals, storedGroups] = await Promise.all([loadLocalPersonas(), loadGroups()]);
        if (!active) return;
        setLocals(storedLocals);
        setGroups(storedGroups);
        const settings = await loadSettings();
        if (!settings.facadeUrl.trim()) {
          setPersonas([]);
          return;
        }
        try {
          const list = await fetchPersonas(settings.facadeUrl, settings.token);
          if (!active) return;
          // Locally created personas are shown from AsyncStorage; skip their
          // server-side registrations so nobody appears twice.
          setPersonas(list.filter(item => !isLocalPersonaId(item.id)));
        } catch {
          if (active) setFacadeError('端末内の実行環境に接続できませんでした。設定画面から状態を確認してください。');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, []));

  const blockedIds = product?.blockedPersonaIds ?? [];
  const visibleLocals = locals.filter(item => !blockedIds.includes(item.id));
  const visiblePersonas = personas.filter(item => !blockedIds.includes(item.id));
  const empty = visibleLocals.length === 0 && visiblePersonas.length === 0 && groups.length === 0;

  function confirmDeleteGroup(group: GroupRecord) {
    Alert.alert('グループを一覧から削除しますか', '会話の履歴も端末内の実行環境から削除されます。', [
      { text: 'キャンセル', style: 'cancel' },
      {
        text: '削除',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            await deleteGroupRecord(group.meetingId);
            setGroups(current => current.filter(item => item.meetingId !== group.meetingId));
          })();
        },
      },
    ]);
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.chatBg }]}>
      <View style={[styles.topBar, {
        backgroundColor: colors.header, paddingTop: topInsetPadding(insets.top, 12), paddingBottom: 12,
      }]}>
        <Text style={[styles.title, { color: colors.ink }]}>友だち</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="人物をつくる" hitSlop={8}
          style={styles.addButton} onPress={() => navigation.push('/create')}>
          <Text style={[styles.addGlyph, { color: colors.ink }]}>＋</Text>
        </Pressable>
      </View>

      {loading ? (
        <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.center} />
      ) : (
        <ScrollView contentContainerStyle={styles.list}>
          {empty && (
            <View style={styles.tutorial}>
              <Text style={ui.label}>はじめまして</Text>
              <Text style={ui.body}>
                このアプリには、最初から用意された人物はいません。
                あなたが用意した手紙や著作などの資料から、その人の考え方を読み取り、話し相手として迎えます。
              </Text>
              <Text style={ui.body}>迎え方は、資料を読み込んで確かめる流れです。</Text>
              <Text style={ui.body}>1. 人物の名前を決める（例：坂本龍馬）</Text>
              <Text style={ui.body}>2. 資料を入れる（歴史上の人物なら、Webで集めることもできます）</Text>
              <Text style={ui.body}>3. 蒸留する（途中で研究の確認があります）</Text>
              <Text style={ui.body}>4. 試しの返事を見て、保存する</Text>
              <Text style={ui.muted}>
                作った人物はこの端末の中だけにあり、共有されることはありません。
                最初の1人は無料です。
              </Text>
              <Pressable accessibilityRole="button" style={[ui.button, ui.primary]}
                onPress={() => navigation.push('/create')}>
                <Text style={[ui.primaryText, ui.buttonText]}>最初の人物をつくる</Text>
              </Pressable>
            </View>
          )}

          {visiblePersonas.length > 0 && (
            <>
              <Text style={ui.label}>友だち</Text>
              {visiblePersonas.map(persona => (
                <Pressable key={persona.id} accessibilityRole="button"
                  accessibilityLabel={`${persona.name}との会話を開く`}
                  style={[styles.row, { backgroundColor: colors.surface, borderColor: colors.border }]}
                  onPress={() => navigation.push({ pathname: '/friend', params: { personaId: persona.id } })}>
                  <PersonaAvatar name={persona.name} color={personaColor(persona.id)} size={48} />
                  <View style={styles.rowBody}>
                    <View style={styles.nameLine}>
                      <Text style={[ui.body, styles.rowName]} numberOfLines={1}>{persona.name}</Text>
                      <AiBadge />
                    </View>
                    {!!persona.description && (
                      <Text style={ui.muted} numberOfLines={2}>{persona.description}</Text>
                    )}
                  </View>
                </Pressable>
              ))}
            </>
          )}

          {visibleLocals.length > 0 && (
            <>
              <Text style={ui.label}>あなたの人物</Text>
              {visibleLocals.map(local => (
                <Pressable key={local.id} accessibilityRole="button"
                  accessibilityLabel={`${local.name}との会話を開く`}
                  style={[styles.row, { backgroundColor: colors.surface, borderColor: colors.border }]}
                  onPress={() => navigation.push({ pathname: '/friend', params: { localId: local.id } })}>
                  <PersonaAvatar name={local.name} color={localPersonaColor(local.colorIndex)} size={48} />
                  <View style={styles.rowBody}>
                    <View style={styles.nameLine}>
                      <Text style={[ui.body, styles.rowName]} numberOfLines={1}>{local.name}</Text>
                      <AiBadge />
                    </View>
                    <Text style={ui.muted} numberOfLines={2}>
                      {local.personality.split('\n').find(line => line.trim()) ?? 'あなたが作った人物'}
                    </Text>
                  </View>
                </Pressable>
              ))}
            </>
          )}

          {groups.length > 0 && (
            <>
              <Text style={ui.label}>グループ</Text>
              {groups.map(group => (
                <Pressable key={group.meetingId} accessibilityRole="button"
                  accessibilityLabel={`グループ「${group.name}」を開く`}
                  style={[styles.row, { backgroundColor: colors.surface, borderColor: colors.border }]}
                  onPress={() => navigation.push({ pathname: '/group', params: { groupId: group.meetingId } })}
                  onLongPress={() => confirmDeleteGroup(group)}>
                  <View style={[styles.groupAvatar, { backgroundColor: colors.accent }]}>
                    <Text style={[styles.groupAvatarText, { color: colors.avatarInk }]}>
                      {group.members.slice(0, 2).map(member =>
                        initialOf(locals.find(item => item.id === member.personaId)?.name ?? '?')).join('')}
                    </Text>
                  </View>
                  <View style={styles.rowBody}>
                    <View style={styles.nameLine}>
                      <Text style={[ui.body, styles.rowName]} numberOfLines={1}>{group.name}</Text>
                      <AiBadge />
                    </View>
                    <Text style={ui.muted} numberOfLines={1}>
                      {group.members.map(member =>
                        locals.find(item => item.id === member.personaId)?.name ?? 'メンバー').join('・')}
                    </Text>
                  </View>
                </Pressable>
              ))}
              <Text style={ui.muted}>グループを長押しすると一覧から削除できます。</Text>
            </>
          )}

          {!!facadeError && (
            <Text accessibilityLiveRegion="polite" style={[ui.body, { color: colors.red }]}>{facadeError}</Text>
          )}

          {!empty && (
            <View style={styles.footerActions}>
              <Pressable accessibilityRole="button" style={[ui.button, ui.primary]}
                onPress={() => navigation.push('/create')}>
                <Text style={[ui.primaryText, ui.buttonText]}>人物をつくる</Text>
              </Pressable>
              <Pressable accessibilityRole="button" style={ui.button}
                onPress={() => navigation.push('/group-create')}>
                <Text style={[ui.label, ui.buttonText]}>グループを作る</Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingVertical: 12,
  },
  title: { fontSize: 20, fontWeight: '700' },
  addButton: { padding: 6 },
  addGlyph: { fontSize: 24, lineHeight: 30 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24, flex: 1 },
  list: { padding: 12, gap: 10 },
  tutorial: { gap: 10, padding: 8 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12,
    borderWidth: StyleSheet.hairlineWidth, borderRadius: 12,
  },
  rowBody: { flex: 1, minWidth: 0, gap: 2 },
  nameLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowName: { fontWeight: '600' },
  groupAvatar: {
    width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center',
  },
  groupAvatarText: { fontSize: 18, fontWeight: '700' },
  footerActions: { flexDirection: 'row', gap: 8, marginTop: 8 },
});
