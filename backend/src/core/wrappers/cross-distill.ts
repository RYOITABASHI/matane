import { cp, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { groundQuotes, hasQuoteVerificationFailure, isQuoteVerificationFailure } from './quote-grounding.js';
import type { QuoteFinding, QuoteStatus } from './quote-grounding.js';
import { loadWrapperState, persistWrapperState, runPersistedSteps, stateFile, step, WrapperImmediateStopError } from './state-machine.js';
import type { NuwaRunner, WrapperModelInvoker, WrapperState } from './types.js';

const personaFiles = ['SKILL.md', 'references/casebook.md', 'references/voice.md'] as const;

interface PersonaSection {
  file: string;
  heading: string;
  headingPath: string;
  body: string;
  /** The exact UTF-8 text slice selected from a candidate file. */
  original: string;
  startLine: number;
  endLine: number;
  /** Stable parser-local parent for ### units. */
  parentKey?: string;
  unitType: 'preamble' | 'section' | 'head' | 'subsection';
  unitIndex: number;
}

export interface SectionGrounding {
  classes: Record<QuoteStatus, number>;
  nonGroundedQuotes: Array<{ status: QuoteStatus; text: string }>;
}

export interface CatalogueSection {
  id: string;
  provider: 'claude' | 'codex';
  file: typeof personaFiles[number];
  headingPath: string;
  charLength: number;
  preview: string;
  original: string;
  grounding: SectionGrounding;
  selectable: boolean;
  unitType: PersonaSection['unitType'];
  parentHeadId?: string;
  unitIndex: number;
}

export interface AssemblyManifest {
  files: Record<string, string[]>;
  resolutions: Array<{
    id: string;
    category: string;
    candidateLocations: string[];
    selected: string;
    rejected: string;
    sourceBasis: string;
  }>;
}

const ASSEMBLY_METHOD = 'section-manifest-v4-subsections';

interface CasebookMapping {
  id: string;
  heading: string;
  sources: string[];
}

/** Reject any partial cross-distillation before a caller uses its output. */
export function assertCrossDistillComplete(state: WrapperState): void {
  const incomplete = state.steps.filter(item => item.status !== 'completed');
  if (incomplete.length === 0) {
    return;
  }
  const details = incomplete.map(item => `${item.id} is ${item.status}${item.error ? ` (${item.error})` : ''}`);
  throw new Error(`Cross-distillation is incomplete: ${details.join('; ')}. Refusing grounding/evaluation of partial dual output.`);
}

/**
 * Old states asked a model to reproduce output text.  Only those assembly
 * states are reset, and their exact failure record remains in history.
 */
function migrateAssemblyState(state: WrapperState): boolean {
  if (state.assemblyMethod === ASSEMBLY_METHOD) {
    return false;
  }
  const stoppedStep = state.stopped?.stepId;
  if (stoppedStep && stoppedStep !== 'assemble' && stoppedStep !== 'verify') {
    return false;
  }
  const assemble = state.steps.find(item => item.id === 'assemble');
  const verify = state.steps.find(item => item.id === 'verify');
  if (!assemble || !verify) {
    return false;
  }
  state.history ??= [];
  state.history.push({
    reason: `assembly migration: ${state.assemblyMethod ?? 'free-text-v1'} -> ${ASSEMBLY_METHOD}`,
    migratedAt: new Date().toISOString(),
    ...(state.assemblyMethod ? { assemblyMethod: state.assemblyMethod } : {}),
    ...(state.stopped ? { stopped: { ...state.stopped } } : {}),
    steps: state.steps.map(item => ({ ...item })),
  });
  for (const current of [assemble, verify]) {
    current.status = 'pending';
    current.attempts = 0;
    delete current.started_at;
    delete current.ended_at;
    delete current.error;
    delete current.outputPath;
  }
  delete state.stopped;
  state.assemblyMethod = ASSEMBLY_METHOD;
  state.phase5InvalidationPending = ASSEMBLY_METHOD;
  return true;
}

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFiles(path));
      continue;
    }
    if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

async function readSources(sourcesDir: string): Promise<string> {
  const paths = await listFiles(sourcesDir);
  const parts = await Promise.all(paths.map(async path => {
    const content = await readFile(path, 'utf8');
    return `\n--- SOURCE: ${relative(sourcesDir, path)} ---\n${content}`;
  }));
  return parts.join('');
}

async function readBundle(directory: string): Promise<string> {
  const parts = await Promise.all(personaFiles.map(async file => {
    const content = await readFile(join(directory, file), 'utf8');
    return `\n--- ${file} ---\n${content}`;
  }));
  return parts.join('');
}

