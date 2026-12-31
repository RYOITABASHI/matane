import { Alert } from 'react-native';
import { navigation } from '../navigation';
import { loadProductState, missingMaterialConsent, PROVIDERS } from '../product';

export async function confirmMaterialConsent(): Promise<boolean> {
  const missing = missingMaterialConsent(await loadProductState());
  if (missing.length === 0) return true;

  const services = PROVIDERS.filter(item => missing.includes(item.id)).map(item => item.service);
  Alert.alert('蒸留材料の送信同意', `${services.join('、')} への送信について設定で確認してください。`, [
    { text: 'キャンセル', style: 'cancel' },
    { text: '設定を開く', onPress: () => navigation.push('/settings') },
  ]);
  return false;
}
