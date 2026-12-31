import { useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { newReportId, REPORT_CATEGORIES } from '../product';
import { submitReport } from '../reports';
import { lineHeightFor, useTheme } from './styles';

export function ReportDialog({ visible, personaId, personaName, messageId, meetingId, onClose }: {
  visible: boolean;
  personaId?: string;
  personaName?: string;
  messageId?: string;
  meetingId?: string;
  onClose: () => void;
}) {
  const { colors, ui } = useTheme();
  const [category, setCategory] = useState(REPORT_CATEGORIES[0]);
  const [detail, setDetail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string>();

  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await submitReport({
        id: newReportId(), personaId, personaName, messageId, meetingId,
        category, detail: detail.trim(), created_at: new Date().toISOString(),
      });
      setSent(true);
    } catch {
      setError('通報を保存できませんでした。');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function close() {
    if (submitting.current) return;
    setCategory(REPORT_CATEGORIES[0]);
    setDetail('');
    setSent(false);
    setError(undefined);
    onClose();
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <View style={styles.backdrop}>
        <View style={[styles.sheet, { backgroundColor: colors.surface }]}>
          <Text style={ui.title}>{messageId ? 'メッセージを通報する' : '人格を通報する'}</Text>
          {sent ? (
            <>
              <Text accessibilityLiveRegion="polite" style={ui.body}>通報を端末に記録しました。</Text>
              <Pressable accessibilityRole="button" style={[ui.button, ui.primary]} onPress={close}>
                <Text style={[ui.primaryText, ui.buttonText]}>閉じる</Text>
              </Pressable>
            </>
          ) : (
            <>
              {personaName && <Text style={ui.muted}>対象：{personaName}</Text>}
              <Text style={ui.muted}>理由を選んでください。通報はこの端末に記録されます。</Text>
              <View style={ui.wrap}>
                {REPORT_CATEGORIES.map(item => (
                  <Pressable key={item} accessibilityRole="button" accessibilityState={{ selected: item === category }}
                    style={[ui.button, item === category && ui.primary]} onPress={() => setCategory(item)}>
                    <Text style={[item === category ? ui.primaryText : ui.label, ui.buttonText]}>{item}</Text>
                  </Pressable>
                ))}
              </View>
              <TextInput value={detail} onChangeText={setDetail} multiline
                placeholder="詳しい内容（任意）" placeholderTextColor={colors.muted}
                accessibilityLabel="通報の詳しい内容"
                style={[ui.input, styles.detail, { backgroundColor: colors.inputBg, color: colors.ink }]} />
              {!!error && <Text style={[ui.body, { color: colors.red }]}>{error}</Text>}
              <Pressable accessibilityRole="button" disabled={busy} style={[ui.button, ui.primary, busy && ui.disabled]}
                onPress={() => void submit()}>
                <Text style={[ui.primaryText, ui.buttonText]}>通報を送信する</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={busy} style={ui.button} onPress={close}>
                <Text style={[ui.label, ui.buttonText]}>キャンセル</Text>
              </Pressable>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: { width: '100%', maxWidth: 480, borderRadius: 16, padding: 20, gap: 12 },
  detail: { minHeight: 72, textAlignVertical: 'top', paddingTop: 10, fontSize: 15, lineHeight: lineHeightFor(15) },
});
