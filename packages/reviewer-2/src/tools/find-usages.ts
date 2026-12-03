/**
 * FindUsagesTool — every line that uses a name, with a little context, production
 * code before tests. It answers "how do callers use what changed?" in one call,
 * where reading each caller's file costs a call per file and mostly unrelated code.
 * Results are capped and the summary says how many more exist, so a common name
 * steers the agent to narrow by `file` instead of flooding its context.
 */

import { numbered } from '../code-blocks.js';
import type { WorkspaceHit, WorkspacePort } from '../ports.js';
import { isCodeHit, isTestPath } from '../repo-facts.js';
import type { ReviewContext } from '../review-context.js';
import { type JsonSchema, type Tool, type ToolResult, err, ok } from './base.js';

/** Usages shown per call. */
export const MAX_USAGES = 30;
/** Lines of context on each side of a usage. */
const CONTEXT_LINES = 2;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class FindUsagesTool implements Tool {
  readonly name = 'find_usages';
  readonly description =
    'Find where a name is used across the repository: each line that mentions it as a ' +
    'whole word, with two lines of context on each side, production code before tests. ' +
    'Use it to see how callers use a changed function, value or type without reading ' +
    'their whole files. Pass `file` (a path or a directory prefix) to narrow it. Returns ' +
    'at most 30 usages; the summary says how many more exist.';
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The name to find, e.g. "mergeConfig".' },
      file: {
        type: 'string',
        description: 'Optional repo-relative file or directory prefix to search within.',
      },
    },
    required: ['name'],
  };

  /** Offered only with a workspace that can search (`WorkspacePort.grep`). */
  constructor(
    private readonly workspace: WorkspacePort,
    private readonly context?: ReviewContext,
  ) {}

  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) return err('missing name', 'find_usages requires a name');
    const scope = typeof args.file === 'string' ? args.file.trim().replace(/^\.\//, '') : '';

    if (!this.workspace.grep) return err('search unavailable', 'this workspace cannot search');
    let hits: WorkspaceHit[];
    try {
      hits = await this.workspace.grep({
        pattern: `(^|[^\\w$])${escapeRegex(name)}($|[^\\w$])`,
        maxResults: 1000,
      });
    } catch (error) {
      return err('search failed', (error as Error).message);
    }
    hits = hits.filter(isCodeHit);
    if (scope) {
      const dir = scope.endsWith('/') ? scope : `${scope}/`;
      hits = hits.filter((h) => h.path === scope || h.path.startsWith(dir));
    }
    if (hits.length === 0) {
      return ok(`${name}: no usages found${scope ? ` in ${scope}` : ''}`, { name, usages: 0 });
    }
    // Production code first, then tests; within each, by path and line.
    hits.sort(
      (a, b) =>
        Number(isTestPath(a.path)) - Number(isTestPath(b.path)) ||
        a.path.localeCompare(b.path) ||
        a.line - b.line,
    );
    const shown = hits.slice(0, MAX_USAGES);
    const byPath = new Map<string, number[]>();
    for (const h of shown) byPath.set(h.path, [...(byPath.get(h.path) ?? []), h.line]);

    const blocks: string[] = [];
    for (const [path, lines] of byPath) {
      let text = '';
      try {
        const f = await this.workspace.readFile(path);
        text = f.text ?? '';
      } catch {
        // keep the bare hit lines below
      }
      const total = text.split('\n').length;
      const ranges = mergeRanges(
        lines.map((l) => [Math.max(1, l - CONTEXT_LINES), Math.min(total, l + CONTEXT_LINES)]),
      );
      const body = text
        ? ranges.map(([s, e]) => numbered(text, s, e)).join('\n...\n')
        : lines
            .map((l) => `${l}\t${shown.find((h) => h.path === path && h.line === l)?.text ?? ''}`)
            .join('\n');
      for (const [s, e] of ranges) this.context?.markShown(path, s, e);
      blocks.push(`## ${path}${isTestPath(path) ? ' (test)' : ''}\n${body}`);
    }
    const content = blocks.join('\n\n');
    this.context?.addCode(content);
    const files = new Set(hits.map((h) => h.path)).size;
    const more =
      hits.length > shown.length
        ? `; showing ${shown.length}. Pass \`file\` to narrow to the callers you need.`
        : '';
    return ok(`${name}: ${hits.length} usage(s) in ${files} file(s)${more}`, {
      name,
      usages: hits.length,
      content,
    });
  }
}

/** Overlapping or touching ranges merged, in order. */
function mergeRanges(ranges: number[][]): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  const out: Array<[number, number]> = [];
  for (const [s = 0, e = 0] of sorted) {
    const last = out.at(-1);
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}
