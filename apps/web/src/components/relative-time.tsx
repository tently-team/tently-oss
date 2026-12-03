'use client';

import { relativeTime } from '@/lib/format';
import { useEffect, useState } from 'react';

const localFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/**
 * Relative timestamp ("3d ago") with the absolute time exposed as a hover
 * tooltip / accessible title — in the viewer's own time zone. The first render
 * uses a deterministic UTC string so server and client markup agree (no
 * hydration mismatch); the local time replaces it once mounted.
 */
export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  const [title, setTitle] = useState(() => new Date(iso).toUTCString());
  useEffect(() => {
    const date = new Date(iso);
    if (!Number.isNaN(date.getTime())) setTitle(localFormat.format(date));
  }, [iso]);
  return (
    <time dateTime={iso} title={title} className={className}>
      {relativeTime(iso)}
    </time>
  );
}
