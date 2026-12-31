import { Tabs } from 'expo-router';
import { TabIcon } from '../../components/TabIcon';
import { useTheme } from '../../components/styles';

/** The three home tabs: people, conversations, settings. No unread counts or badges. */
export default function TabLayout() {
  const { colors } = useTheme();
  return (
    <Tabs screenOptions={{
      tabBarActiveTintColor: colors.accentText,
      tabBarInactiveTintColor: colors.muted,
      tabBarStyle: { backgroundColor: colors.header, borderTopColor: colors.border },
      tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
      headerTintColor: colors.ink,
      headerStyle: { backgroundColor: colors.header },
      headerShadowVisible: false,
      sceneStyle: { backgroundColor: colors.page },
    }}>
      {/* The friends and talks screens draw their own thin top bars. */}
      <Tabs.Screen name="index" options={{
        title: '友だち', headerShown: false,
        tabBarIcon: ({ color, focused }) => <TabIcon name="friends" color={color} focused={focused} background={colors.header} />,
      }} />
      <Tabs.Screen name="talks" options={{
        title: 'トーク', headerShown: false,
        tabBarIcon: ({ color, focused }) => <TabIcon name="talks" color={color} focused={focused} background={colors.header} />,
      }} />
      <Tabs.Screen name="settings" options={{
        title: '設定',
        tabBarIcon: ({ color, focused }) => <TabIcon name="settings" color={color} focused={focused} background={colors.header} />,
      }} />
    </Tabs>
  );
}
