'use client';

import { Button, type ButtonProps } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Loader2, Plus } from 'lucide-react';
import { forwardRef } from 'react';

/**
 * The slim "+ Index" pill every repo list uses for a repo's first index — the
 * Repositories rows and the Add repository dialog — so it reads as a row
 * action, not the page's main button. Spins while `starting`. Forwards its ref
 * so a tooltip can wrap it.
 */
export const IndexButton = forwardRef<HTMLButtonElement, ButtonProps & { starting?: boolean }>(
  ({ starting = false, disabled, className, ...props }, ref) => (
    <Button
      ref={ref}
      variant="primary"
      size="sm"
      className={cn('h-5 shrink-0 gap-1 rounded-md px-2 text-[11px] [&_svg]:size-3', className)}
      disabled={disabled || starting}
      {...props}
    >
      {starting ? <Loader2 className="animate-spin" /> : <Plus />}
      Index
    </Button>
  ),
);
IndexButton.displayName = 'IndexButton';
