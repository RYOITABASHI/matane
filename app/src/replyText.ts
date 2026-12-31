/**
 * Persona replies sometimes cite the distilled skill's own files, e.g.
 * `[確認書](references/sources/02-書簡.txt#L405)`. Those paths mean nothing to the user and point at
 * nothing they can open, so the path is always dropped; the cited label is kept as a plain
 * citation, or dropped too when the user turned source display off.
 */
const INTERNAL_PATH = String.raw`(?:\.\/)?references\/[^\s)）\]` + '`' + String.raw`]+`;

export function cleanReplyText(text: string, showSources = true): string {
  return plainChatText(text
    .replace(new RegExp(String.raw`[ \t]*\[([^\]\n]+)\]\(${INTERNAL_PATH}\)`, 'g'),
      (_, label: string) => showSources ? `（${label}）` : '')
    .replace(new RegExp(String.raw`\s*[（(]\s*${INTERNAL_PATH}\s*[)）]`, 'g'), '')
    .replace(new RegExp(String.raw`[ \t]*\x60${INTERNAL_PATH}\x60`, 'g'), '')
    .replace(new RegExp(String.raw`[ \t]*${INTERNAL_PATH}`, 'g'), ''));
}

/**
 * Chat bubbles show plain conversation, as in a messenger: Markdown markup, code blocks and shell
 * commands that a CLI-backed model sometimes emits are removed; emoji and ordinary punctuation stay.
 */
export function plainChatText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    // Fenced code blocks are commands or code, never conversation.
    .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$\n?/gm, '')
    .replace(/^[ \t]*(```|~~~)[^\n]*$/gm, '')
    // Shell prompts left on a line of their own.
    .replace(/^[ \t]*[$>#][ \t]+(?:cd|ls|cat|rg|grep|sed|python3?|node|npm|git|bash|sh)\b.*$/gm, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^>\n]*>/gi, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1・')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1$2')
    .replace(/~~(?=\S)([^~\n]*?\S)~~/g, '$1')
    .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, '$1（$2）')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A persona reply without the facade's "name（AI生成）" heading; still raw, cleaned when shown. */
export function stripReplyHeading(raw: string, name?: string): string {
  const prefix = `${name}（AI生成）\n\n`;
  return name !== undefined && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}
