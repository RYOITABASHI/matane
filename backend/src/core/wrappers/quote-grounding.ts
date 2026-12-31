import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

/**
 * A deterministic description of how a candidate quotation relates to the
 * supplied materials. `exact` and `near-match` are verbatim evidence; the
 * remaining classes explain why a non-verbatim span must not be reported as a
 * fabricated quotation.
 */
export type QuoteStatus = 'exact' | 'near-match' | 'abridged' | 'paraphrase' | 'translation' | 'not-found';
export type QuoteLanguage = 'ja' | 'zh' | 'other';

export const QUOTE_CLASSES: QuoteStatus[] = ['exact', 'near-match', 'abridged', 'paraphrase', 'translation', 'not-found'];

/**
 * The cross-distillation gate accepts only exact source quotations. Keep this
 * predicate shared with section selection so a selected section cannot later
 * fail verification for a quote class that selection considered acceptable.
 */
export function isQuoteVerificationFailure(status: QuoteStatus): boolean {
  return status !== 'exact';
}

export function hasQuoteVerificationFailure(report: Pick<QuoteGroundingReport, 'findings'>): boolean {
  return report.findings.some(item => isQuoteVerificationFailure(item.status));
}

export interface QuoteFinding {
  file: string;
  /** Actual path below the candidate output, unlike the stable logical file name. */
  artifactPath: string;
  line: number;
  /** The text as it occurred in the candidate. */
  quote: string;
  /** Language determined from the quote text, not the match. */
  language?: QuoteLanguage;
  /** Text used for matching after removing a trailing attribution, if any. */
  matchedQuote?: string | undefined;
  status: QuoteStatus;
  score: number;
  source?: string | undefined;
  sourceLine?: number | undefined;
  /** Best bounded candidate even when it is too weak to be a near match. */
  bestMatch?: string | undefined;
  /** Q-gram similarity used for the paraphrase floor. */
  qGramScore?: number | undefined;
  /** Lowest per-segment edit score; a quote is only as sound as its weakest segment. */
  minSegmentScore?: number | undefined;
  /** Mean of the per-segment edit scores, retained for audit rather than classification. */
  meanSegmentScore?: number | undefined;
  /** Lowest per-segment q-gram score used for near/paraphrase/not-found classification. */
  minSegmentQGramScore?: number | undefined;
  /** Mean per-segment q-gram score, useful when one segment is weak. */
  meanSegmentQGramScore?: number | undefined;
  /** Evidence for every substantive segment, potentially across different source files. */
  segments?: QuoteSegmentFinding[] | undefined;
  /** Inner paired quotations represented by this outermost span. */
  nestedQuotes?: string[] | undefined;
  widerSource?: 'present' | 'not-found' | 'unknown' | undefined;
  /** Opening paired-quote mark when this was a paired span (not a block quote). */
  quoteMark?: '「' | '『' | '“' | '"' | undefined;
}

export interface QuoteSegmentFinding {
  text: string;
  score: number;
  qGramScore: number;
  exact: boolean;
  source?: string | undefined;
  sourceLine?: number | undefined;
  bestMatch?: string | undefined;
}

export interface GroundingFileScope {
  file: string;
  artifactPath: string;
  location: 'root' | 'references';
  total: number;
  grounded: number;
  nearMatch: number;
  ungrounded: number;
  classes: Record<QuoteStatus, number>;
}

export interface ExcludedQuote {
  file: string;
  artifactPath: string;
  line: number;
  quote: string;
  /** Citation-only spans are counted separately and never graded as quotes. */
  reason: 'skill-template' | 'generator-footer' | 'non-person-structure' | 'attribution-only' | 'title' | 'working-note' | 'external-characterisation';
}

export interface QuoteGroundingReport {
  minLength: number;
  threshold: number;
  /** Same-language q-gram scores at or above this floor are paraphrases. */
  paraphraseFloor: number;
  total: number;
  grounded: number;
  nearMatch: number;
  ungrounded: number;
  classes: Record<QuoteStatus, number>;
  filesChecked: GroundingFileScope[];
  excluded: ExcludedQuote[];
  findings: QuoteFinding[];
}

interface NormalizedText {
  text: string;
  lineAt: number[];
}

interface FuzzyMatch {
  score: number;
  index: number;
}

