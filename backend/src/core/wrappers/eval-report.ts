export interface EvalPhase5Score {
  id: string;
  scorerProvider: string;
  scorerModels: string[];
  score: number;
  rawHeader: string;
  fidelityPath: string;
}

const candidates = [
  ['baseline', 'Baseline'],
  ['claude-lead-single', 'Claude-lead single'],
  ['codex-leg', 'Codex-leg'],
  ['dual', 'Dual'],
] as const;

function providerLabel(score: EvalPhase5Score | undefined, provider: string): string {
  if (!score) return '—';
  const model = score.scorerModels.length > 0 ? `（${score.scorerModels.join(', ')}）` : '';
  return `${score.score}/100 ${provider}${model}`;
}

function fidelityCell(score: EvalPhase5Score | undefined): string {
  return score?.fidelityPath ?? '—';
}

/** Render the two Phase 5 sections without disturbing the rest of EVAL. */
export function renderPhase5Sections(scores: EvalPhase5Score[], grounding: Map<string, string> = new Map()): { measurement: string; rawHeaders: string } {
  const byCandidate = new Map<string, Map<string, EvalPhase5Score>>();
  for (const score of scores) {
    const providerScores = byCandidate.get(score.id) ?? new Map<string, EvalPhase5Score>();
    providerScores.set(score.scorerProvider, score);
    byCandidate.set(score.id, providerScores);
  }
  const row = (id: string, label: string) => {
    const providerScores = byCandidate.get(id);
    const codex = providerScores?.get('codex');
    const claude = providerScores?.get('claude');
    return `| ${label} | ${providerLabel(codex, 'Codex')} | ${providerLabel(claude, 'Claude')} | ${grounding.get(id) ?? '—'} | ${fidelityCell(codex)} | ${fidelityCell(claude)} |`;
  };
  const measurement = [
    '## Phase 5 测量结果', '',
    '| 输出 | 女娲总分（Codex 评分） | 女娲总分（Claude 评分） | Grounding rate | 验证记录（Codex） | 验证记录（Claude） |',
    '|---|---:|---:|---:|---|---|',
    ...candidates.map(([id, label]) => row(id, label)),
  ].join('\n');
  const rawHeaders = [
    '## 原始评分表头', '',
    '下列为报告中解析到的独立、单行总分表头（保留原文，便于审计解析来源）。评分栏内同时记录评分 provider 和实际模型；无 re-score 时显示 `—`。', '',
    ...candidates.flatMap(([id, label]) => ['codex', 'claude'].map(provider => {
      const score = byCandidate.get(id)?.get(provider);
      const model = score && score.scorerModels.length > 0 ? `（${score.scorerModels.join(', ')}）` : '';
      return `- ${label}（${provider === 'codex' ? 'Codex' : 'Claude'} 评分${model}）：${score?.rawHeader ?? '—'}`;
    })),
  ].join('\n');
  return { measurement, rawHeaders };
}

function replaceSection(markdown: string, heading: string, nextHeading: string, replacement: string): string {
  const start = markdown.indexOf(heading);
  if (start < 0) return markdown;
  const end = markdown.indexOf(nextHeading, start + heading.length);
  if (end < 0) return `${markdown.slice(0, start)}${replacement}\n`;
  return `${markdown.slice(0, start)}${replacement}\n\n${markdown.slice(end)}`;
}

/** Update only Phase 5 EVAL sections, preserving review, grounding, and audit notes. */
export function updateEvaluationPhase5(markdown: string, scores: EvalPhase5Score[], grounding: Map<string, string> = new Map()): string {
  const { measurement, rawHeaders } = renderPhase5Sections(scores, grounding);
  return replaceSection(
    replaceSection(markdown, '## Phase 5 测量结果', '## 原始评分表头', measurement),
    '## 原始评分表头', '## 增量测试、边界测试与任务测试', rawHeaders,
  );
}

export function trailingSupervisorSection(markdown: string): string {
  const match = /^## 監督向け.*$/mu.exec(markdown);
  return match ? markdown.slice(match.index).trimEnd() : '';
}
