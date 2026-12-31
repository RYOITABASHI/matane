import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ChatHeader } from '../components/ChatHeader';
import { useTheme } from '../components/styles';
import { navigation } from '../navigation';
import { loadLocalPersonas } from '../localPersonas';
import { additionalFrames, FREE_FRAMES } from '../personaSlots';
import { loadProductState } from '../product';
import { purchases, type PurchaseProduct } from '../purchases';

export default function PaywallScreen() {
  const { colors, ui } = useTheme();
  const [ownedFrames, setOwnedFrames] = useState(FREE_FRAMES);
  const [usedFrames, setUsedFrames] = useState(0);
  const [products, setProducts] = useState<readonly PurchaseProduct[]>([]);
  const [busy, setBusy] = useState(false);
  const transaction = useRef(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    let active = true;
    void Promise.all([loadProductState(), loadLocalPersonas()]).then(([product, locals]) => {
      if (!active) return;
      setOwnedFrames(FREE_FRAMES + additionalFrames(product.purchasedFrames));
      setUsedFrames(locals.length);
    });
    void purchases.getProducts().then(items => {
      if (active) setProducts(items);
    }).catch(() => {
      if (active) setFeedback('商品情報を読み込めませんでした。');
    });
    return () => { active = false; };
  }, []);

  async function transact(operation: () => Promise<number>, restore = false) {
    if (transaction.current) return;
    transaction.current = true;
    setBusy(true);
    setFeedback('');
    try {
      const frames = await operation();
      setOwnedFrames(FREE_FRAMES + frames);
      setFeedback(restore
        ? frames > 0 ? '購入済みの枠を復元しました。' : '復元できる購入はありませんでした。'
        : '追加の人格枠を利用できます。作成画面に戻って保存してください。');
    } catch {
      setFeedback(restore ? '復元できませんでした。' : '購入を完了できませんでした。');
    } finally {
      transaction.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.chatBg }]}>
      <ChatHeader title="作成枠" onBack={() => navigation.back()} backgroundColor={colors.header} />
      <ScrollView contentContainerStyle={styles.body}>
        <Text style={ui.title}>追加の人格枠</Text>
        <Text style={ui.body}>最初の1人は無料で保存できます。2人目以降の保存には空き枠が必要です。</Text>
        <Text style={ui.body}>使用中 {usedFrames} 枠 / 所有 {ownedFrames} 枠</Text>
        {products.map(product => (
          <View key={product.id} style={ui.card}>
            <Text style={ui.label}>{product.title}</Text>
            {product.displayPrice && <Text style={ui.body}>{product.displayPrice}</Text>}
            <Pressable accessibilityRole="button" disabled={busy}
              style={[ui.button, ui.primary, busy && ui.disabled]}
              onPress={() => void transact(() => purchases.purchase(product.id))}>
              <Text style={[ui.primaryText, ui.buttonText]}>購入する</Text>
            </Pressable>
          </View>
        ))}
        <Pressable accessibilityRole="button" disabled={busy} style={[ui.button, busy && ui.disabled]}
          onPress={() => void transact(purchases.restore, true)}>
          <Text style={[ui.label, ui.buttonText]}>購入を復元する</Text>
        </Pressable>
        {!!feedback && <Text accessibilityLiveRegion="polite" style={ui.body}>{feedback}</Text>}
        <Pressable accessibilityRole="button" style={ui.button} onPress={() => navigation.back()}>
          <Text style={[ui.label, ui.buttonText]}>戻る</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { padding: 16, gap: 12 },
});
