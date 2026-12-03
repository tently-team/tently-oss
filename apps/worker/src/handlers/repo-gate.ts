/**
 * The repository gate every job that does work on a repo passes first: the repo
 * is on (an owner can turn a connected repo off, and then nothing runs on it).
 * Shared by `review-pr`, `mention`, `extract-decisions` and the indexer.
 */
import type { Repo } from '@repo/core';

export type RepoGate = { ok: true } | { ok: false; why: 'off' };

/** Whether work may run on `repo`. */
export function passRepoGate(repo: Pick<Repo, 'enabled'>): RepoGate {
  return repo.enabled ? { ok: true } : { ok: false, why: 'off' };
}
