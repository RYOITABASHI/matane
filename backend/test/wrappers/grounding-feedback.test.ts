import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appendFeedback,
  correctionDir,
  deletePersonaCorrectionData,
  extractQuotes,
  groundQuotes,
  normalizeQuote,
  quoteLanguage,
  renderGroundingAttribution,
  renderCorrectionSources,
  renderFeedbackSources,
  saveCorrectionData,
} from '../../src/core/wrappers/index.js';

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'nuwa-grounding-'));
}

describe('quote grounding', () => {
  it('normalizes width and whitespace and extracts multiline quotation forms', () => {
    const markdown = [
      '「ＡＢＣ',
      'ＤＥＦＧ」',
      '> quoted block',
      '> spans two lines',
      '"short"',
      '＂full width ascii quote quotation＂',
    ].join('\n');
    expect(normalizeQuote('ＡＢ\n Ｃ')).toBe('AB C');
    const quotes = extractQuotes(markdown, 'SKILL.md', 6);
    expect(quotes.map((item) => item.quote)).toEqual([
      'ＡＢＣ\nＤＥＦＧ',
      'quoted block\nspans two lines',
      'full width ascii quote quotation',
    ]);
    expect(quotes.every((item) => item.quote !== 'short')).toBe(true);
  });

  it('grounds line-break and full-width material, classifies near matches at the configured threshold', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    await mkdir(join(outDir, 'references'), { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(outDir, 'SKILL.md'), [
      '「ＡＢＣＤ',
      'ＥＦＧ」',
      '「The careful observer notices patterns」',
      '「Nothing in the material says this」',
    ].join('\n'));
    await writeFile(join(sourcesDir, 'material.md'), [
      'ABCD',
      'EFG',
      'The careful observer notices pattrns.',
    ].join('\n'));
    const report = await groundQuotes({
      outDir,
      sourcesDir,
      minLength: 6,
      threshold: 0.90,
    });
    expect(report.grounded).toBe(1);
    expect(report.nearMatch).toBe(1);
    expect(report.ungrounded).toBe(1);
    expect(report.findings[0].sourceLine).toBe(1);
    expect(report.findings[1].score).toBeGreaterThanOrEqual(0.90);
    expect(await readFile(join(outDir, 'QUOTE-GROUNDING.json'), 'utf8')).toContain('near-match');
    await rm(root, { recursive: true, force: true });
  });

  it('does not call a below-threshold fuzzy candidate a near match', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(outDir, 'SKILL.md'), '「A persona notices the hidden structure beneath events」');
    await writeFile(join(sourcesDir, 'material.md'), 'A person ignores visible details entirely.');
    const report = await groundQuotes({ outDir, sourcesDir, minLength: 8, threshold: 0.90 });
    expect(report.findings[0].status).toBe('not-found');
    expect(report.findings[0].score).toBeLessThan(0.90);
    await rm(root, { recursive: true, force: true });
  });

  it('finds casebook and voice at the root when references are absent, and reports their scope', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(outDir, 'SKILL.md'), '「Skill source quotation」');
    await writeFile(join(outDir, 'casebook.md'), '「Casebook source quotation」');
    await writeFile(join(outDir, 'voice.md'), '「Voice source quotation」');
    await writeFile(join(sourcesDir, 'material.md'), 'Skill source quotation\nCasebook source quotation\nVoice source quotation');
    const report = await groundQuotes({ outDir, sourcesDir, minLength: 8 });
    expect(report.filesChecked.map(item => [item.file, item.artifactPath, item.location])).toEqual([
      ['SKILL.md', 'SKILL.md', 'root'],
      ['casebook.md', 'casebook.md', 'root'],
      ['voice.md', 'voice.md', 'root'],
    ]);
    expect(report.grounded).toBe(3);
    await mkdir(join(outDir, 'references'), { recursive: true });
    await writeFile(join(outDir, 'references', 'casebook.md'), '「Referenced casebook quotation」');
    await writeFile(join(sourcesDir, 'referenced.md'), 'Referenced casebook quotation');
    const referenced = await groundQuotes({ outDir, sourcesDir, minLength: 8 });
    expect(referenced.filesChecked.find(item => item.file === 'casebook.md')).toMatchObject({
      artifactPath: 'references/casebook.md', location: 'references',
    });
    await rm(root, { recursive: true, force: true });
  });

  it('excludes bundled template spans and strips a block-quote attribution before matching', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    const templateDir = join(root, 'template');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await mkdir(templateDir, { recursive: true });
    await writeFile(join(templateDir, 'skill-template.md'), '这件事我手头没有记录，下面是按我的思路推的');
    await writeFile(join(outDir, 'SKILL.md'), [
      '「这件事我手头没有记录，下面是按我的思路推的」',
      '> 「A documented original quote」——筑波大学访谈',
      '',
      '> 本 Skill 由女娲 · Skill造人术生成',
    ].join('\n'));
    await writeFile(join(sourcesDir, 'material.md'), 'A documented original quote');
    const report = await groundQuotes({ outDir, sourcesDir, templateDir, minLength: 8 });
    expect(report.excluded.map(item => item.reason)).toEqual(['skill-template', 'generator-footer']);
    const attributed = report.findings.find(item => item.quote === 'A documented original quote');
    expect(attributed?.status).toBe('exact');
    await rm(root, { recursive: true, force: true });
  });

  it('excludes only rendered Nuwa instructions, title-only spans, and labelled working notes', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    const templateDir = join(root, 'template');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await mkdir(templateDir, { recursive: true });
    await writeFile(join(templateDir, 'skill-template.md'), '不说「[person]可能会认为」。');
    await writeFile(join(outDir, 'SKILL.md'), [
      '「Ada可能会认为」',
      '「Adaならこう考えるだろう」',
      '「この件は手元に記録がないので、以下は僕の筋で引いた推測（推断）だ」',
      '「僕の情報は2026年12月で止まっている」',
      '「スーパーマリオブラザーズ」',
      '『未収録プロダクト』',
      '- **他者の評価**：「映画的演出をゲームに持ち込んだテーマ先行の作家」',
      '「これは人の発言として採点する文章です」',
      '> 说明：这是工作用释义，不是人物原话。',
      '',
      '> Note: this is an editorial working note, not a quotation.',
    ].join('\n'));
    await writeFile(join(sourcesDir, 'material.md'), '作品名は『スーパーマリオブラザーズ』。');
    const report = await groundQuotes({ outDir, sourcesDir, templateDir, targetName: 'Ada', minLength: 8 });
    expect(report.excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({ quote: 'Ada可能会认为', reason: 'skill-template' }),
      expect.objectContaining({ quote: 'Adaならこう考えるだろう', reason: 'skill-template' }),
      expect.objectContaining({ quote: 'この件は手元に記録がないので、以下は僕の筋で引いた推測（推断）だ', reason: 'skill-template' }),
      expect.objectContaining({ quote: '僕の情報は2026年12月で止まっている', reason: 'skill-template' }),
      expect.objectContaining({ quote: 'スーパーマリオブラザーズ', reason: 'title' }),
      expect.objectContaining({ quote: '未収録プロダクト', reason: 'title' }),
      expect.objectContaining({ quote: '映画的演出をゲームに持ち込んだテーマ先行の作家', reason: 'external-characterisation' }),
      expect.objectContaining({ quote: '说明：这是工作用释义，不是人物原话。', reason: 'working-note' }),
      expect.objectContaining({ quote: 'Note: this is an editorial working note, not a quotation.', reason: 'working-note' }),
    ]));
    expect(report.findings).toContainEqual(expect.objectContaining({
      quote: 'これは人の発言として採点する文章です', status: 'not-found',
    }));
    await rm(root, { recursive: true, force: true });
  });

  it('detects Japanese before Chinese, and only marks explicit Simplified/Mandarin cues as Chinese', () => {
    expect(quoteLanguage('大体の発明品は負けている')).toBe('ja');
    expect(quoteLanguage('人间无法区分自然与计算机')).toBe('zh');
    expect(quoteLanguage('自然計算')).toBe('other');
  });

  it('classifies ellipsis abridgements, paraphrases, and absent text deterministically', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(outDir, 'SKILL.md'), [
      '「alpha first…omega last」',
      '「A careful observer notices hidden structures in events」',
      '「completely unrelated planetary weather report」',
    ].join('\n'));
    await writeFile(join(sourcesDir, 'material.md'), [
      'alpha first has a long documented middle section before omega last.',
      'A careful observer sees hidden structures across events.',
    ].join('\n'));
    const report = await groundQuotes({ outDir, sourcesDir, minLength: 8, threshold: 0.90 });
    expect(report.findings.map(item => item.status)).toEqual(['abridged', 'paraphrase', 'not-found']);
    expect(report.findings[1].qGramScore).toBeGreaterThanOrEqual(report.paraphraseFloor);
    expect(report.findings[2].qGramScore).toBeLessThan(report.paraphraseFloor);
    await rm(root, { recursive: true, force: true });
  });

  it('records a nested quotation once at the outer span and classifies translation only across languages', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    const nested = extractQuotes('「外側の引用には『内側の引用』がある文章です」', 'voice.md', 8);
    expect(nested).toHaveLength(1);
    expect(nested[0].nestedQuotes).toEqual(['内側の引用']);
    await writeFile(join(outDir, 'SKILL.md'), [
      '「人间无法区分自然与计算机」',
      '「自然と計算機を区別できない時代」',
    ].join('\n'));
    await writeFile(join(sourcesDir, 'material.md'), '自然と計算機を区別できない時代に至りつつある。');
    const report = await groundQuotes({ outDir, sourcesDir, minLength: 8 });
    expect(report.findings[0].status).toBe('translation');
    expect(report.findings[1].status).toBe('exact');
    await rm(root, { recursive: true, force: true });
  });

  it('grounds the adjacent, attributed, ellipsis, and block-quote regressions by segment', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    const fixture = join(process.cwd(), 'test', 'fixtures', 'quote-grounding');
    await writeFile(join(outDir, 'SKILL.md'), await readFile(join(fixture, 'kaede-candidate.md'), 'utf8'));
    await writeFile(join(sourcesDir, 'kaede-materials.md'), await readFile(join(fixture, 'kaede-materials.md'), 'utf8'));
    const report = await groundQuotes({ outDir, sourcesDir, minLength: 12 });
    expect(report.excluded).toContainEqual(expect.objectContaining({
      quote: '定义—接地—时间轴／反例—可执行动作', reason: 'non-person-structure',
    }));
    expect(report.findings.every(item => ['exact', 'abridged'].includes(item.status))).toBe(true);
    expect(report.findings.some(item => item.status === 'abridged' && item.quote.includes('足音のない時代'))).toBe(true);
    const adjacent = extractQuotes(await readFile(join(fixture, 'kaede-candidate.md'), 'utf8'), 'SKILL.md', 12);
    expect(adjacent.some(item => item.quote === '20世紀は『地図の世紀』でした')).toBe(true);
    expect(adjacent.some(item => item.quote.startsWith('僕にとって『庭』とは'))).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it('excludes attribution-only blockquote lines without attempting to grade empty segments', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    const fixture = join(process.cwd(), 'test', 'fixtures', 'quote-grounding', 'kaede-attribution-only.md');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(outDir, 'SKILL.md'), await readFile(fixture, 'utf8'));
    await writeFile(join(sourcesDir, 'kaede-materials.md'), 'やわらかな機械たち（触れる計算）とは何かを一言で表すと新たな生活観です。機械を人間の道具ではなく、新しい暮らしの景色の一部として捉えられる。');
    const report = await groundQuotes({ outDir, sourcesDir, minLength: 12 });
    expect(report.total).toBe(1);
    expect(report.findings[0]?.status).toBe('exact');
    expect(report.excluded).toContainEqual(expect.objectContaining({
      quote: '—— みなと科学館 取材、2025年8月', reason: 'attribution-only',
    }));
    await rm(root, { recursive: true, force: true });
  });

  it('extracts only marked spans, excluding label lists and both Nuwa footer forms', async () => {
    const root = await temporaryDirectory();
    const outDir = join(root, 'out');
    const sourcesDir = join(root, 'sources');
    const fixture = join(process.cwd(), 'test', 'fixtures', 'quote-grounding');
    await mkdir(outDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(outDir, 'SKILL.md'), await readFile(join(fixture, 'sora-candidate-skill.md'), 'utf8'));
    await writeFile(join(outDir, 'voice.md'), await readFile(join(fixture, 'sora-candidate-voice.md'), 'utf8'));
    await writeFile(join(sourcesDir, 'sora-materials.md'), await readFile(join(fixture, 'sora-materials.md'), 'utf8'));

    const report = await groundQuotes({ outDir, sourcesDir, minLength: 12 });
    expect(report.findings.map(item => item.quote)).toEqual([
      '僕の70％は灯台でできている',
      '自分で道具を手入れすることが大切',
      '工場を辞めたときは52歳。限られた残りの時間、とにかく好きなことをしたかった',
    ]);
    expect(report.findings.every(item => item.status === 'exact')).toBe(true);
    expect(report.findings[0]?.bestMatch).toBe('僕の70％は灯台でできている。');
    expect(report.excluded).toEqual(expect.arrayContaining([
      expect.objectContaining({ quote: '灯り／WAVE／TIDE／SHORE／舟／櫂', reason: 'non-person-structure' }),
      expect.objectContaining({ quote: '本Skill由 女娲 · Skill造人术生成', reason: 'generator-footer' }),
      expect.objectContaining({ quote: '本Skillは [女娲 · Skill造人术](https://github.com/alchaincyf/nuwa-skill) によって生成された', reason: 'generator-footer' }),
    ]));
    await rm(root, { recursive: true, force: true });
  });

  it('renders common-scope attribution with per-class evidence counts', () => {
    const exact = { exact: 1, 'near-match': 0, abridged: 0, paraphrase: 0, translation: 0, 'not-found': 0 };
    const missing = { exact: 0, 'near-match': 0, abridged: 0, paraphrase: 0, translation: 0, 'not-found': 1 };
    const translation = { exact: 0, 'near-match': 0, abridged: 0, paraphrase: 0, translation: 1, 'not-found': 0 };
    const paraphrase = { exact: 0, 'near-match': 0, abridged: 0, paraphrase: 1, translation: 0, 'not-found': 0 };
    const attribution = renderGroundingAttribution([
      {
        id: 'baseline', label: 'Baseline', report: {
          minLength: 12, threshold: 0.86, paraphraseFloor: 0.35, total: 2, grounded: 1, nearMatch: 0, ungrounded: 1, classes: { ...exact, 'not-found': 1 },
          filesChecked: [
            { file: 'SKILL.md', artifactPath: 'SKILL.md', location: 'root', total: 1, grounded: 1, nearMatch: 0, ungrounded: 0, classes: exact },
            { file: 'voice.md', artifactPath: 'voice.md', location: 'root', total: 1, grounded: 0, nearMatch: 0, ungrounded: 1, classes: missing },
          ],
          excluded: [],
          findings: [{ file: 'voice.md', artifactPath: 'voice.md', line: 4, quote: 'missing quote', status: 'not-found', score: 0, widerSource: 'unknown' }],
        },
      },
      {
        id: 'codex-leg', label: 'Codex-leg', report: {
          minLength: 12, threshold: 0.86, paraphraseFloor: 0.35, total: 2, grounded: 0, nearMatch: 0, ungrounded: 2, classes: { ...translation, paraphrase: 1 },
          filesChecked: [
            { file: 'SKILL.md', artifactPath: 'SKILL.md', location: 'root', total: 1, grounded: 0, nearMatch: 0, ungrounded: 1, classes: translation },
            { file: 'casebook.md', artifactPath: 'references/casebook.md', location: 'references', total: 1, grounded: 0, nearMatch: 0, ungrounded: 1, classes: paraphrase },
          ],
          excluded: [{ file: 'SKILL.md', artifactPath: 'SKILL.md', line: 1, quote: 'footer', reason: 'generator-footer' }],
          findings: [
            { file: 'SKILL.md', artifactPath: 'SKILL.md', line: 2, quote: '中文引语', language: 'zh', status: 'translation', score: 0.4, bestMatch: '日本語の原文', widerSource: 'unknown' },
            { file: 'casebook.md', artifactPath: 'references/casebook.md', line: 3, quote: 'paraphrase', language: 'other', status: 'paraphrase', score: 0.4, qGramScore: 0.4, bestMatch: 'paraphrased source', widerSource: 'not-found' },
          ],
        },
      },
    ]);
    expect(attribution).toContain('共通ファイル集合 | exact');
    expect(attribution).toContain('| translation | zh |');
    expect(attribution).toContain('| paraphrase | other |');
    expect(attribution).toContain('holdout は **設計上この入力ではない**');
    expect(attribution).toContain('未発見');
  });
});

