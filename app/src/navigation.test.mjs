import assert from 'node:assert/strict';
import test from 'node:test';
import { navigation, setNavigationReady, setNavigationRouter } from './navigation.ts';

test('navigation queues calls until the root navigation state is ready', () => {
  const calls = [];
  setNavigationReady(false);
  setNavigationRouter({
    push: target => calls.push(['push', target]),
    replace: target => calls.push(['replace', target]),
    back: () => calls.push(['back']),
    dismissTo: target => calls.push(['dismissTo', target]),
    canGoBack: () => true,
  });

  navigation.push('/settings');
  assert.deepEqual(calls, []);

  setNavigationReady(true);
  assert.deepEqual(calls, [['push', '/settings']]);
});

test('navigation calls immediately after readiness', () => {
  const calls = [];
  setNavigationReady(true);
  setNavigationRouter({
    push: target => calls.push(['push', target]),
    replace: target => calls.push(['replace', target]),
    back: () => calls.push(['back']),
    dismissTo: target => calls.push(['dismissTo', target]),
    canGoBack: () => true,
  });

  navigation.replace('/');
  assert.deepEqual(calls, [['replace', '/']]);
  setNavigationReady(false);
});

test('an unavailable ready-path router call is re-queued without throwing', () => {
  const calls = [];
  let attempts = 0;
  setNavigationReady(false);
  setNavigationRouter({
    push: target => calls.push(['push', target]),
    replace: target => {
      attempts += 1;
      if (attempts === 1) throw new Error('The imperative router is unavailable before the first render has finished');
      calls.push(['replace', target]);
    },
    back: () => calls.push(['back']),
    dismissTo: target => calls.push(['dismissTo', target]),
    canGoBack: () => true,
  });

  setNavigationReady(true);
  assert.doesNotThrow(() => navigation.replace('/'));
  assert.equal(attempts, 1);
  assert.deepEqual(calls, []);

  setNavigationReady(true);
  assert.equal(attempts, 2);
  assert.deepEqual(calls, [['replace', '/']]);
  setNavigationReady(false);
});

test('a successful onboarding save does not become a save error when navigation is unavailable', async () => {
  let saved = false;
  let saveError = false;
  setNavigationReady(true);
  setNavigationRouter({
    push: () => undefined,
    replace: () => { throw new Error('The imperative router is unavailable before the first render has finished'); },
    back: () => undefined,
    dismissTo: () => undefined,
    canGoBack: () => true,
  });

  await Promise.resolve().then(() => { saved = true; });
  try {
    navigation.replace('/');
  } catch {
    saveError = true;
  }
  assert.equal(saved, true);
  assert.equal(saveError, false);
  setNavigationReady(false);
});
