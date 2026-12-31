import { describe, expect, it } from 'vitest';
import { renderPhase5Sections, updateEvaluationPhase5 } from '../../src/core/wrappers/index.js';

describe('Phase 5 EVAL rendering', () => {
  it('keeps original and re-score evidence side by side while preserving later EVAL sections', () => {
    const scores = [
      { id: 'baseline', scorerProvider: 'codex', scorerModels: ['gpt-5-codex'], score: 71, rawHeader: '**总分：71/100 · 等级B**', fidelityPath: 'wrapper-eval/phase5-evaluation/baseline/FIDELITY.md' },
      { id: 'baseline', scorerProvider: 'claude', scorerModels: ['claude-sonnet-4'], score: 74, rawHeader: '**总分：74/100 · 等级B**', fidelityPath: 'wrapper-eval/phase5-evaluation/baseline.rescore-claude/FIDELITY.md' },
    ];
    const sections = renderPhase5Sections(scores, new Map([['baseline', '0.900']]));
    const existing = [
      '# 保真度评分卡', '', sections.measurement, '', sections.rawHeaders, '',
      '## 增量测试、边界测试与任务测试', '', 'holdout evidence', '',
      '## 相对 baseline 的复现审查', '', 'comparison review', '',
      '## 引语可追溯性', '', 'grounding detail', '',
      '## 監督向け operator audit', '', 'do not drop this note', '',
    ].join('\n');
    const updated = updateEvaluationPhase5(existing, scores);
    expect(updated).toContain('女娲总分（Codex 评分）');
    expect(updated).toContain('女娲总分（Claude 评分）');
    expect(updated).toContain('gpt-5-codex');
    expect(updated).toContain('claude-sonnet-4');
    expect(updated).toContain('baseline.rescore-claude/FIDELITY.md');
    expect(updated).toContain('**总分：71/100 · 等级B**');
    expect(updated).toContain('**总分：74/100 · 等级B**');
    expect(updated).toContain('comparison review');
    expect(updated).toContain('grounding detail');
    expect(updated).toContain('## 監督向け operator audit\n\ndo not drop this note');
  });
});