function canonical(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

function sectionHeading(value: string): string {
  const match = value.match(/^#{1,3}\s+(.+)$/m);
  return match?.[1].trim() ?? '(preamble)';
}

/** The one section parser used for catalogue construction and verification. */
function lineAt(markdown: string, index: number): number {
  return markdown.slice(0, index).split(/\r?\n/u).length;
}

async function moveIfPresent(source: string, destination: string): Promise<boolean> {
  try {
    await rename(source, destination);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function resetStepForRedistill(current: WrapperState['steps'][number]): void {
  current.status = 'pending';
  current.attempts = 0;
  delete current.started_at;
  delete current.ended_at;
  delete current.error;
  delete current.outputPath;
}

/**
 * Operator-only reset of one provider leg. Nothing is deleted: the old leg and
 * every downstream decision artifact are moved aside before their state resets.
 */
export async function prepareRedistill(options: {
  outDir: string;
  provider: 'claude' | 'codex';
  stamp?: string;
}): Promise<WrapperState> {
  const statePath = stateFile(options.outDir);
  const state = await loadWrapperState(statePath, {
    version: 1, target: '', focus: '', tier: '', sourcesDir: '', outDir: options.outDir,
    assemblyMethod: ASSEMBLY_METHOD,
    steps: [step('skill:claude'), step('skill:codex'), step('compare'), step('review:claude'), step('review:codex'), step('assemble'), step('verify')],
  });
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/gu, '-');
  const archives: string[] = [];
  const candidate = join(options.outDir, options.provider);
  const candidateArchive = join(options.outDir, `${options.provider}.pre-redistill-${stamp}`);
  if (await moveIfPresent(candidate, candidateArchive)) {
    await writeFile(join(candidateArchive, 'INVALIDATED.md'), `# Invalidated candidate\n\nReason: operator requested --redistill ${options.provider}; the candidate is replaced by a fresh leg.\nArchived at: ${new Date().toISOString()}\n`, 'utf8');
    archives.push(relative(options.outDir, candidateArchive));
  }
  const downstream = ['CROSS-COMPARE.json', 'REVIEW-claude.md', 'REVIEW-codex.md', 'CROSS-ASSEMBLY.raw.md', 'CROSS-DISTILL.md', 'SKILL.md', 'FIDELITY.md', 'QUOTE-GROUNDING.json', 'references/casebook.md', 'references/voice.md'];
  const archiveDir = join(options.outDir, `archive-${stamp}`);
  const moved: string[] = [];
  for (const file of downstream) {
    const source = join(options.outDir, file);
    const destination = join(archiveDir, file);
    await mkdir(join(destination, '..'), { recursive: true });
    if (await moveIfPresent(source, destination)) moved.push(file);
  }
  if (moved.length > 0) {
    await writeFile(join(archiveDir, 'INVALIDATED.md'), `# Invalidated downstream artefacts\n\nReason: ${options.provider} leg changed through operator re-distillation.\nArchived at: ${new Date().toISOString()}\nFiles: ${moved.join(', ')}\n`, 'utf8');
    archives.push(relative(options.outDir, archiveDir));
  }
  const resetIds = [`skill:${options.provider}`, 'compare', 'review:claude', 'review:codex', 'assemble', 'verify'];
  state.history ??= [];
  state.history.push({
    reason: `operator re-distill: ${options.provider}`,
    migratedAt: new Date().toISOString(),
    ...(state.assemblyMethod ? { assemblyMethod: state.assemblyMethod } : {}),
    ...(state.stopped ? { stopped: { ...state.stopped } } : {}),
    steps: state.steps.map(item => ({ ...item })),
    archives,
  });
  for (const current of state.steps) if (resetIds.includes(current.id)) resetStepForRedistill(current);
  delete state.stopped;
  delete state.checkpoint;
  state.phase5InvalidationPending = 'redistill';
  state.assemblyMethod = ASSEMBLY_METHOD;
  await persistWrapperState(statePath, state);
  return state;
}

const languageFiles = ['SKILL.md', 'references/casebook.md', 'references/voice.md'] as const;
const chineseMarkers = /[的是了我你他她它们这那怎么什么思维操作系统]/gu;

function proseForLanguageGate(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/gu, '')
    .replace(/^>.*$/gmu, '')
    .replace(/「[^」]*」/gu, '')
    .replace(/『[^』]*』/gu, '')
    .replace(/“[^”]*”/gu, '')
    .replace(/"[^"\n]*"/gu, '')
    .replace(/`[^`]*`/gu, '');
}

/**
 * Japanese prose normally contains kana throughout.  We ignore quotations and
 * code, then require at least two kana and 8% kana among Japanese/Chinese
 * script characters; Chinese-only function words/phrases are capped at 12%
 * (a single Japanese use of 的 must not reject a short heading/body file).
 */
export async function assertJapanesePersonaOutput(outDir: string): Promise<void> {
  for (const file of languageFiles) {
    const visible = proseForLanguageGate(await readFile(join(outDir, file), 'utf8'));
    const kana = (visible.match(/[\u3040-\u30ff]/gu) ?? []).length;
    const cjk = (visible.match(/[\u3040-\u30ff\u3400-\u9fff]/gu) ?? []).length;
    const markers = visible.match(chineseMarkers) ?? [];
    const kanaRatio = cjk === 0 ? 0 : kana / cjk;
    const markerRatio = cjk === 0 ? 0 : markers.length / cjk;
    if (kana < 2 || kanaRatio < 0.08 || (markers.length >= 2 && markerRatio > 0.12)) {
      throw new Error(`output language is not Japanese: ${file} kana=${kana}/${cjk} (${kanaRatio.toFixed(3)}); Chinese markers=${markers.slice(0, 8).join('')} (${markerRatio.toFixed(3)})`);
    }
  }
}

function sections(file: string, markdown: string): PersonaSection[] {
  const starts = [...markdown.matchAll(/^#{1,3}\s+.+$/gm)];
  if (starts.length === 0) {
    return [{ file, heading: '(whole file)', headingPath: '(whole file)', body: canonical(markdown), original: markdown, startLine: 1, endLine: lineAt(markdown, markdown.length), unitType: 'section', unitIndex: 0 }];
  }
  const result: PersonaSection[] = [];
  const headingStack: Array<string | undefined> = [];
  const topStarts = starts.filter(item => item[0].match(/^#{1,2}\s/u));
  const firstStart = topStarts[0]?.index ?? 0;
  if (canonical(markdown.slice(0, firstStart))) {
    const original = markdown.slice(0, firstStart);
    result.push({ file, heading: '(preamble)', headingPath: '(preamble)', body: canonical(original), original, startLine: 1, endLine: Math.max(1, lineAt(markdown, firstStart) - 1), unitType: 'preamble', unitIndex: 0 });
  }
  for (let index = 0; index < topStarts.length; index += 1) {
    const start = topStarts[index].index ?? 0;
    const end = topStarts[index + 1]?.index ?? markdown.length;
    const original = markdown.slice(start, end);
    const body = canonical(original);
    const headingMatch = body.match(/^(#{1,2})\s+(.+)$/m);
    const level = headingMatch?.[1].length ?? 1;
    headingStack.length = level;
    headingStack[level - 1] = sectionHeading(body);
    const headingPath = headingStack.slice(0, level).filter((value): value is string => Boolean(value)).join(' / ');
    const heading = sectionHeading(body);
    const sectionStartLine = lineAt(markdown, start);
    const sectionEndLine = index + 1 < topStarts.length ? lineAt(markdown, end) - 1 : lineAt(markdown, end);
    if (level !== 2) {
      result.push({ file, heading, headingPath, body, original, startLine: sectionStartLine, endLine: sectionEndLine, unitType: 'section', unitIndex: 0 });
      continue;
    }
    const subsections = [...original.matchAll(/^###\s+.+$/gm)];
    const parentKey = `${file}:${start}`;
    if (subsections.length === 0) {
      result.push({ file, heading, headingPath, body, original, startLine: sectionStartLine, endLine: sectionEndLine, parentKey, unitType: 'head', unitIndex: 0 });
      continue;
    }
    const firstSubsection = subsections[0].index ?? original.length;
    const headOriginal = original.slice(0, firstSubsection);
    result.push({ file, heading, headingPath, body: canonical(headOriginal), original: headOriginal, startLine: sectionStartLine, endLine: lineAt(markdown, start + firstSubsection) - 1, parentKey, unitType: 'head', unitIndex: 0 });
    for (let subsectionIndex = 0; subsectionIndex < subsections.length; subsectionIndex += 1) {
      const subStart = subsections[subsectionIndex].index ?? 0;
      const subEnd = subsections[subsectionIndex + 1]?.index ?? original.length;
      const subOriginal = original.slice(subStart, subEnd);
      result.push({
        file,
        heading: sectionHeading(subOriginal),
        headingPath: `${headingPath} / ${sectionHeading(subOriginal)}`,
        body: canonical(subOriginal), original: subOriginal,
        startLine: lineAt(markdown, start + subStart), endLine: subsectionIndex + 1 < subsections.length ? lineAt(markdown, start + subEnd) - 1 : sectionEndLine,
        parentKey, unitType: 'subsection', unitIndex: subsectionIndex + 1,
      });
    }
  }
  return result;
}

function extractCaseId(heading: string): { id: string; title: string } | undefined {
  const match = heading.match(/^(C\d+)\s*[·\-—:]\s*(.+)$/iu);
  if (!match) {
    return undefined;
  }
  return { id: match[1], title: match[2].trim() };
}

async function bundleSections(directory: string): Promise<PersonaSection[]> {
  const groups = await Promise.all(personaFiles.map(async file => {
    const markdown = await readFile(join(directory, file), 'utf8');
    return sections(file, markdown);
  }));
  return groups.flat();
}

export async function buildSectionCatalogue(options: {
  claudeDir: string;
  codexDir: string;
  sourcesDir: string;
  /** Pass the same Nuwa template context as the final grounding gate. */
  templateDir?: string;
  targetName?: string;
}): Promise<CatalogueSection[]> {
  const groups = await Promise.all((['claude', 'codex'] as const).map(async provider => {
    const directory = provider === 'claude' ? options.claudeDir : options.codexDir;
    const [parsed, report] = await Promise.all([
      bundleSections(directory),
      groundQuotes({
        outDir: directory,
        sourcesDir: options.sourcesDir,
        ...(options.templateDir ? { templateDir: options.templateDir } : {}),
        ...(options.targetName ? { targetName: options.targetName } : {}),
        write: false,
      }),
    ]);
    const counts = new Map<string, number>();
    const parentIds = new Map<string, string>();
    return parsed.map(section => {
      const ordinal = (counts.get(section.file) ?? 0) + 1;
      counts.set(section.file, ordinal);
      const grounding = sectionGrounding(section, report.findings);
      const id = `${provider}:${section.file}#${String(ordinal).padStart(2, '0')}`;
      if (section.unitType === 'head' && section.parentKey) parentIds.set(section.parentKey, id);
      const parentHeadId = section.parentKey ? parentIds.get(section.parentKey) : undefined;
      return {
        id,
        provider,
        file: section.file as typeof personaFiles[number],
        headingPath: section.headingPath,
        charLength: section.original.length,
        preview: section.original.slice(0, 200),
        original: section.original,
        grounding,
        selectable: !grounding.nonGroundedQuotes.some(quote => isQuoteVerificationFailure(quote.status)),
        unitType: section.unitType,
        ...(parentHeadId ? { parentHeadId } : {}),
        unitIndex: section.unitIndex,
      };
    });
  }));
  return groups.flat();
}

