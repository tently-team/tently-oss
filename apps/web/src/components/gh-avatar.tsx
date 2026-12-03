'use client';

import { cn } from '@/lib/utils';
import { useState } from 'react';
import { Identicon } from './identicon';

/**
 * An avatar that shows the real GitHub image in a live session and a generated
 * identicon otherwise. `github.com/<login>.png` serves a user's or org's avatar
 * by login with no API call. In **demo** the seeded logins map to real GitHub
 * accounts, so hotlinking would show a real stranger's photo — there we render
 * an identicon instead (and it's also the fallback if a live image fails).
 */
export function GhAvatar({
  /** GitHub login (user) or owner (repo) whose avatar to hotlink in live. */
  login,
  /** Identicon seed for the demo/fallback mark (defaults to `login`). */
  seed,
  /** True in a live session → try the real photo; false → identicon only. */
  hotlink,
  size = 32,
  shape = 'circle',
  className,
}: {
  login: string;
  seed?: string;
  hotlink: boolean;
  size?: number;
  shape?: 'circle' | 'square';
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const radius = shape === 'square' ? 'rounded-md' : 'rounded-full';

  if (!hotlink || failed || !login) {
    return <Identicon seed={seed ?? login} size={size} className={cn(radius, className)} />;
  }

  return (
    // Plain <img>: GitHub avatars are meant to be hotlinked; this sidesteps
    // next/image remote-host config for a decorative thumbnail. Falls back to the
    // identicon on error (deleted account, network).
    <img
      src={`https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={cn('shrink-0 bg-surface-2 object-cover', radius, className)}
      style={{ width: size, height: size }}
    />
  );
}