const TARGET_FILES = [
  { file: 'SKILL.md', paths: ['SKILL.md'] },
  { file: 'casebook.md', paths: ['references/casebook.md', 'casebook.md'] },
  { file: 'voice.md', paths: ['references/voice.md', 'voice.md'] },
] as const;
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/gu;
const QUOTE_PATTERNS = [
  { pattern: /「([\s\S]*?)」/gu, mark: '「' },
  { pattern: /『([\s\S]*?)』/gu, mark: '『' },
  { pattern: /“([\s\S]*?)”/gu, mark: '“' },
  { pattern: /["\uFF02]([\s\S]*?)["\uFF02]/gu, mark: '"' },
] as const;
const EXPLICIT_QUOTE_MARK = /[「」『』“”"\uFF02]/u;
const MAX_FUZZY_SOURCE_CHARS = 100_000;
const MAX_FUZZY_QUOTE_CHARS = 600;
const MAX_FUZZY_CANDIDATES = 128;
// With no shared 2–4 character anchor, a match cannot clear the 0.86 default
// threshold; retain a small deterministic sample only for diagnostic best matches.
const MAX_UNANCHORED_CANDIDATES = 4;
const MAX_OCCURRENCES_PER_ANCHOR = 16;
/** A paraphrase needs at least this Dice q-gram overlap, below exact matching. */
export const DEFAULT_PARAPHRASE_FLOOR = 0.35;
const MIN_SEGMENT_LENGTH = 4;
const KANA = /[\u3040-\u30FF]/u;
const CJK = /[\u3400-\u9FFF]/u;
// Intentionally small and explicit: these are Simplified-only characters or
// common Mandarin function words.  We only call text zh when it has CJK but no
// kana, so Japanese quotations containing shared Han remain `other`.
const SIMPLIFIED_OR_ZH_FUNCTION = /[这们没说东机与]|(?:\u7684|\u662f|\u4e86|\u5728|\u548c|\u4eba\u95f4|\u624b\u673a|\u4ec0\u4e48|\u6ca1\u6709|\u6211\u4eec)/u;

/**
 * Quote language is deliberately conservative. Kana always means Japanese;
 * otherwise CJK text is Chinese only when it carries an explicit
 * Simplified/Mandarin cue from the small list above. All remaining text is
 * `other`, rather than guessing from shared Han characters.
 */
export function quoteLanguage(value: string): QuoteLanguage {
  if (KANA.test(value)) return 'ja';
  if (CJK.test(value) && SIMPLIFIED_OR_ZH_FUNCTION.test(value)) return 'zh';
  return 'other';
}

function emptyClassCounts(): Record<QuoteStatus, number> {
  return Object.fromEntries(QUOTE_CLASSES.map(status => [status, 0])) as Record<QuoteStatus, number>;
}

/** Normalization used by both quotations and source material before comparison. */
export function normalizeQuote(value: string): string {
  return value
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function normalizeSource(value: string): NormalizedText {
  const lineAt: number[] = [];
  let normalized = '';
  let line = 1;
  let inWhitespace = false;

  for (const originalCharacter of value) {
    if (originalCharacter === '\n') {
      line += 1;
    }

    const characters = originalCharacter.normalize('NFKC').replace(ZERO_WIDTH, '');
    for (const character of characters) {
      if (/\s/u.test(character)) {
        if (!inWhitespace && normalized.length > 0) {
          normalized += ' ';
          lineAt.push(line);
        }
        inWhitespace = true;
        continue;
      }
      normalized += character;
      lineAt.push(line);
      inWhitespace = false;
    }
  }

  while (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1);
    lineAt.pop();
  }

  return { text: normalized, lineAt };
}

function lineNumber(markdown: string, offset: number): number {
  return markdown.slice(0, offset).split(/\r?\n/u).length;
}

function finding(file: string, artifactPath: string, line: number, quote: string, quoteMark?: QuoteFinding['quoteMark']): QuoteFinding {
  return {
    file,
    artifactPath,
    line,
    quote,
    status: 'not-found',
    score: 0,
    ...(quoteMark ? { quoteMark } : {}),
  };
}

function pairedQuotes(markdown: string, file: string, artifactPath: string, minLength: number): QuoteFinding[] {
  const spans: Array<{ start: number; end: number; quote: string; mark: QuoteFinding['quoteMark'] }> = [];
  for (const { pattern, mark } of QUOTE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of markdown.matchAll(pattern)) {
      const quote = match[1].trim();
      if (normalizeQuote(quote).length === 0) {
        continue;
      }
      const start = match.index ?? 0;
      spans.push({ start, end: start + match[0].length, quote, mark });
    }
  }
  // A paired span inside another paired span is evidence *within* the outer
  // quotation, not a second quotation. Keep only outermost spans; identical
  // extraction at one location is also one finding.
  return spans
    .filter(span => normalizeQuote(span.quote).length >= minLength)
    .filter(span => !spans.some(other => other !== span && other.start <= span.start && other.end >= span.end && (other.start < span.start || other.end > span.end)))
    .sort((left, right) => left.start - right.start || right.end - left.end)
    .filter((span, index, all) => index === 0 || span.start !== all[index - 1].start || span.quote !== all[index - 1].quote)
    .map(span => {
      const nestedQuotes = spans
        .filter(inner => inner !== span && inner.start > span.start && inner.end < span.end)
        .map(inner => inner.quote);
      const item = finding(file, artifactPath, lineNumber(markdown, span.start), span.quote, span.mark);
      if (nestedQuotes.length > 0) item.nestedQuotes = [...new Set(nestedQuotes)];
      return item;
    });
}

function blockQuotes(markdown: string, file: string, artifactPath: string, minLength: number): QuoteFinding[] {
  const findings: QuoteFinding[] = [];
  const lines = markdown.split(/\r?\n/u);
  let quoteLines: string[] = [];
  let startLine = 0;

  const flush = (): void => {
    if (quoteLines.length === 0) {
      return;
    }
    const quote = quoteLines.join('\n').trim();
    if (normalizeQuote(quote).length >= minLength) {
      findings.push(finding(file, artifactPath, startLine, quote));
    }
    quoteLines = [];
    startLine = 0;
  };

  for (const [index, line] of lines.entries()) {
    const match = line.match(/^\s*>\s?(.*)$/u);
    if (!match) {
      flush();
      continue;
    }
    // Explicit marks are authoritative: only pairedQuotes may extract from a
    // line that contains them. This prevents commentary and attribution after
    // a quote from becoming part of the quote, while keeping adjacent marked
    // runs as separate outermost spans.
    if (EXPLICIT_QUOTE_MARK.test(match[1])) {
      flush();
      continue;
    }
    if (quoteLines.length === 0) {
      startLine = index + 1;
    }
    quoteLines.push(match[1]);
  }
  flush();
  return findings;
}

