'use client';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { IconTooltip } from '@/components/ui/tooltip';
import { Keyboard } from 'lucide-react';

/** The Decisions/Patterns pages' shortcuts — documented here, handled in the views. */
export const DECISION_SHORTCUTS: { keys: string[]; does: string }[] = [
  { keys: ['/'], does: 'Search' },
  { keys: ['1', '2', '3'], does: 'Queue, Active, Archive' },
  { keys: ['←', '→'], does: 'Previous or next, with a decision open' },
  { keys: ['Esc'], does: 'Close the decision, or leave the search box' },
  { keys: ['Shift', 'click'], does: 'Select a range of rows' },
  { keys: ['?'], does: 'Show these shortcuts' },
];

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="inline-flex min-w-6 items-center justify-center rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
      {children}
    </kbd>
  );
}

/** A small "Keyboard shortcuts" button and the dialog it opens (also on `?`). */
export function KeyboardShortcuts({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <>
      <IconTooltip label="Keyboard shortcuts (?)">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Keyboard shortcuts"
          onClick={() => onOpenChange(true)}
          className="text-faint hover:text-foreground"
        >
          <Keyboard className="size-4" />
        </Button>
      </IconTooltip>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Keyboard shortcuts</DialogTitle>
            <DialogDescription>On the Decisions and Patterns pages.</DialogDescription>
          </DialogHeader>
          <dl className="space-y-2 text-[13px]">
            {DECISION_SHORTCUTS.map(({ keys, does }) => (
              <div key={does} className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">{does}</dt>
                <dd className="flex shrink-0 items-center gap-1">
                  {keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </>
  );
}
