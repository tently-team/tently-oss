'use client';

import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useSwitchWorkspace, useWorkspaces } from '@/lib/queries/workspaces';
import { AlertTriangle, LogOut, RotateCw, ShieldOff } from 'lucide-react';

/**
 * Why the console couldn't load, and the way out. A 403 means the account
 * isn't a member of the active workspace any more (removed, or the workspace
 * was deleted): retrying can't help, so offer the workspaces it still has and
 * sign-out. Anything else is the API being unreachable: retry.
 */
export function ConsoleError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { session, signOut } = useAuth();
  const noAccess = error instanceof ApiError && error.status === 403;
  const others = (useWorkspaces().data ?? []).filter((w) => w.id !== session?.orgId);
  const switchTo = useSwitchWorkspace();

  return (
    <div className="flex min-h-dvh items-center justify-center px-6">
      <EmptyState
        className="w-full max-w-md border-solid bg-surface"
        icon={noAccess ? <ShieldOff className="size-7" /> : <AlertTriangle className="size-7" />}
        title={
          noAccess ? 'You no longer have access to this workspace' : 'Couldn’t reach the Tently API'
        }
        body={
          noAccess
            ? `${session?.orgName ? `${session.orgName}: ` : ''}an owner may have removed you, or the workspace was deleted.${others.length > 0 ? ' Open another of your workspaces:' : ''}`
            : error instanceof Error
              ? error.message
              : 'Request failed.'
        }
        action={
          <div className="flex w-full flex-col items-center gap-3">
            {noAccess && others.length > 0 ? (
              <ul className="w-full max-w-xs divide-y divide-border rounded-lg border border-border text-left">
                {others.map((w) => (
                  <li key={w.id}>
                    <button
                      type="button"
                      disabled={switchTo.isPending}
                      onClick={() => switchTo.mutate(w.id)}
                      className="flex w-full items-center justify-between px-3 py-2 text-[13px] text-foreground hover:bg-surface-2 disabled:opacity-60"
                    >
                      <span className="truncate">{w.name}</span>
                      <span className="text-[12px] capitalize text-muted-foreground">{w.role}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex gap-2">
              {noAccess ? null : (
                <Button variant="primary" size="sm" onClick={onRetry}>
                  <RotateCw className="size-3.5" /> Try again
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => void signOut()}>
                <LogOut className="size-3.5" /> Sign out
              </Button>
            </div>
          </div>
        }
      />
    </div>
  );
}