/** Extracts long paired or Markdown block quotations without changing source artifacts. */
export function extractQuotes(markdown: string, file: string, minLength = 12, artifactPath = file): QuoteFinding[] {
  const seen = new Set<string>();
  return [...pairedQuotes(markdown, file, artifactPath, minLength), ...blockQuotes(markdown, file, artifactPath, minLength)]
    .sort((left, right) => left.line - right.line)
    .filter(item => {
      const key = `${item.line}\u0000${item.quote}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Removes an attribution after a closing quotation mark, never quote text. */
export function stripTrailingAttribution(value: string): string {
  return value.replace(/\s*(?:[—―]{1,2}|，)\s*[^\r\n]*(?:\d{4}|大学|访谈|連載|记录|公式|官方|本人|出典)[^\r\n]*$/u, '').trim();
}

function quoteForMatching(value: string): string {
  const stripped = stripTrailingAttribution(value);
  const paired = stripped.match(/^(?:「([\s\S]*)」|『([\s\S]*)』|“([\s\S]*)”|["\uFF02]([\s\S]*)["\uFF02])$/u);
  return paired ? (paired[1] ?? paired[2] ?? paired[3] ?? paired[4]).trim() : stripped;
}

/** Matching deliberately ignores typography that is not wording evidence. */
function normalizeForMatching(value: string): string {
  return normalizeQuote(value)
    .replace(/[—―–−]/gu, '-')
    .replace(/(?:\u2026+|\.{3,})/gu, '…')
    .replace(/[「」『』“”"\uFF02]/gu, '')
    .trim();
}

interface QuoteSegment {
  text: string;
  fromEllipsis: boolean;
}

/**
 * Split a candidate into independently auditable clauses. Quotes themselves
 * are boundaries (and then discarded for matching); ellipses are remembered
 * so a fully grounded omission is reported as abridged rather than exact.
 */
function quoteSegments(value: string): QuoteSegment[] {
  const prepared = normalizeQuote(value)
    .replace(/[—―–−]/gu, '-')
    .replace(/(?:\u2026+|\.{3,})/gu, '…');
  const segments: QuoteSegment[] = [];
  let cursor = 0;
  let fromEllipsis = false;
  const boundary = /…+|[「」『』“”"\uFF02]+|[。！？!?]+/gu;
  for (const match of prepared.matchAll(boundary)) {
    const text = normalizeForMatching(prepared.slice(cursor, match.index));
    if (text.length >= MIN_SEGMENT_LENGTH) segments.push({ text, fromEllipsis });
    if (match[0].startsWith('…')) {
      fromEllipsis = true;
    } else if (text.length >= MIN_SEGMENT_LENGTH) {
      fromEllipsis = false;
    }
    cursor = (match.index ?? 0) + match[0].length;
  }
  const text = normalizeForMatching(prepared.slice(cursor));
  if (text.length >= MIN_SEGMENT_LENGTH) segments.push({ text, fromEllipsis });
  // A short but otherwise valid quotation should remain inspectable. This
  // branch is mostly for callers with a deliberately small extraction limit.
  if (segments.length === 0) {
    const whole = normalizeForMatching(prepared);
    if (whole) segments.push({ text: whole, fromEllipsis: prepared.includes('…') });
  }
  return segments;
}

function nonPersonStructure(value: string): boolean {
  const text = normalizeQuote(value);
  // Labels are short list items, not sentences.  This deliberately does not
  // depend on script: a Japanese/Latin/Chinese tag list is equally incapable
  // of being a person's quotation. Dashes remain supported for the existing
  // structured-label fixture, but slash-like list separators are the primary
  // signal.
  if (/[。！？!?]/u.test(text)) return false;
  const listSeparators = text.match(/[／/、・|]/gu)?.length ?? 0;
  const dashSeparators = text.match(/[—―–−]/gu)?.length ?? 0;
  if (listSeparators < 2 && !(listSeparators >= 1 && dashSeparators >= 2) && dashSeparators < 2) return false;
  const items = text.split(/[／/、・|—―–−]/u).map(item => item.trim()).filter(Boolean);
  return items.length >= 3 && items.every(item => item.length <= 8);
}

function generatorFooter(value: string): boolean {
  // Nuwa has emitted both Chinese and Japanese footer forms in evaluated
  // seats, with Markdown links and whitespace varying between runs.
  return /本\s*Skill[\s\S]*?(?:女娲|Nuwa|Skill\s*造人术)[\s\S]*?(?:生成|created)/iu.test(value);
}

/**
 * These are literal renderings of the Nuwa runtime contract.  The source
 * template carries the same instructions in Chinese; generated Japanese
 * skills have historically used these exact strings.  Keep this list literal
 * and bounded: it is an exclusion for operating instructions, never a fuzzy
 * claim that a similar statement is boilerplate.
 */
const RUNTIME_TEMPLATE_SPANS = [
  '[person]ならこう考えるだろう',
  '以下は[person]の公開された言動から抽出した視点で、本人ではない',
  'この件は手元に記録がないので、以下は僕の筋で引いた推測（推断）だ',
  'この件は手元に記録がないので、以下は私の筋で引いた推測（推断）だ',
  'この件は手元に記録がないので、以下は俺の筋で引いた推測（推断）だ',
  '同種のことは経験していない',
  'それとは少し違って、本当の問題はこちらだ',
] as const;

function replacePersonaPlaceholders(value: string, targetNames: string[]): string[] {
  const placeholders = /\[(?:person|人名)\]|\{name\}/gu;
  return targetNames.map(name => value.replace(placeholders, name));
}

async function templateSpans(templateDir: string | undefined, targetNames: string[]): Promise<string[]> {
  let contents: string[] = [];
  try {
    if (!templateDir) throw new Error('no bundled template directory');
    const paths = await sourceFiles(templateDir);
    contents = await Promise.all(paths.map(path => readFile(path, 'utf8')));
  } catch {
    // The small literal runtime contract remains available to callers that
    // deliberately do not mount the full Nuwa tree (notably unit tests).
  }
  const raw = [...contents, ...RUNTIME_TEMPLATE_SPANS];
  return raw.flatMap(value => [value, ...replacePersonaPlaceholders(value, targetNames)])
    .map(normalizeQuote)
    .filter(Boolean);
}

function templateSpan(value: string, templates: string[]): boolean {
  const normalized = normalizeQuote(value);
  if (!normalized) return false;
  if (templates.some(template => template.includes(normalized))) return true;
  // [调研时间] is intentionally a variable in the Nuwa template. This is the
  // one dynamic literal form we recognize, anchored end-to-end so an ordinary
  // dated statement cannot be swept in with it.
  return /^[僕私俺]の情報は\d{4}年\d{1,2}月(?:\d{1,2}日)?で止まっている$/u.test(normalized);
}

function workingNote(value: string): boolean {
  // A labelled Chinese/Japanese note or English note is documentation about
  // the generated artifact. It is not a first-person quotation. Requiring the
  // label and colon avoids treating ordinary prose containing these words as a
  // note.
  return /^(?:说明|注(?:意)?|Note)\s*[:：]/iu.test(normalizeQuote(value));
}

function sourceTitles(value: string): string[] {
  // Japanese double corner brackets alone can also quote a sentence. A source
  // span becomes a known title only in a heading or a line that explicitly
  // names a work/title; this makes the later full-span comparison conservative.
  const titleContext = /^(?:#{1,6}\s|.*(?:作品名|作品タイトル|タイトル|題名|書名|著書|書籍|単行本|連載|映画|ゲーム|アルバム|番組|章立て|第\d+章)\s*[:：]?).*$/u;
  return value.split(/\r?\n/u)
    .filter(line => titleContext.test(line))
    .flatMap(line => [...line.matchAll(/『([^』\r\n]+)』/gu)])
    .map(match => normalizeQuote(match[1]))
    .filter(Boolean);
}

function hasSentencePunctuation(value: string): boolean {
  return /[。！？!?\r\n]/u.test(value);
}

function hasJapanesePredicate(value: string): boolean {
  // Deliberately an end-of-span check. It prevents a bare, sentence-like
  // 『...』 span from being reclassified merely because Japanese work titles
  // can contain particles.
  return /(?:です|ます|だ|だった|である|する|した|している|していた|ない|なる|なった|いる|いた|思う|考える|言う|いった)$/u.test(value);
}

function titleOnly(item: QuoteFinding, knownTitles: Set<string>): boolean {
  const text = normalizeQuote(item.quote);
  if (!text || hasSentencePunctuation(text)) return false;
  // A title independently named in the supplied materials is safe even when
  // its official title looks grammatically like a sentence. Otherwise only a
  // bare 『』 title with no predicate is excluded.
  return knownTitles.has(text) || (item.quoteMark === '『' && !hasJapanesePredicate(text));
}

function externalCharacterisation(markdown: string, line: number): boolean {
  const candidateLine = markdown.split(/\r?\n/u)[line - 1] ?? '';
  // This is intentionally limited to explicit metadata labels. A quotation in
  // prose about criticism is still graded unless the artifact says it is an
  // external/prior characterisation rather than the person's words.
  return /(?:先験|先验).{0,24}(?:偏り|偏向|印象)|(?:他者|第三者|外部|批評家|世間|大衆).{0,32}(?:評価|評|表現|呼称|印象)/u.test(candidateLine);
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = previous[0];
    previous[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const old = previous[rightIndex];
      const substitution = diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1);
      previous[rightIndex] = Math.min(previous[rightIndex] + 1, previous[rightIndex - 1] + 1, substitution);
      diagonal = old;
    }
  }
  return previous[right.length];
}

function candidateStarts(quote: string, source: string, maximumEdits: number): number[] {
  const starts = new Set<number>();
  const gramLength = Math.min(4, Math.max(2, Math.floor(quote.length / 3)));
  for (let quoteIndex = 0; quoteIndex + gramLength <= quote.length; quoteIndex += 1) {
    const gram = quote.slice(quoteIndex, quoteIndex + gramLength);
    let from = 0;
    let occurrences = 0;
    while (occurrences < MAX_OCCURRENCES_PER_ANCHOR) {
      const sourceIndex = source.indexOf(gram, from);
      if (sourceIndex < 0) {
        break;
      }
      for (let drift = -maximumEdits; drift <= maximumEdits; drift += 1) {
        const start = sourceIndex - quoteIndex + drift;
        if (start >= 0 && start < source.length) {
          starts.add(start);
        }
      }
      from = sourceIndex + 1;
      occurrences += 1;
    }
  }

  // A bounded, deterministic fallback still gives wholly changed candidates a chance.
  if (starts.size === 0) {
    const samples = Math.min(MAX_UNANCHORED_CANDIDATES, source.length);
    const stride = Math.max(1, Math.floor(source.length / samples));
    for (let start = 0; start < source.length; start += stride) {
      starts.add(start);
    }
  }

  return [...starts]
    .sort((left, right) => left - right)
    .slice(0, MAX_FUZZY_CANDIDATES);
}

/**
 * Searches source-sized, bounded windows.  The window-length range permits
 * insertions/deletions but avoids an unbounded whole-document comparison.
 */
function bestBoundedScore(quote: string, source: string, threshold: number): FuzzyMatch {
  const exactIndex = source.indexOf(quote);
  if (exactIndex >= 0) {
    return { score: 1, index: exactIndex };
  }
  // Long blocks are still checked exactly. Bounded edit distance for them is
  // quadratic enough to turn a report-only recompute into an unbounded job.
  if (quote.length > MAX_FUZZY_QUOTE_CHARS) return { score: 0, index: -1 };

  const searchable = source.slice(0, MAX_FUZZY_SOURCE_CHARS);
  const maximumEdits = Math.max(1, Math.floor(quote.length * (1 - threshold)) + 1);
  const minimumLength = Math.max(1, quote.length - maximumEdits);
  const maximumLength = quote.length + maximumEdits;
  let best: FuzzyMatch = { score: 0, index: -1 };

  for (const start of candidateStarts(quote, searchable, maximumEdits)) {
    for (let length = minimumLength; length <= maximumLength; length += 1) {
      const candidate = searchable.slice(start, start + length);
      if (candidate.length < minimumLength) {
        continue;
      }
      const score = 1 - editDistance(quote, candidate) / Math.max(quote.length, candidate.length);
      if (score > best.score) {
        best = { score, index: start };
      }
    }
  }
  return best;
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await sourceFiles(path));
      continue;
    }
    files.push(path);
  }
  return files.sort();
}

export async function groundQuotes(options: {
  outDir: string;
  sourcesDir: string;
  minLength?: number;
  threshold?: number;
  /** The bundled Nuwa skill directory; its reference text is never a persona quote. */
  templateDir?: string;
  /** Target name rendered into Nuwa's [person]/[人名]/{name} instruction slots. */
  targetName?: string;
  /** Optional wider, original-seat corpus used only to classify weak findings. */
  widerSourcesDir?: string;
  /** Report-only callers can calculate without modifying an archived candidate. */
  write?: boolean;
}): Promise<QuoteGroundingReport> {
  const minLength = options.minLength ?? 12;
  const threshold = options.threshold ?? 0.86;
  const paraphraseFloor = DEFAULT_PARAPHRASE_FLOOR;
  const findings: QuoteFinding[] = [];
  const excluded: ExcludedQuote[] = [];
  const checked = new Map<string, { artifactPath: string; location: 'root' | 'references' }>();
  const templates = await templateSpans(options.templateDir, options.targetName ? [options.targetName] : []);
  const sourcePaths = await sourceFiles(options.sourcesDir);
  const sources = await Promise.all(sourcePaths.map(async (path) => {
    const original = await readFile(path, 'utf8');
    return {
      path,
      normalized: normalizeSource(original),
      titles: sourceTitles(original),
      // Keep the original line for operator-facing audit output. Matching is
      // deliberately normalized, but a substring of that normalized stream
      // is not enough context to judge a residual not-found finding.
      lines: original.split(/\r?\n/u),
      matching: '',
      language: 'other' as QuoteLanguage,
    };
  }));
  for (const source of sources) {
    source.matching = normalizeForMatching(source.normalized.text);
    source.language = quoteLanguage(source.matching);
  }
  const knownTitles = new Set(sources.flatMap(source => source.titles));

  for (const target of TARGET_FILES) {
    for (const artifactPath of target.paths) {
      try {
        const markdown = await readFile(join(options.outDir, artifactPath), 'utf8');
        const location = artifactPath.startsWith('references/') ? 'references' : 'root';
        checked.set(target.file, { artifactPath, location });
        for (const item of extractQuotes(markdown, target.file, minLength, artifactPath)) {
          const matchedQuote = stripTrailingAttribution(item.quote);
          const reason = !matchedQuote
            ? 'attribution-only'
            : generatorFooter(item.quote)
            ? 'generator-footer'
            : templateSpan(item.quote, templates) || templateSpan(matchedQuote, templates)
              ? 'skill-template'
              : workingNote(item.quote)
                ? 'working-note'
                : titleOnly(item, knownTitles)
                  ? 'title'
                  : externalCharacterisation(markdown, item.line)
                    ? 'external-characterisation'
              : nonPersonStructure(matchedQuote)
                ? 'non-person-structure'
                : undefined;
          if (reason) {
            excluded.push({ file: item.file, artifactPath, line: item.line, quote: item.quote, reason });
            continue;
          }
          if (matchedQuote !== item.quote) item.matchedQuote = matchedQuote;
          findings.push(item);
        }
        break;
      } catch {
        // These artifacts are optional until the unmodified skill has completed.
      }
    }
  }

  for (const item of findings) {
    const quote = quoteForMatching(item.matchedQuote ?? item.quote);
    const segments = quoteSegments(quote);
    item.language = quoteLanguage(normalizeForMatching(quote));
    const evidence = segments.map(segment => {
      let best = { score: -1, index: -1, sourceIndex: -1, qGramScore: -1, qGramIndex: -1 };
      for (const [sourceIndex, source] of sources.entries()) {
        const match = bestBoundedScore(segment.text, source.matching, threshold);
        const qGram = bestQGramScore(segment.text, source.matching);
        // Exact/edit evidence selects the source; q-gram then makes weak
        // diagnostic evidence stable without promoting it to exact evidence.
        if (match.score > best.score || (match.score === best.score && qGram.score > best.qGramScore)) {
          best = { score: match.score, index: match.index, sourceIndex, qGramScore: qGram.score, qGramIndex: qGram.index };
        }
        if (match.score === 1) break;
      }
      const source = best.sourceIndex >= 0 ? sources[best.sourceIndex] : undefined;
      const matchIndex = best.index >= 0 ? best.index : best.qGramIndex;
      const rawIndex = source && matchIndex >= 0
        ? source.normalized.text.indexOf(segment.text)
        : -1;
      const lineIndex = rawIndex >= 0 ? rawIndex : matchIndex;
      const result: QuoteSegmentFinding = {
        text: segment.text,
        score: Math.max(0, best.score),
        qGramScore: Math.max(0, best.qGramScore),
        exact: best.score === 1,
      };
      if (source) {
        result.source = relative(options.sourcesDir, source.path);
        result.sourceLine = source.normalized.lineAt[lineIndex] ?? 1;
        result.bestMatch = source.lines[result.sourceLine - 1]?.trim()
          || (matchIndex >= 0 ? source.matching.slice(matchIndex, matchIndex + segment.text.length) : '');
      }
      return { ...result, fromEllipsis: segment.fromEllipsis, sourceLanguage: source?.language ?? 'other' };
    });
    item.segments = evidence.map(({ fromEllipsis: _fromEllipsis, sourceLanguage: _sourceLanguage, ...segment }) => segment);
    item.score = Math.min(...evidence.map(segment => segment.score));
    item.qGramScore = Math.min(...evidence.map(segment => segment.qGramScore));
    item.minSegmentScore = item.score;
    item.meanSegmentScore = evidence.reduce((sum, segment) => sum + segment.score, 0) / evidence.length;
    item.minSegmentQGramScore = item.qGramScore;
    item.meanSegmentQGramScore = evidence.reduce((sum, segment) => sum + segment.qGramScore, 0) / evidence.length;
    const weakest = evidence.reduce((left, right) => right.score < left.score ? right : left);
    item.source = weakest.source;
    item.sourceLine = weakest.sourceLine;
    item.bestMatch = weakest.bestMatch;
    const allExact = evidence.every(segment => segment.exact);
    const isAbridged = allExact && evidence.some(segment => segment.fromEllipsis);
    if (allExact) {
      item.status = isAbridged ? 'abridged' : 'exact';
    } else if (item.minSegmentQGramScore >= threshold) {
      item.status = 'near-match';
    } else if (evidence.some(segment => item.language !== 'other' && segment.sourceLanguage !== 'other' && item.language !== segment.sourceLanguage)) {
      item.status = 'translation';
    } else if (item.minSegmentQGramScore >= paraphraseFloor && evidence.every(segment => item.language === segment.sourceLanguage)) {
      item.status = 'paraphrase';
    } else {
      item.status = 'not-found';
    }
  }

  if (options.widerSourcesDir) {
    const widerPaths = await sourceFiles(options.widerSourcesDir);
    const wider = await Promise.all(widerPaths.map(async path => normalizeSource(await readFile(path, 'utf8'))));
    for (const item of findings.filter(candidate => !['exact', 'near-match'].includes(candidate.status))) {
      const segments = quoteSegments(quoteForMatching(item.matchedQuote ?? item.quote));
      item.widerSource = segments.every(segment => wider.some(source => normalizeForMatching(source.text).includes(segment.text))) ? 'present' : 'not-found';
    }
  } else {
    for (const item of findings.filter(candidate => !['exact', 'near-match'].includes(candidate.status))) item.widerSource = 'unknown';
  }

  const filesChecked = [...checked.entries()].map(([file, scope]) => {
    const fileFindings = findings.filter(item => item.file === file);
    const classes = emptyClassCounts();
    for (const item of fileFindings) classes[item.status] += 1;
    return {
      file,
      ...scope,
      total: fileFindings.length,
      grounded: classes.exact,
      nearMatch: fileFindings.filter(item => item.status === 'near-match').length,
      ungrounded: fileFindings.filter(item => !['exact', 'near-match'].includes(item.status)).length,
      classes,
    };
  });

  const classes = emptyClassCounts();
  for (const item of findings) classes[item.status] += 1;
  const report: QuoteGroundingReport = {
    minLength,
    threshold,
    paraphraseFloor,
    total: findings.length,
    grounded: classes.exact,
    nearMatch: classes['near-match'],
    ungrounded: findings.filter(item => !['exact', 'near-match'].includes(item.status)).length,
    classes,
    filesChecked,
    excluded,
    findings,
  };
  if (options.write !== false) {
    await writeFile(join(options.outDir, 'QUOTE-GROUNDING.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await writeFile(join(options.outDir, 'QUOTE-GROUNDING.md'), renderQuoteReport(report), 'utf8');
  }
  return report;
}

/**
 * Renders `attribution-only` citation lines in the excluded table: they have
 * no gradeable text after stripping, so they are not grounding failures.
 */
export function renderQuoteReport(report: QuoteGroundingReport): string {
  const rows = report.findings.map((item) => {
    const quote = item.quote.replace(/\|/gu, '\\|').replace(/\r?\n/gu, '<br>');
    const source = `${item.source ?? '—'}:${item.sourceLine ?? '—'}`;
    return `| ${item.file} | ${item.line} | ${item.language ?? 'other'} | ${item.status} | ${item.score.toFixed(3)} / ${(item.meanSegmentScore ?? item.score).toFixed(3)} | ${(item.qGramScore ?? 0).toFixed(3)} / ${(item.meanSegmentQGramScore ?? item.qGramScore ?? 0).toFixed(3)} | ${source} | ${quote} |`;
  });
  const scopeRows = report.filesChecked.map(item => `| ${item.file} | ${item.artifactPath} (${item.location}) | ${QUOTE_CLASSES.map(status => item.classes[status]).join(' | ')} |`).join('\n');
  const excludedRows = report.excluded.map(item => `| ${item.file} | ${item.line} | ${item.reason} | ${item.quote.replace(/\|/gu, '\\|')} |`).join('\n') || '| — | — | — | — |';
  return `# Quote grounding\n\nExact: ${report.classes.exact}/${report.total}; near-match: ${report.classes['near-match']}; abridged: ${report.classes.abridged}; paraphrase: ${report.classes.paraphrase}; translation: ${report.classes.translation}; not-found: ${report.classes['not-found']}.\n\nClassification is segment-based: every substantive clause (four or more characters) must be found exactly somewhere in the materials for exact/abridged. An ellipsis between fully grounded clauses produces abridged. Remaining classes use the weakest / mean per-segment scores shown below: near-match requires weakest q-gram ≥ ${report.threshold}; translation requires a known quote/source language mismatch; paraphrase requires same-language weakest q-gram ≥ ${report.paraphraseFloor}; then not-found. Matching NFKC-normalizes whitespace, quote glyphs, dashes, and ellipses.\n\n## Checked scope\n\n| File | Located at | Exact | Near | Abridged | Paraphrase | Translation | Not found |\n|---|---|---:|---:|---:|---:|---:|---:|\n${scopeRows}\n\n## Excluded non-person spans\n\n| File | Line | Reason | Original span |\n|---|---:|---|---|\n${excludedRows}\n\n| File | Line | Language | Class | Edit min / mean | Q-gram min / mean | Best source | Quote |\n|---|---:|---|---|---:|---:|---|---|\n${rows.join('\n')}\n\nEach finding's JSON \`segments\` array records its per-segment file and line evidence. Non-exact quotations are user-visible flags and should be rendered as criticism material for re-distillation; this report does not edit the skill output.\n`;
}

function qGrams(value: string): Map<string, number> {
  const length = value.length < 12 ? 2 : 3;
  const grams = new Map<string, number>();
  for (let index = 0; index + length <= value.length; index += 1) {
    const gram = value.slice(index, index + length);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

/** Dice overlap of character q-grams: stable across small rewordings, not proof of a quotation. */
function qGramScore(left: string, right: string): number {
  const leftGrams = qGrams(left);
  const rightGrams = qGrams(right);
  let shared = 0;
  for (const [gram, count] of leftGrams) shared += Math.min(count, rightGrams.get(gram) ?? 0);
  const size = [...leftGrams.values()].reduce((sum, count) => sum + count, 0) + [...rightGrams.values()].reduce((sum, count) => sum + count, 0);
  return size === 0 ? 0 : (2 * shared) / size;
}

function bestQGramScore(quote: string, source: string): FuzzyMatch {
  if (quote.length < 3 || source.length < 3) return { score: 0, index: -1 };
  const searchable = source.slice(0, MAX_FUZZY_SOURCE_CHARS);
  const starts = candidateStarts(quote, searchable, Math.max(1, Math.floor(quote.length * 0.6)));
  const minLength = Math.max(3, Math.floor(quote.length * 0.5));
  const maxLength = Math.min(searchable.length, Math.max(minLength, Math.ceil(quote.length * 1.5)));
  let best: FuzzyMatch = { score: 0, index: -1 };
  for (const start of starts) {
    for (let length = minLength; length <= maxLength; length += Math.max(1, Math.floor(quote.length / 8))) {
      const score = qGramScore(quote, searchable.slice(start, start + length));
      if (score > best.score) best = { score, index: start };
    }
  }
  return best;
}

export interface GroundingCandidate {
  id: string;
  label: string;
  report: QuoteGroundingReport;
}

function fileCounts(report: QuoteGroundingReport, files: Set<string>): GroundingFileScope[] {
  return report.filesChecked.filter(item => files.has(item.file));
}

function totals(scopes: GroundingFileScope[]): Pick<QuoteGroundingReport, 'total' | 'grounded' | 'nearMatch' | 'ungrounded' | 'classes'> {
  return scopes.reduce((sum, item) => ({
    total: sum.total + item.total,
    grounded: sum.grounded + item.grounded,
    nearMatch: sum.nearMatch + item.nearMatch,
    ungrounded: sum.ungrounded + item.ungrounded,
    classes: QUOTE_CLASSES.reduce((classes, status) => ({ ...classes, [status]: classes[status] + item.classes[status] }), sum.classes),
  }), { total: 0, grounded: 0, nearMatch: 0, ungrounded: 0, classes: emptyClassCounts() });
}

/**
 * Renders an auditable comparison without inventing another quality score.
 * The caller supplies only reports produced from the same original materials.
 */
export function renderGroundingAttribution(candidates: GroundingCandidate[]): string {
  const common = candidates.length === 0
    ? new Set<string>()
    : candidates.slice(1).reduce(
      (files, candidate) => new Set([...files].filter(file => candidate.report.filesChecked.some(item => item.file === file))),
      new Set(candidates[0].report.filesChecked.map(item => item.file)),
    );
  const candidateSections = candidates.map(candidate => {
    const scopeRows = candidate.report.filesChecked.map(item =>
      `| ${item.file} | ${item.artifactPath} (${item.location}) | ${QUOTE_CLASSES.map(status => item.classes[status]).join(' | ')} |`).join('\n') || '| — | — | 0 | 0 | 0 | 0 | 0 | 0 |';
    const excluded = candidate.report.excluded;
    const excludedRows = excluded.map(item => `| ${item.reason} | ${item.file}:${item.line} | ${item.quote.replace(/\|/gu, '\\|')} |`).join('\n') || '| 无 | — | — |';
    const nonExactRows = candidate.report.findings.filter(item => !['exact', 'near-match'].includes(item.status)).map(item =>
      `| ${item.file}:${item.line} | ${item.status} | ${item.language ?? 'other'} | ${item.score.toFixed(3)} | ${(item.qGramScore ?? 0).toFixed(3)} | ${item.source ?? '—'}:${item.sourceLine ?? '—'} | ${(item.bestMatch ?? '—').replace(/\|/gu, '\\|')} | ${item.quote.replace(/\|/gu, '\\|')} |`).join('\n') || '| 無 | — | — | — | — | — | — | — |';
    return [
      `### ${candidate.label}`,
      '',
      '| ファイル | 実際の位置 | exact | near-match | abridged | paraphrase | translation | not-found |',
      '|---|---|---:|---:|---:|---:|---:|---:|',
      scopeRows,
      '',
      '排除的非人物片段：',
      '',
      '| 原因 | 位置 | 原文 |',
      '|---|---|---|',
      excludedRows,
      '',
      '非逐語引用の分類（source:line と両スコアは JSON の `findings` から追跡できる）：',
      '',
      '| 位置 | クラス | 引用言語 | Edit | Q-gram | 最良ソース | 最良一致 | 引用 |',
      '|---|---|---|---:|---:|---|---|---|',
      nonExactRows,
    ].join('\n');
  });
  const commonRows = candidates.map(candidate => {
    const total = totals(fileCounts(candidate.report, common));
    const rate = total.total === 0 ? 'n/a' : (total.classes.exact / total.total).toFixed(3);
    const nonCommon = candidate.report.total - total.total;
    return `| ${candidate.label} | ${[...common].join(', ') || '無'} | ${total.classes.exact}/${total.total} (${rate}) | ${QUOTE_CLASSES.slice(1).map(status => total.classes[status]).join(' | ')} | ${nonCommon} |`;
  }).join('\n');
  const baseline = candidates.find(candidate => candidate.id === 'baseline');
  const codex = candidates.find(candidate => candidate.id === 'codex-leg');
  const describe = (candidate: GroundingCandidate | undefined) => {
    if (!candidate) return '—';
    const commonTotal = totals(fileCounts(candidate.report, common));
    const classes = commonTotal.classes;
    return `${candidate.label} は共通範囲 ${commonTotal.total} 件（改述 ${classes.paraphrase}、省略 ${classes.abridged}、翻訳 ${classes.translation}、未発見 ${classes['not-found']}）、範囲外 ${candidate.report.total - commonTotal.total} 件、抽出除外 ${candidate.report.excluded.length} 件`;
  };
  return [
    '## 引用接地差の切り分け',
    '',
    'holdout は **設計上この入力ではない**。`groundQuotes` は候補出力の `SKILL.md`・`casebook.md`・`voice.md` だけを抽出し、`sourcesDir: materials` だけに照合する。`wrappers-eval.mjs` の `--regrounding-only` 呼出しも `groundQuotes({ outDir, sourcesDir: materials, ... })` であり、`SHARED-HOLDOUT.md` を渡さない。',
    '',
    ...candidateSections,
    '',
    '### 同一范围比较',
    '',
    '| 候補 | 共通ファイル集合 | exact | near-match | abridged | paraphrase | translation | not-found | 非共通範囲 |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|',
    commonRows,
    '',
    `範囲は共通ファイル集合に等化した（上表の件数）。抽出アーティファクトは template/footer として除外した（候補別表の \`excluded\` 件数）。残差はクラス別に分解する：${describe(codex)}。${describe(baseline)}。従って「捏造された引用」と呼べる最小の候補は \`not-found\` のみであり、\`abridged\` / \`paraphrase\` は非逐語の引用スタイル、\`translation\` は言語をまたぐ表現として別に解釈する。全数値は各 \`QUOTE-GROUNDING.json\` の \`filesChecked[].classes\`、\`classes\`、\`excluded\`、\`findings\` から再計算できる。`,
    '',
  ].join('\n');
}
