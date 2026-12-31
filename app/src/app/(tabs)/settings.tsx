import { openURL } from 'expo-linking';
import { useEffect, useState } from 'react';
import {
  Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Share, StyleSheet, Switch, Text, View,
} from 'react-native';
import { councilHost, type InternalExecutorStatus } from '../../../modules/council-host';
import { CodexLoginCard } from '../../components/CodexLoginCard';
import { CrisisSupportCard } from '../../components/CrisisSupportCard';
import { useTheme } from '../../components/styles';
import { moderationLabels } from '../../moderation';
import { navigation } from '../../navigation';
import { clearGroups } from '../../groups';
import { clearLocalPersonas } from '../../localPersonas';
import {
  clearProductData, loadProductState, loadReports, PROVIDERS, updateProductState,
} from '../../product';
import { RIGHTS_REPORT, rightsReportMailto, SUPPORT_CONTACT } from '../../productConfig';
import type { ProductState, ProviderId, ReportRecord } from '../../product';
import { loadSavedSettings, saveSettings } from '../../storage';

const saveError = '設定を保存できませんでした。もう一度お試しください';

export default function SettingsScreen() {
  const { colors, ui } = useTheme();
  const [feedback, setFeedback] = useState('');
  const [showSources, setShowSources] = useState<boolean>();
  useEffect(() => {
    let active = true;
    void loadSavedSettings().then(settings => { if (active) setShowSources(settings.showSources); });
    return () => { active = false; };
  }, []);

  function updateShowSources(value: boolean) {
    setShowSources(value);
    void saveSettings({ showSources: value }).catch(() => setFeedback(saveError));
  }
  const [product, setProduct] = useState<ProductState>();
  const [moderationRecords, setModerationRecords] = useState<ReportRecord[]>();
  const [visibleRecords, setVisibleRecords] = useState(20);
  useEffect(() => {
    let active = true;
    void (async () => {
      const state = await loadProductState();
      if (!active) return;
      setProduct(state);
    })();
    return () => { active = false; };
  }, []);

  async function exportModerationRecords() {
    try {
      const records = await loadReports();
      await Share.share({ title: 'モデレーション記録', message: JSON.stringify(records, null, 2) });
    } catch {
      Alert.alert('モデレーション記録を共有できませんでした');
    }
  }

  async function setProviderEnabled(provider: ProviderId, enabled: boolean) {
    setProduct(await updateProductState({
      providerEnabled: { ...(product?.providerEnabled ?? { 'codex-cli': true }), [provider]: enabled },
    }));
  }

  async function setProviderConsent(provider: ProviderId, consented: boolean) {
    if (!product) return;
    setProduct(await updateProductState({
      aiConsent: { ...product.aiConsent, [provider]: consented },
    }));
  }

  async function setMaterialConsent(provider: ProviderId, consented: boolean) {
    try {
      setProduct(await updateProductState(current => ({
        materialConsent: { ...current.materialConsent, [provider]: consented },
      })));
    } catch {
      setFeedback(saveError);
    }
  }

  function confirmDeleteAllData() {
    Alert.alert('アプリのデータをすべて削除しますか',
      '作った人物、グループ、通報の記録、同意の記録がこの端末から削除されます。元に戻せません。', [
        { text: 'キャンセル', style: 'cancel' },
        {
          text: 'すべて削除',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              await Promise.all([clearLocalPersonas(), clearGroups(), clearProductData()]);
              setProduct(await loadProductState());
              setModerationRecords(undefined);
            })();
          },
        },
      ]);
  }

  const [internalExecutorStatus, setInternalExecutorStatus] = useState<InternalExecutorStatus>();
  const [internalExecutorBusy, setInternalExecutorBusy] = useState(false);
  const [internalExecutorFeedback, setInternalExecutorFeedback] = useState('');

  useEffect(() => {
    if (internalExecutorBusy || !councilHost?.getInternalExecutorStatus) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      try {
        const status = await councilHost?.getInternalExecutorStatus?.();
        if (active) setInternalExecutorStatus(status);
      } catch {
        if (active) setInternalExecutorStatus(undefined);
      } finally {
        if (active) timer = setTimeout(() => void refresh(), 2000);
      }
    }

    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [internalExecutorBusy]);

  async function updateInternalExecutor(enabled: boolean) {
    if (internalExecutorBusy || !councilHost?.setInternalExecutorEnabled) return;
    setInternalExecutorBusy(true);
    setInternalExecutorFeedback('');
    try {
      await councilHost.setInternalExecutorEnabled(enabled);
      setInternalExecutorStatus(previous => previous && { ...previous, enabled });
      setInternalExecutorFeedback('Council ホストの次回起動時に反映されます');
    } catch {
      setInternalExecutorFeedback(saveError);
    } finally {
      setInternalExecutorBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        {!!feedback && <Text accessibilityLiveRegion="polite" style={[ui.body, { color: colors.red }]}>{feedback}</Text>}
        {councilHost?.getInternalExecutorStatus && councilHost.setInternalExecutorEnabled && (
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.title}>内蔵実行器</Text>
            <View style={styles.switchRow}>
              <Text style={ui.label}>内蔵実行器を有効にする</Text>
              <Switch accessibilityLabel="内蔵実行器を有効にする"
                value={internalExecutorStatus?.enabled ?? false}
                disabled={internalExecutorBusy || !internalExecutorStatus}
                onValueChange={enabled => void updateInternalExecutor(enabled)} />
            </View>
            <Text style={ui.muted}>
              {internalExecutorStatus
                ? `${internalExecutorStatus.running ? '稼働中' : '停止中'}・再起動 ${internalExecutorStatus.restartCount} 回`
                : '稼働状態を取得中'}
            </Text>
            {!!internalExecutorFeedback && (
              <Text accessibilityLiveRegion="polite" style={ui.muted}>{internalExecutorFeedback}</Text>
            )}
          </View>
        )}

        <CodexLoginCard />

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>表示</Text>
          <View style={styles.switchRow}>
            <Text style={[ui.label, styles.switchLabel]}>回答に出典を表示する</Text>
            <Switch accessibilityLabel="回答に出典を表示する" value={showSources ?? true}
              disabled={showSources === undefined} onValueChange={updateShowSources} />
          </View>
          <Text style={ui.muted}>
            人物が資料を引いて答えたとき、どの資料に基づくかを「（慶応二年二月の確認書）」のように添えます。
            オフにすると出典を省いて、会話の文だけを表示します。
          </Text>
        </View>

        {product && (
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.title}>AI提供元とデータ</Text>
            <Text style={ui.muted}>
              会話の文章は、あなた自身のサブスクリプションで動く提供元のAIへ送信されます。
              資格情報（ログイン情報）はこのアプリでは扱わず、端末の外にも出ません。
            </Text>
            <Text style={ui.muted}>
              人格の作成・再蒸留では、入力した名前、焦点、材料の文章、訂正内容などを、CLI経由で以下の提供元に送信します。
            </Text>
            {PROVIDERS.map(provider => (
              <View key={provider.id}>
                <View style={styles.switchRow}>
                  <Text style={ui.label}>{provider.label}を使う</Text>
                  <Switch accessibilityLabel={`${provider.label}を使う`}
                    value={product.providerEnabled[provider.id]}
                    onValueChange={enabled => void setProviderEnabled(provider.id, enabled)} />
                </View>
                <View style={styles.switchRow}>
                  <Text style={ui.label}>{provider.label}への送信に同意する</Text>
                  <Switch accessibilityLabel={`${provider.label}への送信に同意する`}
                    value={product.aiConsent[provider.id]}
                    onValueChange={consented => void setProviderConsent(provider.id, consented)} />
                </View>
                <View style={styles.switchRow}>
                  <Text style={[ui.label, styles.switchLabel]}>{provider.label}への蒸留材料の送信に同意する</Text>
                  <Switch accessibilityLabel={`${provider.label}への蒸留材料の送信に同意する`}
                    value={product.materialConsent?.[provider.id] === true}
                    onValueChange={consented => void setMaterialConsent(provider.id, consented)} />
                </View>
                <Text style={ui.muted}>送信先: {provider.service}</Text>
              </View>
            ))}
            <Text style={ui.muted}>
              年齢確認: {product.onboarding
                ? `完了（生年月 ${product.onboarding.birthYearMonth}）`
                : '未完了'}
            </Text>
            <Text accessibilityRole="header" style={ui.label}>モデレーション記録</Text>
            <Text style={ui.muted}>通報・フィルタ判定・誤判定の申告を端末内に記録します。共有には通報に入力した内容も含まれます。</Text>
            <Pressable accessibilityRole="button" style={ui.button} onPress={() => {
              if (moderationRecords) setModerationRecords(undefined);
              else void loadReports().then(records => {
                setVisibleRecords(20);
                setModerationRecords(records.reverse());
              });
            }}>
              <Text style={[ui.label, ui.buttonText]}>{moderationRecords ? '記録を閉じる' : '記録を確認する'}</Text>
            </Pressable>
            {moderationRecords?.length === 0 && <Text style={ui.muted}>記録はありません</Text>}
            {moderationRecords?.slice(0, visibleRecords).map(record => <View key={record.id}>
              <Text style={ui.label}>{record.category} · {record.created_at}</Text>
              {record.moderation && <Text style={ui.body}>
                {record.moderation.direction === 'input' ? '入力' : '出力'}・
                {record.moderation.outcome === 'block' ? '遮断' : '通過'}・{moderationLabels(record.moderation)}
              </Text>}
              {!!record.personaName && <Text style={ui.muted}>{record.personaName}</Text>}
              {!!record.detail && <Text style={ui.body}>{record.detail}</Text>}
            </View>)}
            {moderationRecords && moderationRecords.length > visibleRecords &&
              <Pressable accessibilityRole="button" style={ui.button} onPress={() => setVisibleRecords(value => value + 20)}>
                <Text style={[ui.label, ui.buttonText]}>さらに表示する</Text>
              </Pressable>}
            <Pressable accessibilityRole="button" style={ui.button} onPress={() => void exportModerationRecords()}>
              <Text style={[ui.label, ui.buttonText]}>記録を共有する</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={ui.button} onPress={confirmDeleteAllData}>
              <Text style={[ui.label, ui.buttonText, { color: colors.red }]}>アプリのデータをすべて削除</Text>
            </Pressable>
          </View>
        )}

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>つらいときの相談窓口</Text>
          <CrisisSupportCard />
        </View>

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>サポート窓口</Text>
          <Text style={ui.body}>{SUPPORT_CONTACT.email} {SUPPORT_CONTACT.placeholder && '（仮の連絡先）'}</Text>
          <Pressable accessibilityRole="button" style={ui.button} onPress={() => navigation.push('/paywall')}>
            <Text style={[ui.label, ui.buttonText]}>人格枠の購入・復元</Text>
          </Pressable>
        </View>

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>{RIGHTS_REPORT.title}</Text>
          <Text style={ui.body}>{RIGHTS_REPORT.notice}</Text>
          <Text style={ui.muted}>{RIGHTS_REPORT.ownerNotice}</Text>
          <Pressable accessibilityRole="button" style={ui.button} onPress={() => void openURL(rightsReportMailto())}>
            <Text style={[ui.label, ui.buttonText]}>権利侵害を申告する</Text>
          </Pressable>
        </View>

      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { width: '100%', maxWidth: 560, alignSelf: 'center', padding: 12, gap: 12 },
  switchLabel: { flex: 1, paddingRight: 8 },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
});
