const JOINERS = /^[\u200D\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}\u20E3]$/u;

/**
 * The first visible character of a name, keeping an emoji whole: skin tones, variation selectors,
 * keycaps, tag sequences and ZWJ sequences (👩‍💻) stay with their base, and a flag's two regional
 * indicators stay together.
 */
export function firstCharacter(name: string): string {
  const points = [...name.trim()];
  if (!points.length) return '?';
  let end = 1;
  const regional = (point?: string) => !!point && /^[\u{1F1E6}-\u{1F1FF}]$/u.test(point);
  if (regional(points[0]) && regional(points[1])) end = 2;
  while (end < points.length) {
    if (JOINERS.test(points[end]!)) {
      end += points[end] === '\u200D' && end + 1 < points.length ? 2 : 1;
    } else break;
  }
  return points.slice(0, end).join('');
}
