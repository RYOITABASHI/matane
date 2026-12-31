import { router, Stack, useRootNavigationState } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, AppState } from 'react-native';
import { useEffect, useState } from 'react';
import { initializeInternalHost } from '../../modules/council-host';
import { useThemeColors } from '../components/styles';
import { canStartUsingApp, loadProductState, subscribeProductAccess } from '../product';
import { setNavigationReady, setNavigationRouter } from '../navigation';

export default function RootLayout() {
  const colors = useThemeColors();
  const rootNavigationState = useRootNavigationState();
  const [allowed, setAllowed] = useState<boolean>();
  setNavigationRouter(router);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void loadProductState().then(state => {
        if (active) setAllowed(canStartUsingApp(state.onboarding));
      });
    };
    const unsubscribe = subscribeProductAccess(refresh);
    refresh();
    return () => { active = false; unsubscribe(); };
  }, []);
  useEffect(() => {
    const signalReadiness = () => setNavigationReady(Boolean(rootNavigationState?.key));
    signalReadiness();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') signalReadiness();
    });
    return () => subscription.remove();
  }, [rootNavigationState?.key]);
  useEffect(() => { void initializeInternalHost(); }, []);
  if (allowed === undefined) return <ActivityIndicator accessibilityLabel="読み込み中" />;
  return (
    <>
      <StatusBar style="auto" />
      <Stack screenOptions={{
        title: '友だち',
        headerTintColor: colors.ink,
        headerStyle: { backgroundColor: colors.header },
        headerShadowVisible: false,
        contentStyle: { backgroundColor: colors.page },
      }}>
        <Stack.Protected guard={!allowed}>
          <Stack.Screen name="onboarding" options={{ title: 'はじめに', headerShown: false }} />
        </Stack.Protected>
        <Stack.Protected guard={allowed}>
          {/* Home tabs (friends, talks, settings); the chat screens draw their own thin headers. */}
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="friend" options={{ title: 'トーク', headerShown: false }} />
          <Stack.Screen name="group" options={{ title: 'グループ', headerShown: false }} />
          <Stack.Screen name="group-create" options={{ title: 'グループを作る' }} />
          <Stack.Screen name="persona" options={{ title: 'プロフィール' }} />
          <Stack.Screen name="create" options={{ title: '人物を迎える' }} />
          <Stack.Screen name="paywall" options={{ title: '作成枠' }} />
        </Stack.Protected>
      </Stack>
    </>
  );
}
