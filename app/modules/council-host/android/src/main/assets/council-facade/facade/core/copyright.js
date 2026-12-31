/** Count Unicode code points so supplementary characters do not count twice. */
export const VERBATIM_COPY_THRESHOLD = 80;
export const COPYRIGHT_PROMPT_DIRECTIVE = '既存著作物の創作的表現を長文で再生産しないでください。資料や会話の文章を長く逐語転載せず、要点を自分の言葉で説明し、引用は必要最小限にとどめてください。';
export function hasLongVerbatimOverlap(first, second) {
    if (first.length < VERBATIM_COPY_THRESHOLD || second.length < VERBATIM_COPY_THRESHOLD)
        return false;
    const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
    const characters = Array.from(shorter);
    const candidates = new Set();
    for (let start = 0; start + VERBATIM_COPY_THRESHOLD <= characters.length; start += 1) {
        const window = characters.slice(start, start + VERBATIM_COPY_THRESHOLD).join('');
        if (window.trim())
            candidates.add(window);
    }
    const source = Array.from(longer);
    for (let start = 0; start + VERBATIM_COPY_THRESHOLD <= source.length; start += 1) {
        if (candidates.has(source.slice(start, start + VERBATIM_COPY_THRESHOLD).join('')))
            return true;
    }
    return false;
}
