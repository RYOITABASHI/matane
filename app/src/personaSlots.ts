export const FREE_FRAMES = 1;

export function additionalFrames(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function canSavePersona(savedCount: number, purchasedFrames: number): boolean {
  return savedCount < FREE_FRAMES + additionalFrames(purchasedFrames);
}
