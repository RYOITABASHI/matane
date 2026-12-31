import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../components/styles';
import { topInsetPadding } from '../components/safeArea';
import { AI_PERSONA_DISCLOSURE, DRAFT_TERMS_VERSION } from '../productConfig';
import {
  ageOf, loadProductState, MINIMUM_AGE, normalizeBirthYearMonth, PROHIBITED_TYPES, PROVIDERS, updateProductState,
} from '../product';

/**
 * First-run onboarding (P0-2): what this app is (AI), the age gate, the terms including the
 * prohibited persona types, and the explicit per-provider consent for sending chat text to the
 * third-party AI behind the user's own subscription (Apple 5.1.2(i) style disclosure + consent).
 * Nothing here pressures continuation: declining consent simply leaves that provider unused.
 */
export default function OnboardingScreen() {
  const { colors, ui } = useTheme();
  const insets = useSafeAreaInsets();
  const [birthYearMonth, setBirthYearMonth] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [consent, setConsent] = useState<Record<string, boolean>>({ 'codex-cli': false });
  const [error, setError] = useState<string>();
  const [blocked, setBlocked] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void loadProductState().then(product => {
      if (active && product.onboarding) {
        const previousBirthMonth = product.onboarding.birthYearMonth;
        setBirthYearMonth(current => current || previousBirthMonth);
        setConsent(product.aiConsent);
      }
    });
    return () => { active = false; };
  }, []);

  const age = ageOf(birthYearMonth);
  const yearMonthValid = age !== undefined;
  const anyConsent = PROVIDERS.some(provider => consent[provider.id]);
  const canFinish = yearMonthValid && agreed && anyConsent && !saving;

  async function finish() {
    if (!canFinish) return;
    if (age !== undefined && age < MINIMUM_AGE) {
      setBlocked(true);
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const normalizedBirthYearMonth = normalizeBirthYearMonth(birthYearMonth);
      await updateProductState({
        onboarding: { birthYearMonth: normalizedBirthYearMonth, agreedAt: new Date().toISOString(), termsVersion: DRAFT_TERMS_VERSION },
        aiConsent: {
          'codex-cli': consent['codex-cli'] === true,
        },
      });
    } catch {
      setError('保存に失敗しました。もう一度お試しください。');
      return;
    } finally {
      setSaving(false);
    }
  }

  if (blocked) {
    return (
      <ScrollView style={{ backgroundColor: colors.page }}
        contentContainerStyle={[styles.content, { paddingTop: topInsetPadding(insets.top, 16) }]}>
        <Text style={ui.title}>このアプリは{MINIMUM_AGE}歳以上の方が対象です</Text>
        <Text style={ui.body}>
          入力された生年月では、対象年齢に届いていないため利用を開始できません。
          入力が間違っている場合は、戻って直してください。
        </Text>
        <Pressable accessibilityRole="button" style={ui.button} onPress={() => setBlocked(false)}>
          <Text style={[ui.label, ui.buttonText]}>入力に戻る</Text>
        </Pressable>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ backgroundColor: colors.page }}
      contentContainerStyle={[styles.content, { paddingTop: topInsetPadding(insets.top, 16) }]}>
      <Text style={ui.title}>残された言葉から、その人と語り合う</Text>
      <Text style={ui.body}>
        手紙や著作など、あなたが用意した資料から、その人の考え方をAIが読み取り、
        話し相手として迎えられます。{AI_PERSONA_DISCLOSURE} 人格はこの端末の中だけで作られ、
        他の人に共有されることはありません。
      </Text>

      <View style={[ui.card, styles.card]}>
        <Text style={ui.label}>年齢の確認</Text>
        <Text style={ui.muted}>
          このアプリは{MINIMUM_AGE}歳以上の方が対象です。生まれた年と月を入力してください（例：1990-05）。
        </Text>
        <TextInput value={birthYearMonth} onChangeText={setBirthYearMonth}
          placeholder="YYYY-MM" placeholderTextColor={colors.muted}
          accessibilityLabel="生年月（YYYY-MM）" keyboardType="numbers-and-punctuation"
          autoCapitalize="none" autoCorrect={false}
          style={[ui.input, { backgroundColor: colors.inputBg, color: colors.ink }]} />
        {birthYearMonth.length > 0 && !yearMonthValid && (
          <Text style={[ui.muted, { color: colors.red }]}>有効な生年月を YYYY-MM の形で入力してください。</Text>
        )}
      </View>

      <View style={[ui.card, styles.card]}>
        <Text style={ui.label}>会話の仕組みと、送信への同意</Text>
        <Text style={ui.body}>
          会話は、あなた自身が契約しているAIサービスのCLI（プログラム）を使って、
          あなたの端末上で動きます。そのため、あなたが書いたメッセージと人格の設定は、
          返事を作るためにサービスの提供元へ送信されます。開発者のサーバへは送信されません。
          会話を始めるには、提供元への送信に同意してください。
        </Text>
        {PROVIDERS.map(provider => (
          <View key={provider.id} style={styles.consentRow}>
            <View style={styles.consentText}>
              <Text style={ui.label}>{provider.label}</Text>
              <Text style={ui.muted}>
                会話内容を {provider.service} へ送信することに同意する
              </Text>
            </View>
            <Switch value={consent[provider.id] === true} accessibilityLabel={`${provider.label}への送信に同意する`}
              onValueChange={value => setConsent(current => ({ ...current, [provider.id]: value }))} />
          </View>
        ))}
        {!anyConsent && (
          <Text style={ui.muted}>会話を始めるには送信への同意が必要です（後から設定で変更できます）。</Text>
        )}
      </View>

      <View style={[ui.card, styles.card]}>
        <Text style={ui.label}>利用規約（ドラフト）</Text>
        {PROHIBITED_TYPES.map(item => (
          <Text key={item} style={ui.body}>・{item}</Text>
        ))}
        <Text style={ui.muted}>
          人格の設定や材料は端末内に保存され、いつでも確認・変更・削除できます。
          会話は「依存させない」設計で、引き留めたり、継続を迫ったりする仕組みはありません。
        </Text>
        <View style={styles.consentRow}>
          <View style={styles.consentText}>
            <Text style={ui.body}>利用規約（ドラフト）と禁止類型を確認し、同意します</Text>
          </View>
          <Switch value={agreed} onValueChange={setAgreed} accessibilityLabel="利用条件に同意する" />
        </View>
      </View>

      {!!error && <Text style={[ui.body, { color: colors.red }]}>{error}</Text>}
      <Pressable accessibilityRole="button" disabled={!canFinish}
        style={[ui.button, ui.primary, !canFinish && ui.disabled]} onPress={() => void finish()}>
        <Text style={[ui.primaryText, ui.buttonText]}>{saving ? '保存中…' : 'はじめる'}</Text>
      </Pressable>
      <Text style={ui.muted}>
        終わると、空の友だちリストから最初の人格を作る案内に進みます。
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 12 },
  card: { gap: 8 },
  consentRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  consentText: { flex: 1, gap: 2 },
});