function groundingFile(file: string): string {
  if (file === 'references/casebook.md') return 'casebook.md';
  if (file === 'references/voice.md') return 'voice.md';
  return file;
}

function emptyGroundingClasses(): Record<QuoteStatus, number> {
  return { exact: 0, 'near-match': 0, abridged: 0, paraphrase: 0, translation: 0, 'not-found': 0 };
}

function truncateQuote(value: string, maximum = 180): string {
  const compact = value.replace(/\s+/gu, ' ').trim();
  return compact.length <= maximum ? compact : `${compact.slice(0, maximum - 1)}…`;
}

function sectionGrounding(section: PersonaSection, findings: QuoteFinding[]): SectionGrounding {
  const classes = emptyGroundingClasses();
  const quotes = findings.filter(item =>
    item.file === groundingFile(section.file)
    && item.line >= section.startLine
    && item.line <= section.endLine,
  );
  for (const quote of quotes) classes[quote.status] += 1;
  return {
    classes,
    nonGroundedQuotes: quotes
      .filter(quote => isQuoteVerificationFailure(quote.status))
      .map(quote => ({ status: quote.status, text: truncateQuote(quote.quote) })),
  };
}

function parseManifest(raw: string): AssemblyManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('assembly manifest is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('assembly manifest must be a JSON object');
  }
  const value = parsed as Record<string, unknown>;
  if (!value.files || typeof value.files !== 'object' || Array.isArray(value.files)) {
    throw new Error('assembly manifest is missing files');
  }
  if (!Array.isArray(value.resolutions)) {
    throw new Error('assembly manifest is missing resolutions');
  }
  return value as unknown as AssemblyManifest;
}

