export type MaterialOrigin = 'pasted_text' | 'file';

export interface NuwaMaterial {
  id: string;
  name: string;
  text: string;
  type: string;
  origin: MaterialOrigin;
  created_at: string;
}

export interface NuwaMaterialProvenance {
  type: 'user-materials';
  count: number;
  characters: number;
  created_at: string;
  items: {
    name: string;
    type: string;
    origin: MaterialOrigin;
    characters: number;
    created_at: string;
  }[];
}

const textColumn = /(?:^|[_\s-])(text|content|body|message|post|comment|caption|transcript|本文|内容|投稿|発言)(?:$|[_\s-])/iu;

function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'");
}

function stringsFromValue(value: unknown, result: string[]): void {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text) result.push(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) stringsFromValue(item, result);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) stringsFromValue(item, result);
  }
}

function stringsFromJavaScript(raw: string): string[] {
  const strings: string[] = [];
  const literals = /(["'`])((?:\\.|(?!\1)[\s\S])*)\1/gu;
  for (const match of raw.matchAll(literals)) {
    const source = match[2];
    let value = source;
    try {
      value = JSON.parse(`"${source.replace(/"/gu, '\\"')}"`);
    } catch {
      value = source.replace(/\\([\\'"`nrt])/gu, (_, escaped: string) => ({ n: '\n', r: '\r', t: '\t' }[escaped] ?? escaped));
    }
    if (value.trim()) strings.push(value.trim());
  }
  return strings;
}

function parseCsvRow(row: string): string[] {
  const cells: string[] = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < row.length; index += 1) {
    const character = row[index];
    if (character === '"') {
      if (quoted && row[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === ',' && !quoted) {
      cells.push(value.trim());
      value = '';
    } else {
      value += character;
    }
  }
  cells.push(value.trim());
  return cells;
}

function stringsFromCsv(raw: string): string[] {
  const rows = raw.split(/\r?\n/u).filter(row => row.trim());
  if (rows.length === 0) return [];
  const headers = parseCsvRow(rows[0]);
  const indices = headers
    .map((header, index) => textColumn.test(header) ? index : -1)
    .filter(index => index >= 0);
  const selected = indices.length > 0 ? indices : headers.map((_, index) => index);
  const values: string[] = [];
  for (const row of rows.slice(1)) {
    const cells = parseCsvRow(row);
    for (const index of selected) {
      const value = cells[index]?.trim();
      if (value) values.push(value);
    }
  }
  return values;
}

/**
 * Turns a supported picked file into the text corpus the bundled skill reads. It intentionally
 * never limits content: the skill's own pass conditions decide whether the corpus is sufficient.
 */
export function extractMaterialText(name: string, raw: string): string {
  const extension = name.toLowerCase().split('.').pop();
  if (extension === 'html' || extension === 'htm') {
    return decodeHtml(raw.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/giu, ' ').replace(/<[^>]*>/gu, ' ')).replace(/\s+/gu, ' ').trim();
  }
  if (extension === 'json') {
    try {
      const values: string[] = [];
      stringsFromValue(JSON.parse(raw), values);
      return values.join('\n');
    } catch {
      return raw;
    }
  }
  if (extension === 'js') return stringsFromJavaScript(raw).join('\n');
  if (extension === 'csv') return stringsFromCsv(raw).join('\n');
  return raw;
}

export function materialCharacterCount(materials: readonly Pick<NuwaMaterial, 'text'>[]): number {
  return materials.reduce((total, material) => total + material.text.length, 0);
}

export function materialProvenance(materials: readonly NuwaMaterial[], createdAt = new Date().toISOString()): NuwaMaterialProvenance {
  return {
    type: 'user-materials',
    count: materials.length,
    characters: materialCharacterCount(materials),
    created_at: createdAt,
    items: materials.map(material => ({
      name: material.name,
      type: material.type,
      origin: material.origin,
      characters: material.text.length,
      created_at: material.created_at,
    })),
  };
}

export function replaceMaterial(materials: readonly NuwaMaterial[], replacement: NuwaMaterial): NuwaMaterial[] {
  const found = materials.some(material => material.id === replacement.id);
  return found
    ? materials.map(material => material.id === replacement.id ? replacement : material)
    : [...materials, replacement];
}
