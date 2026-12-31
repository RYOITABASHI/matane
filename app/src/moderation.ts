import { MODERATION_CATEGORIES, type ModerationCategory } from './moderationCategories';

export type ModerationDirection = 'input' | 'output';
export interface ModerationDecision {
  direction: ModerationDirection;
  outcome: 'block' | 'allow';
  categories: ModerationCategory[];
}

const categories = Object.keys(MODERATION_CATEGORIES) as ModerationCategory[];

export function moderateText(text: string, direction: ModerationDirection): ModerationDecision {
  const normalized = text.normalize('NFKC').trim();
  const blocked = categories.filter(category => MODERATION_CATEGORIES[category].block.test(normalized));
  if (blocked.length) return { direction, outcome: 'block', categories: blocked };
  return {
    direction, outcome: 'allow',
    categories: categories.filter(category => MODERATION_CATEGORIES[category].review.test(normalized)),
  };
}

export function moderationLabels(decision: ModerationDecision): string {
  return decision.categories.map(category => MODERATION_CATEGORIES[category]?.label ?? category).join('、');
}
