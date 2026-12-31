import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { COPYRIGHT_PROMPT_DIRECTIVE } from './core/copyright.js';
export const NUWA_VERSION = '2.0.2';
export const NUWA_PROVENANCE = '花叔 / https://github.com/alchaincyf/nuwa-skill';
export const NUWA_PHASES = ['定题', '先验快照', '采集・封存', '提炼', '成形', '验证'];
const phaseFiles = {
    '定题': ['target.json'],
    '先验快照': ['references/research/00-prior.md'],
    '采集・封存': ['references/research/holdout.md'],
    '成形': ['SKILL.md', 'references/casebook.md', 'references/voice.md'],
    '验证': ['FIDELITY.md'],
};
function anyFile(out, files) {
    return files.some(file => existsSync(join(out, file)));
}
function allFiles(out, files) {
    return files.every(file => existsSync(join(out, file)));
}
function hasExtractionNotes(out) {
    const research = join(out, 'references', 'research');
    if (!existsSync(research))
        return false;
    return readdirSync(research, { withFileTypes: true }).some(entry => entry.isFile() && /(?:extract|extraction|提炼|increment|招式|模型)/iu.test(entry.name));
}
/** Derives progress only from persisted Nuwa artifacts, never from model prose. */
export function phaseOfDraft(out) {
    if (anyFile(out, phaseFiles['验证']))
        return '验证';
    if (anyFile(out, phaseFiles['成形']))
        return '成形';
    if (hasExtractionNotes(out))
        return '提炼';
    if (anyFile(out, phaseFiles['采集・封存']) || researchRouteCount(out) > 0)
        return '采集・封存';
    if (anyFile(out, phaseFiles['先验快照']))
        return '先验快照';
    return '定题';
}
export function researchRouteCount(out) {
    const research = join(out, 'references', 'research');
    if (!existsSync(research))
        return 0;
    return readdirSync(research, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^0[1-6][-_].+\.md$/u.test(entry.name)).length;
}
/**
 * The skill researches at least three routes (著作・对话・决策) in the 快速 tier and all six
 * otherwise. A 快速 run may add a route beyond its minimum (seen on device: a fourth file for
 * criticism and disputed points), which still completes the phase.
 */
