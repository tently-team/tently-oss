/**
 * Locating a declaration's block in source text, without a parser. The graph
 * gives exact line ranges for the code after the PR; the code before it was
 * never indexed, so `read_symbol`'s old version finds the declaration by name and
 * follows its braces (or, for indentation-scoped languages, its indentation).
 */

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The 1-based line where `name` is declared in `text`, or undefined. Exported
 * declarations win over others; then functions/classes over variables over
 * methods and object members.
 */
export function findDeclaration(text: string, name: string): number | undefined {
  const n = escapeRegex(name);
  const patterns = [
    `^\\s*export\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|class|interface|type|enum|const|let|var)\\s+${n}\\b`,
    `^\\s*(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|class|interface|type|enum)\\s+${n}\\b`,
    `^\\s*(?:const|let|var)\\s+${n}\\b`,
    `^\\s*(?:def|class|func|fn|pub\\s+fn)\\s+${n}\\b`,
    `^\\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\\s+)*${n}\\s*(?:<[^>]*>)?\\s*\\(`,
    `^\\s*${n}\\s*[:=]\\s*(?:async\\s*)?(?:function\\b|\\(|[A-Za-z_$][\\w$]*\\s*=>)`,
  ].map((p) => new RegExp(p));
  const lines = text.split('\n');
  for (const re of patterns) {
    const i = lines.findIndex((l) => re.test(l));
    if (i >= 0) return i + 1;
  }
  return undefined;
}

/**
 * The 1-based last line of the block that starts at `startLine`: brace-matched
 * (skipping strings and comments) when the declaration opens a brace within a few
 * lines, otherwise by indentation (Python-style). Capped at `maxLines`.
 */
export function blockEnd(text: string, startLine: number, maxLines = 400): number {
  const lines = text.split('\n');
  const last = Math.min(lines.length, startLine - 1 + maxLines);
  let depth = 0;
  let opened = false;
  let inBlockComment = false;
  for (let i = startLine - 1; i < last; i++) {
    const line = lines[i] ?? '';
    let quote: string | null = null;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      const next = line[j + 1];
      if (inBlockComment) {
        if (c === '*' && next === '/') {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (quote) {
        if (c === '\\') j++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '/' && next === '/') break;
      if (c === '/' && next === '*') {
        inBlockComment = true;
        j++;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '{' || c === '(' || c === '[') {
        depth++;
        if (c === '{') opened = true;
      } else if (c === '}' || c === ')' || c === ']') {
        depth--;
        if (opened && depth <= 0) return i + 1;
      }
    }
    // A one-line declaration with no block (`type X = …;`, `const x = 1;`).
    if (!opened && depth <= 0 && /;\s*$/.test(line)) return i + 1;
    // No brace in the first lines: an indentation-scoped language.
    if (!opened && i - (startLine - 1) >= 3) return indentEnd(lines, startLine, last);
  }
  return last;
}

/** The last line indented deeper than the declaration at `startLine`. */
function indentEnd(lines: string[], startLine: number, last: number): number {
  const indent = (s: string) => s.length - s.trimStart().length;
  const base = indent(lines[startLine - 1] ?? '');
  let end = startLine;
  for (let i = startLine; i < last; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    if (indent(line) <= base) break;
    end = i + 1;
  }
  return end;
}

/** Lines `start..end` (1-based, inclusive) of `text`, each prefixed with its number. */
export function numbered(text: string, start: number, end: number): string {
  return text
    .split('\n')
    .slice(start - 1, end)
    .map((l, i) => `${start + i}\t${l}`)
    .join('\n');
}
