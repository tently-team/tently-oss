'use client';

import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';

/**
 * A page in the console threw while rendering. The error itself stays in the
 * browser console — the user gets copy and a retry, never a stack or message.
 */
export default function AppError({
  reset,
}: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-2xl px-4 py-16">
      <EmptyState
        title="This page couldn't load"
        body="Something went wrong. Try again; if it keeps happening, the browser console has the details."
        action={
          <Button variant="primary" size="sm" onClick={reset}>
            Try again
          </Button>
        }
      />
    </div>
  );
}
