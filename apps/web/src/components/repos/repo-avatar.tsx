'use client';

import { GhAvatar } from '@/components/gh-avatar';
import { useOptionalAuth } from '@/lib/auth';

/**
 * Repo identity thumbnail. In a live session we hotlink the owner's real GitHub
 * avatar (`github.com/<owner>.png`); in demo the owners are fictional, so we
 * render a stable identicon derived from the full name instead. Square to read
 * as a repo tile.
 */
export function RepoAvatar({
  fullName,
  size = 28,
  className,
}: {
  /** `owner/name` slug. */
  fullName: string;
  /** Rendered edge length in px. */
  size?: number;
  className?: string;
}) {
  const live = useOptionalAuth()?.session?.mode === 'live';
  const owner = fullName.split('/')[0] ?? fullName;
  return (
    <GhAvatar
      login={owner}
      seed={fullName}
      hotlink={live}
      size={size}
      shape="square"
      className={className}
    />
  );
}
