'use client';

import { PrMiningField } from '@/components/repos/pr-mining-field';
import { ReviewModeChoice } from '@/components/repos/review-mode-choice';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { GithubRepo } from '@/lib/api';
import { PR_MINING_DEFAULT, clampPrMiningLimit } from '@/lib/pr-mining';
import { useIndexRepo } from '@/lib/queries/repos';
import type { Repo, ReviewTriggerMode } from '@/lib/types';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';

/** What to index: a repo in Tently, or a GitHub repo to add first. */
export interface IndexTarget {
  repo?: Repo;
  gh?: GithubRepo;
}

/**
 * What every Index button does. A repo that is already on had its review mode
 * chosen when it was turned on (onboarding, before every pick was indexed
 * there): it is indexed right away with its own mode and PR budget. Any other
 * opens the dialog to choose them. Render `dialog` once beside the buttons.
 */
export function useIndexFlow({ openRepo = false }: { openRepo?: boolean } = {}) {
  const index = useIndexRepo();
  const [target, setTarget] = useState<IndexTarget | null>(null);
  const start = (next: IndexTarget) => {
    const repo = next.repo;
    if (repo?.enabled) {
      index.mutate({
        repo,
        reviewTriggerMode: repo.reviewTriggerMode,
        prMiningLimit: repo.prMiningLimit,
        open: openRepo,
      });
      return;
    }
    setTarget(next);
  };
  return {
    start,
    /** The repo whose direct index is being asked for, if any. */
    startingId: index.isPending ? (index.variables?.repo?.id ?? null) : null,
    dialog: (
      <IndexRepoDialog
        target={target}
        onOpenChange={(open) => !open && setTarget(null)}
        openRepo={openRepo}
      />
    ),
  };
}

/**
 * Never indexed, with no first index under way: indexing it is a first index
 * (this dialog), not the on/off switch. A repo that is on and already has an
 * index state (queued, failed, disconnected) is retried instead. Mirrors the
 * API, which refuses to switch a never-indexed repo on.
 */
export function needsFirstIndex(
  repo: Pick<Repo, 'enabled' | 'indexState' | 'lastIndexedSha'>,
): boolean {
  if (repo.lastIndexedSha || repo.indexState === 'READY' || repo.indexState === 'INDEXING') {
    return false;
  }
  return repo.indexState === 'NOT_INDEXED' || !repo.enabled;
}

/**
 * A repository's first index: how Tently should review it and how many merged
 * PRs to mine, then Index. Shared by the add dialog, the Repositories page and
 * the repo switcher; re-indexing an indexed repository is `ReindexDialog`.
 */
export function IndexRepoDialog({
  target,
  onOpenChange,
  openRepo = false,
}: {
  /** null = closed. */
  target: IndexTarget | null;
  onOpenChange: (open: boolean) => void;
  /** Go to the repo once its index starts. */
  openRepo?: boolean;
}) {
  const index = useIndexRepo();
  const [mode, setMode] = useState<ReviewTriggerMode | null>(null);
  const [limit, setLimit] = useState<number>(PR_MINING_DEFAULT);

  // Re-seed whenever the dialog opens for a repo: its own settings, if any.
  useEffect(() => {
    if (!target) return;
    setMode(target.repo?.reviewTriggerMode ?? null);
    setLimit(target.repo?.prMiningLimit ?? PR_MINING_DEFAULT);
  }, [target]);

  const fullName = target?.repo?.fullName ?? target?.gh?.fullName ?? '';
  const name = fullName.split('/')[1] ?? fullName;

  const submit = () => {
    if (!target || !mode || index.isPending) return;
    index.mutate(
      {
        ...target,
        reviewTriggerMode: mode,
        prMiningLimit: Number.isNaN(limit) ? PR_MINING_DEFAULT : clampPrMiningLimit(limit),
        open: openRepo,
      },
      { onSuccess: () => onOpenChange(false) },
    );
  };

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Index {name || 'repository'}</DialogTitle>
          <DialogDescription>
            Tently mines its docs and merged pull requests for decisions, then reviews its pull
            requests against them.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <p className="text-[13px] font-medium text-foreground">How should Tently review it?</p>
          <ReviewModeChoice value={mode} onChange={setMode} disabled={index.isPending} />
        </div>
        <PrMiningField value={limit} onChange={setLimit} disabled={index.isPending} />

        <DialogFooter className="mt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={index.isPending}
          >
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!mode || index.isPending} onClick={submit}>
            {index.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Index
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
