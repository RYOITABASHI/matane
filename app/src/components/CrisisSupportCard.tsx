import { openURL } from 'expo-linking';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SUPPORT_LINES, SUPPORT_PAGE_URL, telUrl } from '../crisisSupport';
import { useTheme } from './styles';

/**
 * Shown by the app, not by a persona, when the user's own words suggest they may be in danger.
 * It never blocks the conversation; it only puts people who can help within one tap.
 */
export function CrisisSupportCard({ onClose }: { onClose?: () => void }) {
  const { colors, ui } = useTheme();
  return (
    <View accessibilityRole="summary" style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.accent }]}>
      <Text style={ui.label}>ひとりで抱えこまないでください</Text>
      <Text style={ui.body}>
        つらい気持ちのときは、話を聞いてくれる人がいます。ここで話している相手はAIです。
        よければ、下の窓口に電話してみてください。
      </Text>
      {SUPPORT_LINES.map(line => (
        <Pressable key={line.tel} accessibilityRole="button" accessibilityLabel={`${line.name}に電話する`}
          style={[ui.button, styles.line]} onPress={() => void openURL(telUrl(line)).catch(() => undefined)}>
          <Text style={ui.label}>{line.name}　{line.tel}</Text>
          <Text style={ui.muted}>{line.hours}</Text>
        </Pressable>
      ))}
      <Text style={ui.muted}>いますぐ危険がある場合は 119 番へ。</Text>
      <View style={styles.actions}>
        <Pressable accessibilityRole="link" onPress={() => void openURL(SUPPORT_PAGE_URL).catch(() => undefined)}>
          <Text style={[ui.body, { color: colors.accentText }]}>ほかの相談窓口（厚生労働省）</Text>
        </Pressable>
        {onClose && (
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}>
            <Text style={ui.muted}>閉じる</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 14, padding: 14, gap: 8, marginVertical: 8 },
  line: { alignItems: 'flex-start' },
  actions: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
});
