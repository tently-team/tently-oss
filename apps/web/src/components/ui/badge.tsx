import { cn } from '@/lib/utils';
import { type VariantProps, cva } from 'class-variance-authority';
import type * as React from 'react';

/* Quiet labels: colored text (usually with a dot), never loud filled pills. */
const badgeVariants = cva('inline-flex items-center gap-1.5 text-xs font-medium', {
  variants: {
    variant: {
      neutral: 'text-muted-foreground',
      anchor: 'text-anchor',
      drift: 'text-drift',
      critical: 'text-critical',
      success: 'text-success',
      info: 'text-info',
      violet: 'text-violet',
      outline: 'text-muted-foreground',
    },
  },
  defaultVariants: { variant: 'neutral' },
});

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { badgeVariants };