export function validateAssemblyManifest(raw: string, catalogue: CatalogueSection[], comparison: string): AssemblyManifest {
  const manifest = parseManifest(raw);
  const known = new Map(catalogue.map(section => [section.id, section]));
  const unexpectedFiles = Object.keys(manifest.files).filter(file => !(personaFiles as readonly string[]).includes(file));
  if (unexpectedFiles.length > 0) {
    throw new Error(`assembly manifest contains unknown output files: ${unexpectedFiles.join(', ')}`);
  }
  assertSelectableFileCoverage(catalogue);
  const nonSelectableSelections: string[] = [];
  for (const file of personaFiles) {
    const ids = manifest.files[file];
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new Error(`assembly manifest output file is empty: ${file}`);
    }
    const seen = new Set<string>();
    let activeParent: string | undefined;
    let lastUnitIndex = 0;
    for (const id of ids) {
      if (typeof id !== 'string' || !known.has(id)) {
        throw new Error(`assembly manifest references unknown section id: ${String(id)}`);
      }
      if (seen.has(id)) {
        throw new Error(`assembly manifest selects section more than once: ${id}`);
      }
      seen.add(id);
      if (known.get(id)?.file !== file) {
        throw new Error(`assembly manifest section ${id} belongs to ${known.get(id)?.file}, not ${file}`);
      }
      const section = known.get(id);
      if (section && !section.selectable) {
        const quotes = section.grounding.nonGroundedQuotes
          .map(quote => `${quote.status}: 「${quote.text}」`)
          .join('; ');
        nonSelectableSelections.push(`${id} (${quotes})`);
      }
      if (known.get(id)?.headingPath === '(preamble)' && ids[0] !== id) {
        throw new Error(`assembly manifest preamble must be first in ${file}`);
      }
      if (section?.unitType === 'subsection') {
        const parent = section.parentHeadId;
        if (!parent || !seen.has(parent)) {
          throw new Error(`assembly manifest subsection requires its parent head selected first: ${id}`);
        }
        const immediatelyAfterParent = ids[ids.indexOf(id) - 1] === parent;
        const contiguousSibling = activeParent === parent;
        if (!immediatelyAfterParent && !contiguousSibling) {
          throw new Error(`assembly manifest subsections must be contiguous after their parent head: ${id}`);
        }
        if (activeParent === parent && section.unitIndex <= lastUnitIndex) {
          throw new Error(`assembly manifest subsections are out of source order: ${id}`);
        }
        activeParent = parent;
        lastUnitIndex = section.unitIndex;
      } else {
        activeParent = section?.unitType === 'head' ? section.id : undefined;
        lastUnitIndex = 0;
      }
    }
  }
  if (nonSelectableSelections.length > 0) {
    throw new Error(`assembly manifest selects non-selectable sections with ungrounded quotes: ${nonSelectableSelections.join(' | ')}`);
  }
  const skillFirst = manifest.files['SKILL.md'][0];
  if (known.get(skillFirst)?.headingPath !== '(preamble)') {
    throw new Error('assembly manifest SKILL.md must begin with a candidate preamble/frontmatter section');
  }
  const expectedIds = disagreementIds(comparison);
  const resolved = new Set<string>();
  for (const resolution of manifest.resolutions) {
    if (!resolution || typeof resolution !== 'object') {
      throw new Error('assembly manifest contains an invalid disagreement resolution');
    }
    const item = resolution as Record<string, unknown>;
    for (const field of ['id', 'category', 'selected', 'rejected', 'sourceBasis']) {
      if (typeof item[field] !== 'string' || !(item[field] as string).trim()) {
        throw new Error(`assembly manifest resolution is missing ${field}`);
      }
    }
    if (!Array.isArray(item.candidateLocations) || item.candidateLocations.some(location => typeof location !== 'string' || !location.trim())) {
      throw new Error(`assembly manifest resolution ${String(item.id)} is missing candidateLocations`);
    }
    if (resolved.has(item.id as string)) {
      throw new Error(`assembly manifest resolves disagreement more than once: ${item.id as string}`);
    }
    resolved.add(item.id as string);
  }
  const missing = expectedIds.filter(id => !resolved.has(id));
  if (missing.length > 0) {
    throw new Error(`assembly manifest omits disagreement resolutions: ${missing.join(', ')}`);
  }
  const unexpected = [...resolved].filter(id => !expectedIds.includes(id));
  if (unexpected.length > 0) {
    throw new Error(`assembly manifest resolves unknown disagreements: ${unexpected.join(', ')}`);
  }
  return manifest;
}

