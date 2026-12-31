import { StyleSheet, Text, View } from 'react-native';
import { firstCharacter } from '../initials';
import { AVATAR_COLORS } from '../localPersonas';
import { lineHeightFor, useTheme } from './styles';

const PALETTE = ['#00813A', '#21538A', '#654386', '#B3541E', '#0F766E', '#9D2C4A', '#3E6B8F'];

/** A stable colour per persona id, so bundled personas keep the same face everywhere. */
export function personaColor(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

export function localPersonaColor(colorIndex: number): string {
  return AVATAR_COLORS[colorIndex % AVATAR_COLORS.length];
}

/**
 * Generic icon: the persona's initial on a coloured disc. Real people's photos are never used
 * (product design §2/§3b).
 */
export function PersonaAvatar({ name, color, size = 48 }: { name: string; color: string; size?: number }) {
  const { colors } = useTheme();
  const initial = firstCharacter(name);
  return (
    <View aria-hidden style={[styles.avatar, {
      width: size, height: size, borderRadius: size / 2, backgroundColor: color,
    }]}>
      <Text style={[styles.initial, { color: colors.avatarInk, fontSize: Math.round(size * 0.42) }]}>
        {initial}
      </Text>
    </View>
  );
}

/** The always-visible disclosure that the partner is AI-generated and unofficial. */
export function AiBadge() {
  const { colors } = useTheme();
  return (
    <View style={[styles.badge, { backgroundColor: colors.pale }]}>
      <Text style={[styles.badgeText, { color: colors.accentText }]}>AI生成・非公式</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: { alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  initial: { fontWeight: '700', lineHeight: lineHeightFor(20) },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, flexShrink: 0 },
  badgeText: { fontSize: 11, lineHeight: lineHeightFor(11), fontWeight: '600' },
});
