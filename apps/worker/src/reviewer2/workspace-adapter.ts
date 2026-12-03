import type { WorkspaceReader } from '@repo/core';
/**
 * WorkspaceAdapter — bridges `@repo/reviewer-2`'s `WorkspacePort` onto the
 * host's `WorkspaceReader` (the local `FsWorkspaceReader`, or the E2B sandbox's
 * `RemoteWorkspaceReader`). The port wants a soft read ("does this file exist,
 * and if so its text"); the reader throws on missing / out-of-sandbox paths, so
 * we translate a throw into `{ exists: false }`. A read of the old version is the
 * exception: it can fail for reasons that say nothing about the file (a blob
 * fetch through the sandbox's proxy, no history), so only a file the base commit
 * lacks is `{ exists: false }` and a failed read throws.
 */
import type { WorkspaceFile, WorkspaceHit, WorkspacePort } from '@repo/reviewer-2';

export class WorkspaceAdapter implements WorkspacePort {
  /** `baseRef`: the merge-base, so `{ old: true }` reads the file before the PR. */
  constructor(
    private readonly reader: WorkspaceReader,
    private readonly opts: { baseRef?: string } = {},
  ) {}

  async readFile(path: string, opts?: { old?: boolean }): Promise<WorkspaceFile> {
    if (opts?.old) return this.readOld(path);
    try {
      const text = await this.reader.readFile(path);
      return { exists: true, text };
    } catch {
      // Missing file or a path that escapes the workspace sandbox.
      return { exists: false };
    }
  }

  private async readOld(path: string): Promise<WorkspaceFile> {
    const { baseRef } = this.opts;
    if (!baseRef || !this.reader.readFileAt) {
      throw new Error('the version before this PR is not available in this review');
    }
    let text: string | null;
    try {
      text = await this.reader.readFileAt(baseRef, path);
    } catch {
      throw new Error(`could not read ${path} as it was before this PR`);
    }
    return text === null ? { exists: false } : { exists: true, text };
  }

  async grep(query: { pattern: string; maxResults?: number }): Promise<WorkspaceHit[]> {
    return this.reader.grep(query);
  }
}
