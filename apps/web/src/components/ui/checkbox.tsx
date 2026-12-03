'use client';

import { cn } from '@/lib/utils';
import { type InputHTMLAttributes, useEffect, useRef } from 'react';

/**
 * The app's checkbox: a native input — keyboard, labels and forms for free —
 * in the anchor accent. `indeterminate` shows "some selected" on a select-all;
 * it's a DOM property, not an attribute, so it's set on the element.
 */
export function Checkbox({
  indeterminate = false,
  className,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { indeterminate?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className={cn(
        'size-4 shrink-0 cursor-pointer accent-[var(--color-anchor)] disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}
