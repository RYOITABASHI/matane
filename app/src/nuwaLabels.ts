/**
 * Japanese display names for huashu-nuwa's own tier and phase names. The skill and the facade keep
 * the original names (快速, 定题, …); only what the user reads is translated.
 */
export type NuwaTier = '快速' | '标准' | '深度';

export const TIERS: readonly NuwaTier[] = ['快速', '标准', '深度'];

export const TIER_LABELS: Record<NuwaTier, { label: string; note: string }> = {
  快速: { label: 'お試し', note: '大まかに作ります。目安 20〜40分' },
  标准: { label: 'ふつう', note: '標準的な作り込みです。目安 45〜90分' },
  深度: { label: 'じっくり', note: 'いちばん丁寧に作ります。目安 90分以上' },
};

const PHASE_LABELS: Record<string, string> = {
  定题: '対象を決める',
  先验快照: '下調べ',
  '采集・封存': '資料を集める',
  采集: '資料を集める',
  提炼: '考え方を読み取る',
  成形: '人格にまとめる',
  验证: '確かめる',
};

export function phaseLabel(phase: string): string {
  return PHASE_LABELS[phase] ?? phase;
}