function assertSelectableFileCoverage(catalogue: CatalogueSection[]): void {
  for (const file of personaFiles) {
    if (!catalogue.some(section => section.file === file && section.selectable)) {
      throw new Error(`assembly cannot produce ${file}: all candidate sections are non-selectable because of ungrounded quotes`);
    }
  }
}

async function writeAssembly(outDir: string, rawAssemblyPath: string, catalogue: CatalogueSection[], comparison: string): Promise<AssemblyManifest> {
  const manifest = validateAssemblyManifest(await readFile(rawAssemblyPath, 'utf8'), catalogue, comparison);
  const known = new Map(catalogue.map(section => [section.id, section]));
  for (const file of personaFiles) {
    const content = manifest.files[file].map(id => known.get(id)?.original ?? '').join('');
    const outputPath = join(outDir, file);
    await mkdir(join(outputPath, '..'), { recursive: true });
    await writeFile(outputPath, content, 'utf8');
  }
  return manifest;
}

/**
 * A final file may combine whole Markdown sections from either candidate, but
 * cannot introduce or rewrite a section. This is deliberately stricter than a
 * prompt instruction: a model-produced synthesis must have mechanical lineage.
 */
async function verifySectionLineage(options: {
  outDir: string;
  claudeDir: string;
  codexDir: string;
}): Promise<CasebookMapping[]> {
  const [finalSections, claudeSections, codexSections] = await Promise.all([
    bundleSections(options.outDir),
    bundleSections(options.claudeDir),
    bundleSections(options.codexDir),
  ]);
  const sources = [
    { name: 'claude', sections: claudeSections },
    { name: 'codex', sections: codexSections },
  ];
  const mappings: CasebookMapping[] = [];
  for (const finalSection of finalSections) {
    const matched = sources.filter(source => source.sections.some(candidate =>
      candidate.file === finalSection.file && candidate.body === finalSection.body,
    ));
    if (matched.length === 0) {
      throw new Error(`assembly section is not a verbatim selection from either candidate: ${finalSection.file} / ${finalSection.heading}`);
    }
    if (finalSection.file !== 'references/casebook.md') {
      continue;
    }
    const entry = extractCaseId(finalSection.heading);
    if (!entry) {
      continue;
    }
    const idMatches = matched.filter(source => source.sections.some(candidate => {
      if (candidate.file !== 'references/casebook.md') {
        return false;
      }
      const candidateEntry = extractCaseId(candidate.heading);
      return candidateEntry?.id === entry.id && candidateEntry.title === entry.title;
    }));
    if (idMatches.length === 0) {
      throw new Error(`assembly casebook entry ${entry.id} (${entry.title}) has no candidate ID/heading mapping`);
    }
    mappings.push({ id: entry.id, heading: entry.title, sources: idMatches.map(source => source.name) });
  }
  return mappings;
}

