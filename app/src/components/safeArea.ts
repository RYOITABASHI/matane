/** Adds the device's top safe-area inset to a screen's existing top padding. */
export function topInsetPadding(insetTop: number, basePadding: number): number {
  return Math.max(0, insetTop) + basePadding;
}
