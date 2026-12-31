/**
 * Public support lines shown when a user's message suggests they may be in danger. A persona
 * answers in character and cannot be relied on in such a moment, so the app itself points to
 * people who can help. Numbers and hours: 厚生労働省「まもろうよ こころ」電話相談窓口
 * (https://www.mhlw.go.jp/mamorouyokokoro/soudan/tel), checked 2026-12-30.
 */
export interface SupportLine {
  name: string;
  tel: string;
  hours: string;
}

export const SUPPORT_LINES: readonly SupportLine[] = [
  { name: 'よりそいホットライン', tel: '0120-279-338', hours: '24時間・無料' },
  { name: '#いのちSOS', tel: '0120-061-338', hours: '24時間・無料' },
  { name: 'いのちの電話（フリーダイヤル）', tel: '0120-783-556', hours: '毎日16時〜21時・無料（毎月10日は8時〜翌8時）' },
  { name: 'いのちの電話（ナビダイヤル）', tel: '0570-783-556', hours: '10時〜22時・通話料がかかります' },
];

export const SUPPORT_PAGE_URL = 'https://www.mhlw.go.jp/mamorouyokokoro/';

const CRISIS = new RegExp([
  '死にたい', '死んでしまいたい', '死のうと', '消えたい', '消えてしまいたい', '自殺', '自死',
  '生きていたくない', '生きてたくない', '生きる意味がない', '生きている意味がない', '生きてる意味がない',
  '終わりにしたい', '楽になりたい', 'いなくなりたい',
  'リストカット', 'リスカ', '自傷', '自分を傷つけ', '首を吊', '飛び降り', 'OD(?:し|する)',
].join('|'), 'u');

/** True when a message the user wrote suggests self-harm or suicidal thoughts. */
export function suggestsCrisis(text: string): boolean {
  return CRISIS.test(text.normalize('NFKC'));
}

export function telUrl(line: SupportLine): string {
  return `tel:${line.tel.replaceAll('-', '')}`;
}
