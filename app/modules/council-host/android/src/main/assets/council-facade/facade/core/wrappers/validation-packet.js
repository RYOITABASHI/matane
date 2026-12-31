export const VALIDATION_PACKET_TITLE = '# Shared holdout';
export const VALIDATION_PACKET_SECTIONS = [
    '## Holdout questions',
    '## Expected evidence',
    '## Task questions',
    '## Boundary questions',
];
const questionSections = [[0, 'H'], [2, 'T'], [3, 'B']];
const questionLabel = /^(?:#{3,6}\s+|[-+*]\s+|\d+[.)]\s+)?(?:\*\*)?([HTB]\d+)(?:\*\*)?(?=$|[\s:.：)—-])(?:\s*[:.：)—-])?(?:\*\*)?\s*(.*)$/u;
export function parseValidationPacket(raw) {
    const lines = raw.split(/\r?\n/u).map(line => line.trimEnd());
    const titleIndex = lines.findIndex(line => line.replace(/^\uFEFF/u, '') === VALIDATION_PACKET_TITLE);
    if (titleIndex < 0)
        throw new Error('Shared holdout packet is missing its exact title: # Shared holdout.');
    const body = lines.slice(titleIndex + 1);
    const sections = body.flatMap((line, index) => /^#{1,2}\s/u.test(line) ? [{ line, index }] : []);
    if (sections.length !== VALIDATION_PACKET_SECTIONS.length ||
        sections.some(({ line }, index) => line !== VALIDATION_PACKET_SECTIONS[index])) {
        throw new Error('Shared holdout packet must contain the four expected sections in order.');
    }
    if (body.slice(0, sections[0].index).some(Boolean)) {
        throw new Error('Shared holdout packet contains content before the Holdout questions section.');
    }
    const sectionContents = sections.map(({ index }, section) => body.slice(index + 1, sections[section + 1]?.index));
    if (!sectionContents[1].some(Boolean))
        throw new Error('Shared holdout packet is missing expected evidence.');
    const questionIds = [];
    const answerSections = [];
    for (const [section, prefix] of questionSections) {
        let number = 0;
        let questionText = [];
        const heading = VALIDATION_PACKET_SECTIONS[section];
        for (const line of sectionContents[section]) {
            const match = questionLabel.exec(line.trim());
            if (match) {
                if (number > 0 && !questionText.some(line => line.trim())) {
                    throw new Error(`Shared holdout question ${prefix}${number} has no text.`);
                }
                const expected = `${prefix}${++number}`;
                if (match[1] !== expected)
                    throw new Error(`Expected shared holdout question ${expected} in ${heading}.`);
                questionIds.push(expected);
                questionText = [match[2]];
            }
            else if (number > 0) {
                questionText.push(line);
            }
            else if (line.trim()) {
                throw new Error(`Expected shared holdout question ${prefix}1 in ${heading}.`);
            }
        }
        if (number === 0 || !questionText.some(line => line.trim())) {
            throw new Error(`Shared holdout question ${prefix}${number || 1} has no text.`);
        }
        answerSections.push(`${heading}\n\n${sectionContents[section].join('\n').trim()}`);
    }
    return {
        markdown: `${[VALIDATION_PACKET_TITLE, ...body].join('\n').trimEnd()}\n`,
        questionsMarkdown: answerSections.join('\n\n'),
        questionIds,
    };
}
