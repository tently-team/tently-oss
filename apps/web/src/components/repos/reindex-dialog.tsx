'use client';

import { PrMiningField } from '@/components/repos/pr-mining-field';
import { canRetryIndex } from '@/components/repos/repo-status';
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
import type { Repo } from '@/lib/types';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';

/**
 * Confirm-and-configure dialog for re-indexing a repo (or retrying a failed or
 * disconnected one). Pre-fills the repo's remembered PR budget so a plain
 * re-index reuses it, or the user can change it — the new value is persisted
 * server-side on confirm. Shared by every re-index entry point (repos list,
 * overview, repo switcher, the off banner).
 *
 * The copy says what the indexer does: it mines the docs and recent merged PRs
 * again and adds what's new — the decisions already there are kept, and new
 * ones that repeat them are skipped (`storeMinedDecisions` dedupes against the
 * store), never re-mined from scratch.
 */
export function ReindexDialog({
  repo,
  open,
  onOpenChange,
  onConfirm,
  pending,
}: {
  repo: Repo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (prMiningLimit: number) => void;
  pending?: boolean;
}) {
  const [limit, setLimit] = useState<number>(repo?.prMiningLimit ?? PR_MINING_DEFAULT);

  // Re-seed from the repo whenever the dialog (re)opens for one.
  useEffect(() => {
    if (open && repo) setLimit(repo.prMiningLimit);
  }, [open, repo]);

  const retry = repo ? canRetryIndex(repo) : false;
  const verb = retry ? 'Retry indexing' : 'Re-index';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {verb} {repo?.name ?? 'repository'}
          </DialogTitle>
          <DialogDescription>
            Tently mines its docs and recent merged pull requests again. The decisions you have stay
            as they are; new ones are added, and any that repeat what you already have are skipped.
          </DialogDescription>
        </DialogHeader>

        {retry && repo?.indexError ? (
          <p className="rounded-md border border-critical/30 bg-critical/[0.06] px-3 py-2 text-xs leading-relaxed text-foreground">
            {repo.indexError}
          </p>
        ) : null}

        <PrMiningField value={limit} onChange={setLimit} disabled={pending} className="mt-1" />

        <DialogFooter className="mt-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={pending}
            onClick={() =>
              // Empty field → keep the repo's remembered value (don't reset to
              // the global default the way the add dialog does).
              onConfirm(
                Number.isNaN(limit)
                  ? (repo?.prMiningLimit ?? PR_MINING_DEFAULT)
                  : clampPrMiningLimit(limit),
              )
            }
          >
            {pending ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {retry ? 'Retry' : 'Re-index'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
