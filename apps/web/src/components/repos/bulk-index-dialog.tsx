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
import { PR_MINING_DEFAULT, clampPrMiningLimit } from '@/lib/pr-mining';
import { useIndexRepos } from '@/lib/queries/repos';
import type { Repo, ReviewTriggerMode } from '@/lib/types';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

/** The value most repos have (ties: the first seen). */
function mostCommon<T>(values: T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * Index the selected never-indexed repositories at once — the Repositories
 * page's bulk Index: one review mode and PR budget for all, indexed in the
 * list's order (`POST /v1/repos/index`).
 */
export function BulkIndexDialog({
  repos,
  open,
  onOpenChange,
  onIndexed,
}: {
  /** The repos to index, in the list's order. */
  repos: Repo[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the server answered. */
  onIndexed?: () => void;
}) {
  const [mode, setMode] = useState<ReviewTriggerMode | null>(null);
  const [limit, setLimit] = useState<number>(PR_MINING_DEFAULT);
  const index = useIndexRepos();

  // Seed when it opens, from what the repos were added with — only then: the
  // repo list is replaced on every indexing event.
  const reposRef = useRef(repos);
  reposRef.current = repos;
  useEffect(() => {
    if (!open) return;
    const all = reposRef.current;
    setMode(mostCommon(all.map((r) => r.reviewTriggerMode)) ?? null);
    setLimit(mostCommon(all.map((r) => r.prMiningLimit)) ?? PR_MINING_DEFAULT);
  }, [open]);

  const count = repos.length;
  const budget = Number.isNaN(limit) ? PR_MINING_DEFAULT : clampPrMiningLimit(limit);

  const submit = () => {
    if (!mode || count === 0 || index.isPending) return;
    index.mutate(
      { repoIds: repos.map((r) => r.id), reviewTriggerMode: mode, prMiningLimit: budget },
      {
        onSuccess: () => {
          onOpenChange(false);
          onIndexed?.();
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>
            Index {count} {plural(count, 'repository', 'repositories')}
          </DialogTitle>
          <DialogDescription>
            Tently mines their docs and merged pull requests for decisions, then reviews their pull
            requests against them.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <p className="text-[13px] font-medium text-foreground">How should Tently review them?</p>
          <ReviewModeChoice value={mode} onChange={setMode} disabled={index.isPending} />
        </div>
        <PrMiningField value={limit} onChange={setLimit} disabled={index.isPending} />
        <p className="text-[12px] text-muted-foreground">
          Each is indexed in the background, a few at a time.
        </p>

        <DialogFooter className="mt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={index.isPending}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!mode || count === 0 || index.isPending}
            onClick={submit}
          >
            {index.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Index {count} {plural(count, 'repository', 'repositories')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