function renderLedger(manifest: AssemblyManifest, comparison: string, grounding: Awaited<ReturnType<typeof groundQuotes>>, mappings: CasebookMapping[], catalogue: CatalogueSection[]): string {
  const ledger = manifest.resolutions.length === 0
    ? 'No disagreements were reported.'
    : manifest.resolutions.map(item => `- **${item.id}** (${item.category})\n  - Candidate locations: ${item.candidateLocations.join('; ')}\n  - Selected: ${item.selected}\n  - Rejected: ${item.rejected}\n  - Source basis: ${item.sourceBasis}`).join('\n');
  const rows = mappings.length === 0
    ? '| — | No casebook entries | — |'
    : mappings.map(mapping => `| ${mapping.id} | ${mapping.heading.replace(/\|/g, '\\|')} | ${mapping.sources.join(', ')} |`).join('\n');
  const excluded = catalogue.filter(section => !section.selectable);
  const excludedRows = excluded.length === 0
    ? '| — | No sections were excluded for quote grounding. | — | — |'
    : excluded.flatMap(section => section.grounding.nonGroundedQuotes.map(quote =>
      `| ${section.id} | ${section.headingPath.replace(/\|/gu, '\\|')} | ${quote.status} | ${quote.text.replace(/\|/gu, '\\|')} |`,
    )).join('\n');
  return `# Cross-distillation record

## Resolution ledger supplied by assembler

${ledger}

## Complete comparison input

The comparison below is preserved verbatim so every reported disagreement remains visible even if its resolution wording is terse above.

\`\`\`json
${comparison.trim()}
\`\`\`

## Mechanical verification

- Assembly policy: every Markdown section is an exact selection from a Claude or Codex candidate; no free rewriting is accepted.
- Quote policy: every extracted quote must be exactly grounded in the supplied source materials.
- Grounded quotes: ${grounding.grounded}/${grounding.total}

### Casebook traceability

| ID | Final heading | Candidate run(s) |
|---|---|---|
${rows}

## Sections excluded for ungrounded quotes

These candidate sections were retained as correction material but were unavailable to the manifest because the strict quote gate accepts exact source quotations only. Their text was not edited.

| Section ID | Heading path | Class | Quote (truncated) |
|---|---|---|---|
${excludedRows}
`;
}