describe('feedback and correction history', () => {
  it('renders feedback in append order and fences Markdown-shaped user input safely', async () => {
    const root = await temporaryDirectory();
    const personaDir = join(root, 'persona');
    const sourcesDir = join(root, 'sources');
    await appendFeedback(personaDir, {
      timestamp: '2026-01-02T00:00:00.000Z',
      targetExcerpt: '# First heading',
      comment: 'first ~~ comment\n```attempted fence',
    });
    await appendFeedback(personaDir, {
      timestamp: '2025-01-01T00:00:00.000Z',
      targetExcerpt: '| second |',
      comment: 'second comment',
    });
    const paths = await renderFeedbackSources(personaDir, sourcesDir);
    expect(paths.map((path) => path.split(/[\\/]/u).at(-1))).toEqual([
      'user-feedback-001.md',
      'user-feedback-002.md',
    ]);
    const first = await readFile(paths[0], 'utf8');
    expect(first).toContain('user criticism');
    expect(first).toContain('~~~text');
    expect(first).toContain('# First heading');
    const second = await readFile(paths[1], 'utf8');
    expect(second.indexOf('2025-01-01')).toBeGreaterThan(-1);
    await rm(root, { recursive: true, force: true });
  });

  it('refuses to overwrite non-generated source material', async () => {
    const root = await temporaryDirectory();
    const personaDir = join(root, 'persona');
    const sourcesDir = join(root, 'sources');
    await appendFeedback(personaDir, { targetExcerpt: 'voice', comment: 'less certainty' });
    await mkdir(sourcesDir, { recursive: true });
    await writeFile(join(sourcesDir, 'user-feedback-001.md'), '# User-owned material');
    await expect(renderFeedbackSources(personaDir, sourcesDir)).rejects.toThrow('refusing to overwrite');
    await rm(root, { recursive: true, force: true });
  });

  it('accumulates correction snapshots, renders them locally, and removes them with the persona', async () => {
    const root = await temporaryDirectory();
    const sourcesDir = join(root, 'sources');
    const report = {
      minLength: 12,
      threshold: 0.86,
      total: 1,
      grounded: 0,
      nearMatch: 0,
      ungrounded: 1,
      findings: [],
    };
    await saveCorrectionData(root, 'persona-a', {
      timestamp: '2026-01-01T00:00:00.000Z',
      feedbackJsonl: '{"comment":"first"}\n',
      grounding: report,
      crossDistill: { disagreements: ['voice'] },
    });
    await saveCorrectionData(root, 'persona-a', {
      timestamp: '2026-01-02T00:00:00.000Z',
      grounding: report,
      crossDistill: { disagreements: ['heuristic'] },
    });
    const grounding = await readFile(join(correctionDir(root, 'persona-a'), 'quote-grounding.jsonl'), 'utf8');
    expect(grounding.trim().split(/\r?\n/u)).toHaveLength(2);
    const paths = await renderCorrectionSources(root, 'persona-a', sourcesDir);
    expect(paths.map((path) => path.split(/[\\/]/u).at(-1))).toContain('correction-cross-distill.md');
    expect(await readFile(join(sourcesDir, 'correction-quote-grounding.md'), 'utf8')).toContain('local correction data');
    await deletePersonaCorrectionData(root, 'persona-a');
    await expect(readFile(join(correctionDir(root, 'persona-a'), 'feedback.jsonl'))).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });
});
