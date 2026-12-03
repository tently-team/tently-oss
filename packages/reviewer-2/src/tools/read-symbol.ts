/**
 * ReadSymbolTool — one function, method, class, type or constant by name, as it is
 * after the PR, before it, or both side by side. Comparing a changed function's old
 * and new code is the core of a regression check; reading it by name costs one call
 * and only its own lines, where paging through the file costs several and everything
 * around it.
 *
 * The new version's lines come from the code graph (`CodeGraphPort.locate`); the
 * old version, which was never indexed, is found by name in the file's text before
 * the PR and followed to the end of its block.
 */

import { blockEnd, findDeclaration, numbered } from '../code-blocks.js';
import type { CodeGraphPort, SymbolLocation, WorkspacePort } from '../ports.js';
import type { ReviewContext } from '../review-context.js';
import { type JsonSchema, type Tool, type ToolResult, err, ok } from './base.js';

/** Longest body returned; a longer one is cut with a note. */
const MAX_SYMBOL_LINES = 300;
/** Definitions listed when a name is ambiguous. */
const MAX_CANDIDATES = 6;

type Version = 'new' | 'old' | 'both';

export class ReadSymbolTool implements Tool {
  readonly name = 'read_symbol';
  readonly description =
    'Read one function, method, class, type or constant by name: only its code, with line ' +
    'numbers. Set `version` to "both" to see it before and after this pull request one after ' +
    'the other, the quickest way to compare its old and new behaviour, or "old" for the ' +
    'version before the PR alone. Pass `file` when the name is defined in more than one ' +
    'file. Cheaper and more precise than reading the whole file with read_file_context.';
  readonly inputSchema: JsonSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The symbol name, e.g. "resolveConfig".' },
      file: {
        type: 'string',
        description: 'Repo-relative file that defines it, when the name is ambiguous.',
      },
      version: {
        type: 'string',
        enum: ['new', 'old', 'both'],
        description: '"new" (default): after this PR. "old": before it. "both": old then new.',
      },
    },
    required: ['name'],
  };

  constructor(
    private readonly workspace: WorkspacePort,
    private readonly context?: ReviewContext,
    private readonly graph?: CodeGraphPort,
  ) {}

  async invoke(args: Record<string, unknown>): Promise<ToolResult> {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) return err('missing name', 'read_symbol requires a name');
    const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;
    const version: Version =
      args.version === 'old' || args.version === 'both' ? args.version : 'new';

    const found = await this.locate(name, file);
    if (found.length > 1) {
      const list = found
        .slice(0, MAX_CANDIDATES)
        .map((l) => `${l.filePath}:${l.startLine}-${l.endLine}${l.kind ? ` (${l.kind})` : ''}`)
        .join('; ');
      return ok(`${name} is defined in ${found.length} places; pass \`file\` to pick one`, {
        name,
        candidates: list,
      });
    }
    const loc = found[0];
    const path = loc?.filePath ?? file;
    if (!path) {
      return ok(
        `${name}: no definition found. Pass \`file\`, or use find_usages to see where it is used.`,
        {
          name,
          found: false,
        },
      );
    }

    const sections: string[] = [];
    if (version !== 'new') sections.push(await this.oldSection(name, path));
    if (version !== 'old') sections.push(await this.newSection(name, path, loc));
    const content = sections.join('\n\n');
    return ok(
      `${name} (${path}), ${version === 'both' ? 'before and after this PR' : version === 'old' ? 'before this PR' : 'after this PR'}`,
      {
        name,
        path,
        content,
      },
    );
  }

  /** Definitions from the graph, or from the named file's text when the graph has none. */
  private async locate(name: string, file?: string): Promise<SymbolLocation[]> {
    if (this.graph?.locate) {
      try {
        const hits = await this.graph.locate(name, file);
        if (hits.length > 0) return hits;
      } catch {
        // fall through to the text search below
      }
    }
    if (!file) return [];
    const text = await this.text(file, false).catch(() => undefined);
    const start = text === undefined ? undefined : findDeclaration(text, name);
    if (text === undefined || start === undefined) return [];
    return [{ name, filePath: file, startLine: start, endLine: blockEnd(text, start) }];
  }

  /** The file's text; undefined when it does not exist (or is binary). Throws when the read fails. */
  private async text(path: string, old: boolean): Promise<string | undefined> {
    const f = await this.workspace.readFile(path, old ? { old: true } : undefined);
    return f.exists && !f.binary ? (f.text ?? '') : undefined;
  }

  private async newSection(name: string, path: string, loc?: SymbolLocation): Promise<string> {
    const text = await this.text(path, false).catch(() => undefined);
    if (text === undefined) return `## After this PR: ${path} does not exist`;
    const start = loc?.startLine ?? findDeclaration(text, name);
    if (start === undefined) return `## After this PR: ${name} is not defined in ${path}`;
    const end = loc?.endLine ?? blockEnd(text, start);
    return this.render('After this PR', path, path, text, start, end);
  }

  private async oldSection(name: string, path: string): Promise<string> {
    let text: string | undefined;
    try {
      text = await this.text(path, true);
    } catch {
      // A failed read says nothing about the file; never report it as new.
      return `## Before this PR: could not read ${path}; this does not mean it was new`;
    }
    if (text === undefined) return `## Before this PR: ${path} did not exist`;
    const start = findDeclaration(text, name);
    if (start === undefined)
      return `## Before this PR: ${name} was not defined in ${path} (new, moved or renamed)`;
    return this.render('Before this PR', path, `old:${path}`, text, start, blockEnd(text, start));
  }

  private render(
    label: string,
    path: string,
    key: string,
    text: string,
    start: number,
    end: number,
  ): string {
    const last = Math.min(end, start + MAX_SYMBOL_LINES - 1);
    const body = numbered(text, start, last);
    this.context?.addCode(body);
    this.context?.markShown(key, start, last);
    const cut =
      last < end ? `\n... [${end - last} more lines; read_file_context for the rest]` : '';
    return `## ${label}: ${path}:${start}-${end}\n${body}${cut}`;
  }
}
