/**
 * ReadFileContextTool — reads full file content (or a line range) from the repo
 * under review. Mirrors the original Python reviewer's `tools/read_file_context.py`,
 * including its line-numbering and caps. The agent should call this BEFORE
 * asserting "X was removed"/"Y is missing" — the diff only shows changed lines.
 *
 * The Python tool read from disk directly; here the raw read is injected via a
 * `WorkspacePort` so the package stays pure. The port implementation owns the
 * sandbox (refusing paths that escape the repo root); the slicing, 1-based line
 * numbering, and the caps below are reproduced faithfully in this tool.
 */

import type { WorkspacePort } from '../ports.js';
import type { ReviewContext } from '../review-context.js';
import { type JsonSchema, type Tool, type ToolResult, ok } from './base.js';

/**
 * Caps per read. Large enough that a big file takes one or two reads rather than
 * many: paging in 400-line slices spent much of a review's steps on re-reading.
 */
export const MAX_FILE_CHARS = 24_000;
export const MAX_REQUESTED_LINES = 800;

export class ReadFileContextTool implements Tool {
  readonly name = 'read_file_context';
  readonly description =
    'Read the actual contents of a file from the repo (not just the diff). ' +
    'Use this before asserting that something has been removed or is missing ' +
    '— the diff only shows changed lines, not the surrounding file. If you ' +
    'see `+ new_thing` and want to claim `old_thing` was removed, fetch the ' +
    'file first and verify `old_thing` is genuinely absent. Pass an optional ' +
    'line range to get just the relevant slice (cheaper). Default returns ' +
    'the whole file capped at 8000 characters. Set `version` to "old" to read the ' +
    'file as it was before this pull request, to compare old and new behaviour ' +
    'beyond the lines the diff shows.';
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: "Repo-relative file path (e.g., 'src/app.ts')." },
      line_start: {
        type: 'integer',
        description: 'Optional 1-based start line (inclusive).',
        minimum: 1,
      },
      line_end: {
        type: 'integer',
        description: 'Optional 1-based end line (inclusive).',
        minimum: 1,
      },
      version: {
        type: 'string',
        enum: ['new', 'old'],
        description: '"new" (default): the file after this PR. "old": the file before it.',
      },
    },
    required: ['path'],
  };

  constructor(
    private readonly workspace: WorkspacePort,
    private readonly context?: ReviewContext,
  ) {}

  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    const path = typeof args.path === 'string' ? args.path : '';
    if (!path)
      return { data: {}, summary: 'missing path', error: 'read_file_context requires a path' };
    const lineStart = typeof args.line_start === 'number' ? args.line_start : undefined;
    const lineEnd = typeof args.line_end === 'number' ? args.line_end : undefined;
    const old = args.version === 'old';
    const label = old ? `${path} (before this PR)` : path;

    let file: Awaited<ReturnType<WorkspacePort['readFile']>>;
    try {
      file = await this.workspace.readFile(path, old ? { old: true } : undefined);
    } catch (error) {
      return { data: {}, summary: `failed to read ${path}`, error: (error as Error).message };
    }

    if (!file.exists) return ok(`${label} does not exist`, { path, exists: false });
    if (file.binary)
      return ok(`${path} is binary; not readable as text`, { path, exists: true, binary: true });

    const lines = (file.text ?? '').split('\n');
    const totalLines = lines.length;

    let sliceStart = lineStart ? lineStart - 1 : 0;
    let sliceEnd = lineEnd ?? totalLines;
    sliceStart = Math.max(0, sliceStart);
    sliceEnd = Math.min(totalLines, sliceEnd);
    if (sliceStart >= sliceEnd) {
      return ok(`${path}: empty range ${lineStart}-${lineEnd}`, {
        path,
        exists: true,
        lines_total: totalLines,
        content: '',
      });
    }

    // Cap the requested span.
    let capped = false;
    if (sliceEnd - sliceStart > MAX_REQUESTED_LINES) {
      sliceEnd = sliceStart + MAX_REQUESTED_LINES;
      capped = true;
    }
    const first = sliceStart + 1;

    // Lines already put in front of the model this review are not sent again.
    const key = old ? `old:${path}` : path;
    const pieces: Array<[number, number]> = this.context
      ? this.context.unshown(key, first, sliceEnd)
      : [[first, sliceEnd]];
    if (pieces.length === 0) {
      return ok(
        `${label}: lines ${first}-${sliceEnd} were already shown earlier in this review; they are in your context above`,
        { path, exists: true, lines_total: totalLines, already_shown: true, content: '' },
      );
    }

    const parts: string[] = [];
    let chars = 0;
    let truncatedChars = false;
    let cursor = first;
    for (const [from, to] of pieces) {
      if (from > cursor) parts.push(`... [lines ${cursor}-${from - 1} shown earlier]`);
      let last = from - 1;
      for (let n = from; n <= to; n++) {
        const row = `${n}\t${lines[n - 1] ?? ''}`;
        if (chars + row.length > MAX_FILE_CHARS) {
          truncatedChars = true;
          break;
        }
        parts.push(row);
        chars += row.length + 1;
        last = n;
      }
      if (last >= from) this.context?.markShown(key, from, last);
      cursor = to + 1;
      if (truncatedChars) {
        parts.push(`... [truncated after line ${last}]`);
        break;
      }
    }
    if (!truncatedChars && cursor <= sliceEnd)
      parts.push(`... [lines ${cursor}-${sliceEnd} shown earlier]`);
    const numbered = parts.join('\n');

    this.context?.addCode(numbered);
    let summary = `${label}: ${sliceEnd - sliceStart} line(s) (${first}-${sliceEnd} of ${totalLines})`;
    if (capped || truncatedChars) {
      summary +=
        ' — cap reached. For one function use read_symbol; for where a name is used, ' +
        'find_usages; or narrow line_start/line_end';
    }

    return ok(summary, {
      path,
      exists: true,
      lines_total: totalLines,
      line_start: first,
      line_end: sliceEnd,
      content: numbered,
      truncated: capped || truncatedChars,
    });
  }
}
