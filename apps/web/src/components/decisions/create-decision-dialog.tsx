'use client';

import {
  DecisionFieldsEditor,
  cleanDecisionInput,
  emptyDecisionInput,
} from '@/components/decisions/decision-fields-editor';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { CreateDecisionInput, DuplicateRef } from '@/lib/api';
import { decisionHref, pageFor } from '@/lib/decisions';
import { useCreateDecision } from '@/lib/queries/decisions';
import { useRepoServices } from '@/lib/queries/repos';
import type { DecisionEnforcement } from '@/lib/types';
import { CopyCheck, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * Controlled dialog to author a decision by hand for the current repo. Wraps the
 * shared {@link DecisionFieldsEditor} and saves through {@link useCreateDecision}.
 *
 * The draft is never lost to a duplicate: when the store already states the
 * rule, the dialog stays open, names the existing one and links to it.
 */
export function CreateDecisionDialog({
  repoId,
  open,
  onOpenChange,
  defaultEnforcement = 'ADVISORY',
}: {
  repoId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pre-selects the enforcement toggle to match the tab that opened the dialog. */
  defaultEnforcement?: DecisionEnforcement;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<CreateDecisionInput>(() =>
    emptyDecisionInput(defaultEnforcement),
  );
  const [duplicate, setDuplicate] = useState<DuplicateRef | null>(null);
  const create = useCreateDecision(repoId, {
    // The new row lands on the Active tab, out of sight — View opens it.
    onView: ([d]) => d && router.push(decisionHref(d)),
  });
  const services = useRepoServices(repoId);

  // Reset the form each time the dialog opens, so a prior draft never lingers.
  useEffect(() => {
    if (open) {
      setDraft(emptyDecisionInput(defaultEnforcement));
      setDuplicate(null);
    }
  }, [open, defaultEnforcement]);

  const titleMissing = draft.title.trim().length === 0;
  const canSave = !titleMissing && !create.isPending;
  // Tracks the draft, not the tab that opened the dialog — the editor can flip it.
  const page = pageFor(draft.enforcement);

  const save = () => {
    if (!canSave) return;
    setDuplicate(null);
    create.mutate(cleanDecisionInput(draft), {
      onSuccess: ({ created, skipped }) => {
        if (created.length > 0) onOpenChange(false);
        else setDuplicate(skipped[0]?.duplicateOf ?? null);
      },
    });
  };

  const openDuplicate = (dup: DuplicateRef) => {
    onOpenChange(false);
    // Same rule, so most likely the same page; the page re-routes if it isn't.
    router.push(decisionHref({ id: dup.id, repoId, enforcement: draft.enforcement }));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] w-full max-w-xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border px-6 py-4 pr-12">
          <DialogTitle>New {page.noun}</DialogTitle>
          <DialogDescription>
            Record a {page.noun} for this repo. It’s enforced from the next pull request, the same
            as a mined one.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
            <DecisionFieldsEditor
              value={draft}
              onChange={(next) => {
                setDraft(next);
                if (duplicate && next.title !== draft.title) setDuplicate(null);
              }}
              idPrefix="new-decision"
              services={services}
            />
          </div>

          {duplicate ? (
            <div
              role="alert"
              className="mx-6 mb-3 flex items-start gap-2 rounded-lg border border-drift/30 bg-drift-soft px-3 py-2 text-[13px] text-foreground"
            >
              <CopyCheck className="mt-0.5 size-4 shrink-0 text-drift" />
              <p className="min-w-0 flex-1">
                Already exists as <span className="font-medium">“{duplicate.title}”</span>.{' '}
                <button
                  type="button"
                  onClick={() => openDuplicate(duplicate)}
                  className="font-medium text-anchor hover:underline"
                >
                  Open it
                </button>
              </p>
            </div>
          ) : null}

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-6 py-4">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" disabled={!canSave} onClick={save}>
              {create.isPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
              Create {page.noun}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
