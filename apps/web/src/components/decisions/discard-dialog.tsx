'use client';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { ReactNode } from 'react';

/**
 * "Discard your changes?" — the controlled twin of `ConfirmDialog`, for a
 * close the user started some other way (Esc, the overlay, the X, stepping to
 * another decision) rather than from a trigger button. Keep editing is the
 * default, so a stray Enter never throws work away.
 */
export function DiscardDialog({
  open,
  title,
  description,
  confirmLabel = 'Discard',
  onKeep,
  onDiscard,
}: {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onKeep()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="danger" size="sm" onClick={onDiscard}>
            {confirmLabel}
          </Button>
          <Button variant="primary" size="sm" autoFocus onClick={onKeep}>
            Keep editing
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
