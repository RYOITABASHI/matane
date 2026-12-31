import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from './styles';

export interface SheetAction {
  label: string;
  onPress: () => void;
  destructive?: boolean;
}

/** A bottom sheet of actions (Android's Alert allows only three buttons). */
export function ActionSheet({ visible, title, actions, onClose }: {
  visible: boolean; title?: string; actions: SheetAction[]; onClose: () => void;
}) {
  const { colors, ui } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <Pressable accessibilityLabel="閉じる" style={styles.backdrop} onPress={onClose}>
        <Pressable style={[styles.sheet, { backgroundColor: colors.surface, paddingBottom: 12 + insets.bottom }]}
          onPress={() => undefined}>
          {!!title && <Text style={[ui.muted, styles.title]} numberOfLines={1}>{title}</Text>}
          {actions.map(action => (
            <Pressable key={action.label} accessibilityRole="button"
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.pressed }]}
              onPress={() => { onClose(); action.onPress(); }}>
              <Text style={[ui.body, action.destructive && { color: colors.red }]}>{action.label}</Text>
            </Pressable>
          ))}
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
          <Pressable accessibilityRole="button" style={styles.row} onPress={onClose}>
            <Text style={[ui.body, { color: colors.muted }]}>キャンセル</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.35)' },
  sheet: { borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingTop: 8 },
  title: { textAlign: 'center', paddingVertical: 8, paddingHorizontal: 16 },
  row: { minHeight: 52, justifyContent: 'center', paddingHorizontal: 20 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 4 },
});
