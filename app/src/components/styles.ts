import { StyleSheet, useColorScheme } from 'react-native';

/** Provisional app identity colour, shared by the icon and identity surfaces. */
export const appBrandColor = '#6D28D9';

/*
 * One colour system in light and dark. The layout borrows a messenger's structure (tabs, talk list,
 * bubbles), but the colours are the app's own purple (the icon's), not a messenger's green: accent fills
 * carry white text at 7:1 or more, and own bubbles are pale lavender with dark text.
 */
const lineLight = {
  page: '#FFFFFF',
  surface: '#FFFFFF',
  header: '#FFFFFF',
  listSurface: '#FFFFFF',
  ink: '#111111',
  muted: '#6B6B6B',
  border: '#E3E3E3',
  accent: '#6D28D9',
  accentText: '#6D28D9',
  onAccent: '#FFFFFF',
  pale: '#EDE7FB',
  pressed: '#F0F0F0',
  system: '#EFEFEF',
  /** Initials on the saturated seat-avatar fills. */
  avatarInk: '#FFFFFF',
  amber: '#744B14',
  amberBackground: '#FFF1D5',
  red: '#902F39',
  redBackground: '#FBE5E8',
  blue: '#21538A',
  violet: '#654386',
  // Chat surfaces
  chatBg: '#F4F2F8',
  /** Other speakers' bubbles (line) and the bubble text colour on them. */
  bubble: '#FFFFFF',
  bubbleInk: '#111111',
  /** The user's own bubbles: pale lavender with dark text. */
  ownBubble: '#E4D9FF',
  ownInk: '#1E1033',
  /** Small out-of-bubble metadata: time and speaker names. */
  meta: '#555F6E',
  /** Centered round / date pill. */
  pill: '#E6E6E6',
  pillInk: '#3A3A3A',
  /** Composer bar and its input field. */
  composerBar: '#FFFFFF',
  inputBg: '#F1F1F1',
  announce: '#F3F5F8',
  announceIcon: '#2F7CF6',
  mention: '#1D5FD1',
  mentionBackground: '#E1EBFB',
  rail: '#DCDCDC',
};

const lineDark: typeof lineLight = {
  page: '#121212',
  surface: '#232323',
  header: '#121212',
  listSurface: '#121212',
  ink: '#EDEDED',
  muted: '#9B9B9B',
  border: '#2A2A2A',
  accent: '#6D28D9',
  accentText: '#B79CFF',
  onAccent: '#FFFFFF',
  pale: '#2B2240',
  pressed: '#1E1E1E',
  system: '#222222',
  avatarInk: '#FFFFFF',
  amber: '#FFD392',
  amberBackground: '#40301B',
  red: '#FFADB5',
  redBackground: '#44262B',
  blue: '#9CC9FF',
  violet: '#D7BAF7',
  chatBg: '#1A1820',
  bubble: '#2E2E2E',
  bubbleInk: '#FFFFFF',
  ownBubble: '#E4D9FF',
  ownInk: '#1E1033',
  meta: '#8E8E8E',
  pill: '#262626',
  pillInk: '#E6E6E6',
  composerBar: '#121212',
  inputBg: '#2A2A2A',
  announce: '#2B323C',
  announceIcon: '#4C8DF6',
  mention: '#7FA8FF',
  mentionBackground: '#24324A',
  rail: '#333333',
};


export type ThemeColors = typeof lineLight;

/**
 * Line height for a font size. CJK fallback fonts (Noto Sans CJK) need about 1.45em of
 * ascent + descent; a lineHeight below that clips glyphs vertically on Android. Proportional,
 * so it scales with the system font size instead of fixing a pixel height.
 */
export function lineHeightFor(fontSize: number): number {
  return Math.ceil(fontSize * 1.5);
}

/** Line height for chat bubble bodies: the 1.5 floor that keeps CJK glyphs from clipping. */
export function bodyLineHeightFor(fontSize: number): number {
  return lineHeightFor(fontSize);
}

function makeUi(colors: ThemeColors) {
  return StyleSheet.create({
    body: { fontSize: 15, lineHeight: lineHeightFor(15), color: colors.ink },
    muted: { fontSize: 13, lineHeight: lineHeightFor(13), color: colors.muted },
    title: { fontSize: 18, fontWeight: '700', color: colors.ink },
    label: { fontSize: 14, fontWeight: '700', color: colors.ink },
    card: { backgroundColor: colors.surface, borderRadius: 14, padding: 12, gap: 8 },
    systemCard: { width: '94%', maxWidth: 600, alignSelf: 'center' },
    chip: {
      overflow: 'hidden', borderRadius: 12, backgroundColor: colors.pale, color: colors.ink,
      fontSize: 12, lineHeight: lineHeightFor(12), paddingHorizontal: 8, paddingVertical: 2,
    },
    warning: { backgroundColor: colors.amberBackground, color: colors.amber },
    danger: { backgroundColor: colors.redBackground, color: colors.red },
    wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    button: {
      justifyContent: 'center', alignItems: 'center', minHeight: 44, paddingHorizontal: 12,
      paddingVertical: 8, borderRadius: 10, backgroundColor: colors.pale,
    },
    input: {
      minHeight: 46, borderWidth: 1, borderColor: colors.border, borderRadius: 8,
      paddingHorizontal: 12, fontSize: 16, color: colors.ink, backgroundColor: colors.surface,
    },
    // A button label spans the button's full width, so a label that renders a hair wider than it
    // measured still fits on its line instead of wrapping its last glyph out of view.
    buttonText: { alignSelf: 'stretch', textAlign: 'center' },
    disabled: { opacity: 0.55 },
    primary: { backgroundColor: colors.accent },
    primaryText: { color: colors.onAccent, fontWeight: '700' },
  });
}

function makeTheme(colors: ThemeColors) {
  return { colors, ui: makeUi(colors) };
}

const themes = { light: makeTheme(lineLight), dark: makeTheme(lineDark) } as const;

/** The active theme in the system colour scheme. */
export function useTheme() {
  return themes[useColorScheme() === 'dark' ? 'dark' : 'light'];
}

export function useThemeColors() {
  return useTheme().colors;
}

export function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
}
