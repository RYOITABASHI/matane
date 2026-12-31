import AsyncStorage from '@react-native-async-storage/async-storage';
import { additionalFrames } from './personaSlots';
import { updateProductState } from './product';

export interface PurchaseProduct {
  id: string;
  title: string;
  displayPrice?: string;
}

/** Implementations return the current verified total of additional slots, including zero. */
export interface PurchaseProvider {
  getProducts(): Promise<readonly PurchaseProduct[]>;
  purchase(productId: string): Promise<number>;
  restore(): Promise<number>;
  getPurchasedFrames(): Promise<number>;
}

const STUB_KEY = 'oshi.stubPurchasedFrames';
const TEST_PRODUCT = { id: 'test-persona-slot', title: '追加の人格枠（テスト商品・請求なし）' };
type PurchaseOperation = keyof PurchaseProvider;

export function createStubPurchaseProvider(failOn: readonly PurchaseOperation[] = []): PurchaseProvider {
  function check(operation: PurchaseOperation) {
    if (failOn.includes(operation)) throw new Error('テスト用の課金エラー');
  }

  const readFrames = async () => additionalFrames(Number(await AsyncStorage.getItem(STUB_KEY)));
  return {
    async getProducts() {
      check('getProducts');
      return [TEST_PRODUCT];
    },
    async purchase(productId) {
      check('purchase');
      if (productId !== TEST_PRODUCT.id) throw new Error('商品が見つかりません');
      await AsyncStorage.setItem(STUB_KEY, '1');
      return 1;
    },
    async restore() {
      check('restore');
      return readFrames();
    },
    async getPurchasedFrames() {
      check('getPurchasedFrames');
      return readFrames();
    },
  };
}

/** Serialize snapshots so overlapping restore and purchase cannot overwrite newer entitlements. */
export function createPurchaseService(provider: PurchaseProvider) {
  let pending: Promise<unknown> = Promise.resolve();

  function apply(operation: () => Promise<number>) {
    const next = pending.then(async () => {
      const frames = await operation();
      if (frames !== additionalFrames(frames)) throw new Error('人格枠を確認できませんでした');
      await updateProductState({ purchasedFrames: frames });
      return frames;
    });
    pending = next.catch(() => undefined);
    return next;
  }

  return {
    getProducts: () => provider.getProducts(),
    purchase: (id: string) => apply(() => provider.purchase(id)),
    restore: () => apply(() => provider.restore()),
    refresh: () => apply(() => provider.getPurchasedFrames()),
  };
}

async function unavailable(): Promise<never> {
  throw new Error('ストアの購入機能は準備中です');
}

const unavailableProvider: PurchaseProvider = {
  getProducts: unavailable,
  purchase: unavailable,
  restore: unavailable,
  getPurchasedFrames: unavailable,
};

export const purchases = createPurchaseService(
  typeof __DEV__ !== 'undefined' && __DEV__ ? createStubPurchaseProvider() : unavailableProvider,
);