export function expectedResearchRoutes(tier) {
    return tier === '快速' ? 3 : 6;
}
export function hasResearchCheckpointArtifacts(out, tier) {
    return existsSync(join(out, 'references', 'research', '00-prior.md')) &&
        existsSync(join(out, 'references', 'research', 'holdout.md')) &&
        researchRouteCount(out) >= expectedResearchRoutes(tier) &&
        !hasExtractionNotes(out) &&
        !existsSync(join(out, 'SKILL.md'));
}
export function nextPhase(out) {
    const current = NUWA_PHASES.indexOf(phaseOfDraft(out));
    return NUWA_PHASES[Math.min(current + 1, NUWA_PHASES.length - 1)];
}
export function phaseStates(out, state) {
    const detected = phaseOfDraft(out);
    const detectedIndex = NUWA_PHASES.indexOf(detected);
    const activeIndex = NUWA_PHASES.indexOf(state.phase);
    return NUWA_PHASES.map((phase, index) => {
        const failures = state.failures[phase] ?? 0;
        const stopped = state.status === 'stopped' && phase === state.phase;
        const running = state.status === 'running' && phase === state.phase;
        const complete = index < detectedIndex ||
            (phase === '验证' && existsSync(join(out, 'FIDELITY.md'))) ||
            (phase === '成形' && allFiles(out, phaseFiles['成形'])) ||
            (phase === '采集・封存' && state.status === 'checkpoint') ||
            (state.status === 'completed' && index <= detectedIndex);
        return {
            phase,
            status: stopped ? 'stopped' : running ? 'running' : complete ? 'done' : 'not_started',
            failures,
            ...(stopped ? { reason: state.stopped_reason ?? '同じ工程が2回失敗しました。' } : {}),
        };
    });
}
export function placeMaterials(out, materials) {
    const dir = join(out, 'references', 'sources');
    mkdirSync(dir, { recursive: true });
    return materials.map((material, index) => {
        const stem = basename(material.name).replace(/[^\p{L}\p{N}._-]+/gu, '_') || `material-${index + 1}.txt`;
        const safe = stem;
        const path = join(dir, safe);
        writeFileSync(path, material.text, 'utf8');
        return path;
    });
}
export function provenanceForMaterials(materials) {
    const createdAt = new Date().toISOString();
    return {
        type: 'user-materials',
        count: materials.length,
        created_at: createdAt,
        items: materials.map(item => ({
            name: item.name,
            type: item.type ?? 'text/plain',
            created_at: item.created_at ?? createdAt,
            characters: item.text?.length ?? 0,
        })),
    };
}
export function recordFailure(state, phase, reason) {
    const failures = { ...state.failures, [phase]: (state.failures[phase] ?? 0) + 1 };
    const stop = (failures[phase] ?? 0) >= 2;
    return {
        ...state,
        phase,
        failures,
        status: stop ? 'stopped' : 'failed',
        ended_at: new Date().toISOString(),
        ...(stop ? { stopped_reason: `${phase}: ${reason}`, stopped: `${phase}: ${reason}` } : {}),
    };
}
function markdownSections(markdown, headings) {
    const lines = markdown.split(/\r?\n/u);
    const selected = [];
    let include = false;
    let level = 7;
    for (const line of lines) {
        const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
        if (heading) {
            const nextLevel = heading[1].length;
            const title = heading[2];
            if (headings.some(term => title.includes(term))) {
                include = true;
                level = nextLevel;
            }
            else if (include && nextLevel <= level) {
                include = false;
            }
        }
        if (include)
            selected.push(line);
    }
    return selected.join('\n').trim();
}
export function fidelityProfile(fidelity) {
    const blindSpots = markdownSections(fidelity, ['盲点', '盲区', '限界', '边界', '邊界', '申报', '申報']);
    const validation = markdownSections(fidelity, ['验证', '驗證', '任务测试', '封存题', '边界测试', '測試', '结果', '結果']);
    return {
        blind_spots: blindSpots || 'FIDELITY.md に盲点・限界の見出しがありません。',
        validation: validation || 'FIDELITY.md に検証要約の見出しがありません。',
    };
}
export function mapNuwaOutput(out, target) {
    const read = (file) => existsSync(join(out, file)) ? readFileSync(join(out, file), 'utf8') : '';
    const skill = read('SKILL.md');
    const casebook = read('references/casebook.md');
    const voice = read('references/voice.md');
    const fidelity = read('FIDELITY.md');
    const profile = fidelityProfile(fidelity);
    return {
        name: target.name,
        personality: skill,
        material: [casebook, voice].filter(Boolean).join('\n\n'),
        casebook,
        voice,
        blind_spots: profile.blind_spots,
        validation: profile.validation,
        provenance: NUWA_PROVENANCE,
    };
}
export function nuwaPrompt(target, out, resume = false) {
    const relativeSources = 'references/sources/';
    return [
        resume ? '前回のドラフトを読んで、この作成を続けてください。' : 'この作成を開始してください。',
        '$NUWA/SKILL.md を最初に読み、その手順・過关条件・窄桥をそのまま守ってください。要約・簡略化・再設計はしないでください。',
        `huashu-nuwa skill v${NUWA_VERSION} をそのまま使い、対象「${target.name}」、焦点「${target.focus}」、档位「${target.tier}」で実行してください。`,
        ...(target.webResearch ? [
            `$OUT/${relativeSources} にユーザー提供の素材があれば最初に読み、それを優先してください。`,
            'そのうえで SKILL.md の手順どおり Web で調査してください。本人の著作・書簡・発言記録などの一次資料を優先し、使った資料の URL を references に記録してください。',
            ...(target.subject === 'living' ? [
                '対象は存命の人物です。本人が公に発信した言葉（インタビュー、著書、公式の発信、公開の発言記録）だけを使ってください。',
                '私生活の詮索、噂、ゴシップ、未確認の情報、家族など第三者の個人情報は集めず、人格にも書かないでください。引用は短くとどめてください。',
            ] : [
                '対象は歴史上の人物です。存命の人物だと分かった場合は調査と作成を中止し、最終メッセージで「存命の人物のため、歴史上の人物としては作成できません」と報告してください。',
            ]),
        ] : [
            `素材は $OUT/${relativeSources} にあるユーザー提供物だけです。只用我给的素材。`,
            'WebSearch、WebFetch、web_search、外部取得は絶対に使わないでください。素材のない観点は「不足」と記録してください。',
        ]),
        COPYRIGHT_PROMPT_DIRECTIVE,
        '生成物はこのドラフト ($OUT) の内部に置き、成果物へ絶対パスを書かないでください。',
        'Phase 2 の唯一の中途確認では停止し、推翻・新增・矛盾・不足维度・次の提炼方向を最終メッセージで報告してください。',
        `このドラフトの絶対パスは実行上だけ ${out.replaceAll('\\', '/')} です。成果物には書かないでください。`,
    ].join('\n');
}
export function bundledSkillSha256(root) {
    const result = {};
    const visit = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory())
                visit(path);
            else
                result[relative(root, path).replaceAll('\\', '/')] = createHash('sha256').update(readFileSync(path)).digest('hex');
        }
    };
    visit(root);
    return result;
}
/** Stable SHA-256 over a skill tree, including paths, for before/after run checks. */
export function skillTreeSha256(root) {
    const hash = createHash('sha256');
    const files = bundledSkillSha256(root);
    for (const path of Object.keys(files).sort((left, right) => left.localeCompare(right))) {
        hash.update(`file\0${path}\0`);
        hash.update(files[path]);
    }
    return hash.digest('hex');
}
