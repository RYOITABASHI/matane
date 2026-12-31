import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import storage from '@test/storage';
import { canSavePersona } from '../src/personaSlots.ts';
import { deleteLocalPersona, loadLocalPersonas, savePersonaWithinSlots } from '../src/localPersonas.ts';
import { createPurchaseService, createStubPurchaseProvider } from '../src/purchases.ts';
import { ageOf, canStartUsingApp, loadProductState, loadReports, missingMaterialConsent, updateProductState } from '../src/product.ts';
import { DRAFT_TERMS_VERSION } from '../src/productConfig.ts';
import { submitReport } from '../src/reports.ts';

beforeEach(() => storage.clear());

const persona = id => ({
  id, name: id, colorIndex: 0, personality: '', material: '', materialDeclaredOwn: false, created_at: 'today',
});

test('one free slot, additional slots and invalid entitlements', () => {
  assert.equal(canSavePersona(0, 0), true);
  assert.equal(canSavePersona(1, 0), false);
  assert.equal(canSavePersona(1, 1), true);
  assert.equal(canSavePersona(2, 1), false);
  for (const value of [-1, 0.5, NaN, Infinity]) assert.equal(canSavePersona(1, value), false);
});

test('concurrent creation commits only within capacity; edits and deletions do not consume slots', async () => {
  const first = persona('first');
  const second = persona('second');
  assert.deepEqual(await Promise.all([savePersonaWithinSlots(first), savePersonaWithinSlots(second)]), [true, false]);
  assert.equal(await savePersonaWithinSlots({ ...first, personality: 'updated', created_at: 'later' }), true);
  assert.deepEqual(await loadLocalPersonas(), [{ ...first, personality: 'updated' }]);

  await updateProductState({ purchasedFrames: 1 });
  assert.equal(await savePersonaWithinSlots(second), true);
  assert.equal(await savePersonaWithinSlots(persona('third')), false);
  await deleteLocalPersona(first.id);
  assert.equal(await savePersonaWithinSlots(persona('third')), true);
});

test('stub purchase is idempotent and restoration rebuilds the entitlement snapshot', async () => {
  const provider = createStubPurchaseProvider();
  const service = createPurchaseService(provider);
  const [item] = await service.getProducts();
  assert.equal(await service.restore(), 0);
  assert.deepEqual(await Promise.all([service.purchase(item.id), service.purchase(item.id), service.refresh()]), [1, 1, 1]);
  assert.equal((await loadProductState()).purchasedFrames, 1);
  await updateProductState({ purchasedFrames: 0 });
  assert.equal(await createPurchaseService(createStubPurchaseProvider()).restore(), 1);
  assert.equal((await loadProductState()).purchasedFrames, 1);
});

test('purchase and restoration failures preserve the last confirmed entitlement', async () => {
  await updateProductState({ purchasedFrames: 1 });
  const service = createPurchaseService(createStubPurchaseProvider(['purchase', 'restore']));
  const [item] = await service.getProducts();
  await assert.rejects(service.purchase(item.id));
  await assert.rejects(service.restore());
  assert.equal((await loadProductState()).purchasedFrames, 1);
});

test('adult access uses month precision and requires current draft terms', () => {
  const at = new Date(2026, 11, 8);
  assert.equal(ageOf('２００８－１２', at), 18);
  assert.equal(ageOf('2009-01', at), 17);
  for (const invalid of ['2027-01', '2026-13', '0000-01', 'not a month']) {
    assert.equal(ageOf(invalid, at), undefined);
  }
  const adult = { birthYearMonth: '1990-01', agreedAt: at.toISOString(), termsVersion: DRAFT_TERMS_VERSION };
  assert.equal(canStartUsingApp(adult, at), true);
  assert.equal(canStartUsingApp({ ...adult, termsVersion: undefined }, at), false);
  assert.equal(canStartUsingApp({ ...adult, birthYearMonth: '2009-01' }, at), false);
});

test('material consent is separate from chat consent', async () => {
  const state = await updateProductState({ aiConsent: { 'codex-cli': true } });
  assert.deepEqual(missingMaterialConsent(state), ['codex-cli']);
  const consented = { ...state, materialConsent: { 'codex-cli': true } };
  assert.deepEqual(missingMaterialConsent(consented), []);
});

test('product state saved by older builds with a retired provider still loads', async () => {
  await storage.setItem('oshi.productState', JSON.stringify({
    aiConsent: { 'codex-cli': true, 'claude-code-cli': true },
    providerEnabled: { 'codex-cli': true, 'claude-code-cli': false },
    blockedPersonaIds: ['blocked'], purchasedFrames: 2,
  }));
  const state = await loadProductState();
  assert.equal(state.aiConsent['codex-cli'], true);
  assert.deepEqual(state.blockedPersonaIds, ['blocked']);
});

test('message reports retain their target locally even if future delivery fails', async () => {
  const report = {
    id: 'report', personaId: 'persona', meetingId: 'chat', messageId: 'reply',
    category: '不適切な内容', detail: '', created_at: 'today',
  };
  let delivered;
  await submitReport(report, {
    async enqueue(record) {
      delivered = record;
      assert.deepEqual(await loadReports(), [record]);
      throw new Error('offline');
    },
  });
  assert.deepEqual(delivered, report);
  assert.deepEqual(await loadReports(), [report]);
});