function assertComparison(value: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('comparison output is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('comparison output is not a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  for (const key of ['agreements', 'disagreements']) {
    if (!record[key] || typeof record[key] !== 'object') {
      throw new Error(`comparison output is missing ${key}`);
    }
  }
  for (const category of ['mentalModels', 'heuristics', 'voice', 'boundaries', 'casebookEntries']) {
    if (!Array.isArray((record.agreements as Record<string, unknown>)[category])) {
      throw new Error(`comparison output is missing agreements.${category}`);
    }
    if (!Array.isArray((record.disagreements as Record<string, unknown>)[category])) {
      throw new Error(`comparison output is missing disagreements.${category}`);
    }
    for (const item of (record.disagreements as Record<string, unknown>)[category] as unknown[]) {
      if (!item || typeof item !== 'object' || typeof (item as Record<string, unknown>).id !== 'string') {
        throw new Error(`comparison disagreement ${category} is missing a stable id`);
      }
    }
  }
}

function disagreementIds(comparison: string): string[] {
  const parsed = JSON.parse(comparison) as { disagreements: Record<string, Array<{ id: string }>> };
  return Object.values(parsed.disagreements).flat().map(item => item.id);
}

export async function verifyAssembly(options: {
  outDir: string;
  sourcesDir: string;
  claudeDir: string;
  codexDir: string;
  rawAssemblyPath: string;
  comparisonPath: string;
  templateDir?: string;
  targetName?: string;
}): Promise<void> {
  const rawAssembly = await readFile(options.rawAssemblyPath, 'utf8');
  const comparison = await readFile(options.comparisonPath, 'utf8');
  assertComparison(comparison);
  const catalogue = await buildSectionCatalogue({
    claudeDir: options.claudeDir,
    codexDir: options.codexDir,
    sourcesDir: options.sourcesDir,
    ...(options.templateDir ? { templateDir: options.templateDir } : {}),
    ...(options.targetName ? { targetName: options.targetName } : {}),
  });
  const manifest = validateAssemblyManifest(rawAssembly, catalogue, comparison);
  const mappings = await verifySectionLineage(options);
  const grounding = await groundQuotes({
    outDir: options.outDir,
    sourcesDir: options.sourcesDir,
    ...(options.templateDir ? { templateDir: options.templateDir } : {}),
    ...(options.targetName ? { targetName: options.targetName } : {}),
  });
  if (hasQuoteVerificationFailure(grounding)) {
    throw new Error(`assembly quote verification failed: ${grounding.ungrounded} ungrounded, ${grounding.nearMatch} near-match`);
  }
  await writeFile(join(options.outDir, 'CROSS-DISTILL.md'), renderLedger(manifest, comparison, grounding, mappings, catalogue), 'utf8');
}

export async function crossDistill(options: {
  target: string;
  focus: string;
  tier: string;
  sourcesDir: string;
  outDir: string;
  runner: NuwaRunner;
  invoker: WrapperModelInvoker;
  /** Bundled Nuwa skill text used to identify its own instructions. */
  templateDir?: string;
  /** Run and persist only the Codex leg.  A later ordinary invocation resumes
   * with Claude and the wrapper phases without rerunning this completed leg. */
  codexOnly?: boolean;
  /** Operator reset of one leg: a deterministic gate failure is terminal. */
  redistillProvider?: 'claude' | 'codex';
  outputLanguage?: 'ja' | string;
}): Promise<WrapperState> {
  await mkdir(options.outDir, { recursive: true });
  const initial: WrapperState = {
    version: 1,
    target: options.target,
    focus: options.focus,
    tier: options.tier,
    sourcesDir: options.sourcesDir,
    outDir: options.outDir,
    assemblyMethod: ASSEMBLY_METHOD,
    steps: options.codexOnly ? [step('skill:codex')] : [
      step('skill:claude'), step('skill:codex'), step('compare'),
      step('review:claude'), step('review:codex'), step('assemble'), step('verify'),
    ],
  };
  const path = stateFile(options.outDir);
  const state = await loadWrapperState(path, initial);
  if (!options.codexOnly) {
    // A --codex-only run owns the completed first leg.  Expand its durable
    // state in place; never rerun a completed Codex step just to restore the
    // normal Claude-led pipeline.
    const existing = new Map(state.steps.map(item => [item.id, item]));
    const normalOrder = ['skill:claude', 'skill:codex', 'compare', 'review:claude', 'review:codex', 'assemble', 'verify'];
    if (state.steps.length !== normalOrder.length || normalOrder.some(id => !existing.has(id))) {
      state.steps = normalOrder.map(id => existing.get(id) ?? step(id));
    }
  }
  migrateAssemblyState(state);
  // A failed mechanical verification is repairable only by reassembling from
  // the existing candidate files. Keep its exact error as input to assembly;
  // do not let a failed verify be treated as an accepted partial output.
  const failedVerify = state.steps.find(item => item.id === 'verify' && item.status === 'failed');
  const verificationRepair = !state.stopped && failedVerify
    ? (failedVerify.error ?? 'previous mechanical verification failed')
    : undefined;
  const failedAssembly = state.steps.find(item => item.id === 'assemble' && item.status === 'failed');
  const assemblyRepair = !state.stopped && failedAssembly
    ? (failedAssembly.error ?? 'previous assembly manifest validation failed')
    : undefined;
  if (verificationRepair) {
    const assembleStep = state.steps.find(item => item.id === 'assemble');
    if (!assembleStep) {
      throw new Error('cannot repair a failed verify without an assemble step');
    }
    assembleStep.status = 'pending';
    delete assembleStep.started_at;
    delete assembleStep.ended_at;
    delete assembleStep.error;
  }
  const resumeSkillSteps = new Set(state.steps
    .filter(item => item.id.startsWith('skill:') && (item.status === 'running' || item.status === 'checkpoint' || item.attempts > 0))
    .map(item => item.id));
  const completed = new Map(state.steps.filter(item => item.status === 'completed').map(item => [item.id, item]));
  const claudeDir = completed.get('skill:claude')?.outputPath ?? join(options.outDir, 'claude');
  const codexDir = completed.get('skill:codex')?.outputPath ?? join(options.outDir, 'codex');
  const sourceBundle = await readSources(options.sourcesDir);
  const candidateBundle = async (provider: 'claude' | 'codex') => readBundle(provider === 'claude' ? claudeDir : codexDir);
  const runSkill = async (provider: 'claude' | 'codex', output: string) => {
    const stepId = `skill:${provider}`;
    const request = {
      target: options.target,
      focus: options.focus,
      tier: options.tier,
      sourcesDir: options.sourcesDir,
      outDir: output,
      provider,
      outputLanguage: options.outputLanguage ?? 'ja',
    };
    const finish = async (result: { outDir: string }) => {
      if ((options.outputLanguage ?? 'ja') === 'ja') {
        try {
          await assertJapanesePersonaOutput(result.outDir);
        } catch (error) {
          if (options.redistillProvider === provider) {
            throw new WrapperImmediateStopError(error instanceof Error ? error.message : String(error));
          }
          throw error;
        }
      }
      return result;
    };
    if (resumeSkillSteps.has(stepId)) {
      return finish(await options.runner.resume(request));
    }
    return finish(await options.runner.run(request));
  };
  const comparePath = join(options.outDir, 'CROSS-COMPARE.json');
  const assemblyPath = join(options.outDir, 'CROSS-ASSEMBLY.raw.md');
  const handlers: Record<string, () => Promise<string | void>> = {
    'skill:claude': async () => (await runSkill('claude', claudeDir)).outDir,
    'skill:codex': async () => (await runSkill('codex', codexDir)).outDir,
    compare: async () => {
      await options.invoker.invoke({
        provider: 'codex',
        outputPath: comparePath,
        prompt: `You are comparing two independently generated, unmodified huashu-nuwa persona skills. Read the supplied source-material contents and both candidate outputs. Return ONLY valid JSON with this exact shape: {"agreements":{"mentalModels":[],"heuristics":[],"voice":[],"boundaries":[],"casebookEntries":[]},"disagreements":{"mentalModels":[],"heuristics":[],"voice":[],"boundaries":[],"casebookEntries":[]}}. Every disagreement item must be an object with a unique stable "id", candidate location(s), claim, and source-support assessment. Each agreement item must name candidate locations, claim, and source-support assessment. Do not add claims.\n\nSOURCE MATERIALS (contents):\n${sourceBundle}\n\nCLAUDE CANDIDATE:\n${await candidateBundle('claude')}\n\nCODEX CANDIDATE:\n${await candidateBundle('codex')}`,
      });
      assertComparison(await readFile(comparePath, 'utf8'));
      return comparePath;
    },
    'review:claude': async () => {
      const output = join(options.outDir, 'REVIEW-claude.md');
      await options.invoker.invoke({
        provider: 'claude',
        outputPath: output,
        prompt: `Independently blind-review the following candidate persona skill against the supplied source-material contents. Do not infer or name the candidate's provider. List only unsupported or contradicted claims, each with exact candidate file/section location and source location; if none, say "No unsupported or contradicted claims found." Do not rewrite the skill.\n\nSOURCE MATERIALS (contents):\n${sourceBundle}\n\nCANDIDATE:\n${await candidateBundle('codex')}`,
      });
      return output;
    },
    'review:codex': async () => {
      const output = join(options.outDir, 'REVIEW-codex.md');
      await options.invoker.invoke({
        provider: 'codex',
        outputPath: output,
        prompt: `Independently blind-review the following candidate persona skill against the supplied source-material contents. Do not infer or name the candidate's provider. List only unsupported or contradicted claims, each with exact candidate file/section location and source location; if none, say "No unsupported or contradicted claims found." Do not rewrite the skill.\n\nSOURCE MATERIALS (contents):\n${sourceBundle}\n\nCANDIDATE:\n${await candidateBundle('claude')}`,
      });
      return output;
    },
    assemble: async () => {
      const [comparison, claudeReview, codexReview] = await Promise.all([
        readFile(comparePath, 'utf8'),
        readFile(join(options.outDir, 'REVIEW-claude.md'), 'utf8'),
        readFile(join(options.outDir, 'REVIEW-codex.md'), 'utf8'),
      ]);
      const catalogue = await buildSectionCatalogue({
        claudeDir,
        codexDir,
        sourcesDir: options.sourcesDir,
        ...(options.templateDir ? { templateDir: options.templateDir } : {}),
        targetName: options.target,
      });
      state.assemblyExclusions = catalogue
        .filter(section => !section.selectable)
        .map(section => ({ id: section.id, headingPath: section.headingPath, quotes: section.grounding.nonGroundedQuotes }));
      assertSelectableFileCoverage(catalogue);
      const catalogueForPrompt = catalogue.map(({ original, ...section }) => section);
      await options.invoker.invoke({
        provider: 'codex',
        outputPath: assemblyPath,
        prompt: `Create a cross-distilled persona by selecting whole candidate sections ONLY through the catalogue IDs below. Never write candidate content in your response. Exclude sections the reviews identify as unsupported or contradicted, and resolve every CROSS-COMPARE disagreement. Sections whose grounding annotation says "selectable": false may not be chosen; they contain a quote class that the strict verification gate rejects. Return ONLY valid JSON in exactly this form: {"files":{"SKILL.md":["claude:SKILL.md#01"],"references/casebook.md":["claude:references/casebook.md#01"],"references/voice.md":["claude:references/voice.md#01"]},"resolutions":[{"id":"stable disagreement id","category":"comparison category","candidateLocations":["candidate locations"],"selected":"selected result","rejected":"rejected result","sourceBasis":"source basis"}]}. Each output list must be non-empty. SKILL.md must begin with a selected candidate preamble/frontmatter section. The ids, order, and resolution entries are the complete response; no Markdown fences or prose.${assemblyRepair ? `\n\nPREVIOUS ASSEMBLY MANIFEST FAILURE (return corrected JSON only):\n${assemblyRepair}` : ''}${verificationRepair ? `\n\nPREVIOUS MECHANICAL VERIFICATION FAILURE (return corrected JSON only):\n${verificationRepair}` : ''}\n\nSECTION CATALOGUE:\n${JSON.stringify(catalogueForPrompt, null, 2)}\n\nSOURCE MATERIALS (contents):\n${sourceBundle}\n\nCLAUDE CANDIDATE:\n${await candidateBundle('claude')}\n\nCODEX CANDIDATE:\n${await candidateBundle('codex')}\n\nCROSS-COMPARE:\n${comparison}\n\nBLIND REVIEW OF CANDIDATE A:\n${claudeReview}\n\nBLIND REVIEW OF CANDIDATE B:\n${codexReview}`,
      });
      await writeAssembly(options.outDir, assemblyPath, catalogue, comparison);
      return assemblyPath;
    },
    verify: async () => {
      await verifyAssembly({
        outDir: options.outDir,
        sourcesDir: options.sourcesDir,
        claudeDir,
        codexDir,
        rawAssemblyPath: assemblyPath,
        comparisonPath: comparePath,
        ...(options.templateDir ? { templateDir: options.templateDir } : {}),
        targetName: options.target,
      });
      return join(options.outDir, 'CROSS-DISTILL.md');
    },
  };
  return runPersistedSteps(path, state, handlers);
}
