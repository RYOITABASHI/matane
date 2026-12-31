import type { ColorValue } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';

export type TabIconName = 'friends' | 'talks' | 'settings';

/** Outline tab icons on a 24-unit grid, filled when the tab is focused. */
export function TabIcon({ name, color, focused, background, size = 26 }: {
  name: TabIconName; color: ColorValue; focused: boolean;
  /** The tab bar colour, used for the hole in a filled gear. */
  background: string;
  size?: number;
}) {
  const fill = focused ? color : 'none';
  const stroke = { stroke: color, strokeWidth: 1.8, strokeLinejoin: 'round' as const, strokeLinecap: 'round' as const };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessibilityElementsHidden importantForAccessibility="no">
      {name === 'friends' && <>
        <Circle cx={12} cy={8} r={4} fill={fill} {...stroke} />
        <Path d="M4 20.5c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5z" fill={fill} {...stroke} />
      </>}
      {name === 'talks' && (
        <Path d="M12 3.5c-4.97 0-9 3.3-9 7.4 0 2.4 1.4 4.5 3.5 5.9L5.8 20.5l4.3-2.3c.6.1 1.3.2 1.9.2 4.97 0 9-3.3 9-7.5s-4.03-7.4-9-7.4z"
          fill={fill} {...stroke} />
      )}
      {name === 'settings' && <>
        <Path
          d="M10.3 3h3.4l.5 2.4 1.7 1 2.3-.8 1.7 2.9-1.8 1.6v2l1.8 1.6-1.7 2.9-2.3-.8-1.7 1-.5 2.4h-3.4l-.5-2.4-1.7-1-2.3.8-1.7-2.9 1.8-1.6v-2L3.4 8.5l1.7-2.9 2.3.8 1.7-1z"
          fill={fill} {...stroke} />
        <Circle cx={12} cy={12} r={2.8} fill={focused ? background : 'none'} {...stroke} />
      </>}
    </Svg>
  );
}
