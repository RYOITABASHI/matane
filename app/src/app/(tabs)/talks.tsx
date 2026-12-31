import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AiBadge, localPersonaColor, PersonaAvatar } from '../../components/PersonaAvatar';
import { topInsetPadding } from '../../components/safeArea';
import { useTheme } from '../../components/styles';
import { fetchAllMeetings } from '../../friendApi';
import { loadGroups } from '../../groups';
import { loadLocalPersonas } from '../../localPersonas';
import { navigation } from '../../navigation';
import { loadProductState } from '../../product';
import { loadSettings } from '../../storage';
import { talkRows, talkTimeLabel, type TalkRow } from '../../talks';

/**
 * Conversations, most recent first. Deliberately no unread counts, badges or read receipts: the
 * list is a way back into a conversation, not a prompt to return.
 */
export default function TalksScreen() {
  const { colors, ui } = useTheme();
  const insets = useSafeAreaInsets();
  const [rows, setRows] = useState<TalkRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  useFocusEffect(useCallback(() => {
    let active = true;
    void (async () => {
      setLoading(true);
      setError(undefined);
      try {
        const [locals, groups, product, settings] = await Promise.all([
          loadLocalPersonas(), loadGroups(), loadProductState(), loadSettings(),
        ]);
        if (!settings.facadeUrl.trim()) {
          if (active) setError('端末内の実行環境に接続できていません。設定タブから状態を確認してください。');
          return;
        }
        const meetings = await fetchAllMeetings(settings.facadeUrl, settings.token);
        if (active) setRows(talkRows(meetings, locals, groups, product.blockedPersonaIds));
      } catch {
        if (active) setError('トークの一覧を読み込めませんでした。');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []));

  const now = new Date();
  return (
    <View style={[styles.screen, { backgroundColor: colors.listSurface }]}>
      <View style={[styles.topBar, { backgroundColor: colors.header, paddingTop: topInsetPadding(insets.top, 12) }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>トーク</Text>
      </View>
      {loading ? (
        <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.center} />
      ) : (
        <ScrollView contentContainerStyle={styles.list}>
          {!!error && <Text accessibilityLiveRegion="polite" style={[ui.body, styles.notice, { color: colors.red }]}>{error}</Text>}
          {!error && rows.length === 0 && (
            <View style={styles.empty}>
              <Text style={ui.body}>まだトークはありません。</Text>
              <Text style={ui.muted}>「友だち」タブから人物を選ぶと、ここに会話が並びます。</Text>
            </View>
          )}
          {rows.map(row => (
            <Pressable key={row.key} accessibilityRole="button" accessibilityLabel={`${row.title}とのトークを開く`}
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.pressed }]}
              onPress={() => navigation.push(row.kind === 'group'
                ? { pathname: '/group', params: { groupId: row.id } }
                : { pathname: '/friend', params: { localId: row.id } })}>
              {row.kind === 'group' ? (
                <View style={[styles.groupAvatar, { backgroundColor: colors.accent }]}>
                  <Text style={[styles.groupAvatarText, { color: colors.onAccent }]}>{row.initials}</Text>
                </View>
              ) : (
                <PersonaAvatar name={row.title} color={localPersonaColor(row.colorIndex ?? 0)} size={52} />
              )}
              <View style={styles.rowBody}>
                <View style={styles.nameLine}>
                  <Text style={[ui.body, styles.name]} numberOfLines={1}>{row.title}</Text>
                  <AiBadge />
                </View>
                <Text style={ui.muted} numberOfLines={1}>{row.subtitle}</Text>
              </View>
              <Text style={[styles.time, { color: colors.meta }]}>{talkTimeLabel(row.updatedAt, now)}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topBar: { paddingHorizontal: 16, paddingBottom: 12 },
  title: { fontSize: 20, fontWeight: '700' },
  center: { flex: 1, padding: 24 },
  list: { paddingVertical: 4 },
  notice: { padding: 16 },
  empty: { padding: 24, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  rowBody: { flex: 1, minWidth: 0, gap: 2 },
  nameLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { fontWeight: '600', flexShrink: 1 },
  time: { fontSize: 12, alignSelf: 'flex-start', marginTop: 4 },
  groupAvatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  groupAvatarText: { fontSize: 18, fontWeight: '700' },
});
