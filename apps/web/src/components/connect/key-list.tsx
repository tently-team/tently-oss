'use client';

import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import type { ApiKeySummary } from '@/lib/api';
import { cn } from '@/lib/utils';
import { AlertTriangle, CheckCircle2, ChevronRight, KeyRound, Loader2, Plus } from 'lucide-react';
import { useState } from 'react';

/**
 * The keys the caller can manage (every key for an owner, your own otherwise):
 * live ones first, each with who made it and when it was last used, and the
 * revoked ones folded under a "Revoked (N)" disclosure so they don't crowd the
 * list. `awaitingId` is a key created on this page whose first use we're
 * watching for.
 */
export function KeyList({
  keys,
  loading,
  loadError,
  canCreate,
  awaitingId,
  onCreate,
  onRevoke,
  revoking,
}: {
  keys: ApiKeySummary[];
  loading: boolean;
  loadError: string | null;
  canCreate: boolean;
  awaitingId: string | null;
  onCreate: () => void;
  onRevoke: (key: ApiKeySummary) => void;
  revoking: boolean;
}) {
  const [showRevoked, setShowRevoked] = useState(false);

  if (loading) {
    return (
      <div className="overflow-hidden rounded-xl border border-border bg-surface">
        <ListSkeleton rows={2} />
      </div>
    );
  }

  if (loadError) {
    return (
      <EmptyState
        icon={<AlertTriangle className="size-7" />}
        title="Couldn’t load API keys"
        body={loadError}
      />
    );
  }

  const active = keys.filter((k) => k.revokedAt == null);
  const revoked = keys.filter((k) => k.revokedAt != null);

  return (
    <div className="space-y-2">
      {active.length > 0 ? (
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
          {active.map((k) => (
            <KeyRow
              key={k.id}
              apiKey={k}
              awaiting={k.id === awaitingId}
              onRevoke={onRevoke}
              revoking={revoking}
            />
          ))}
        </div>
      ) : (
        <EmptyState
          icon={<KeyRound className="size-7" />}
          title={revoked.length > 0 ? 'No active keys' : 'No API keys yet'}
          body="Create a key to connect the MCP server in your editor."
          action={
            canCreate ? (
              <Button variant="primary" size="sm" onClick={onCreate}>
                <Plus /> Create key
              </Button>
            ) : undefined
          }
        />
      )}

      {revoked.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={showRevoked}
            onClick={() => setShowRevoked((v) => !v)}
            className="flex items-center gap-1 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <ChevronRight
              className={cn('size-3.5 transition-transform', showRevoked && 'rotate-90')}
            />
            Revoked ({revoked.length})
          </button>
          {showRevoked ? (
            <div className="mt-2 divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
              {revoked.map((k) => (
                <KeyRow
                  key={k.id}
                  apiKey={k}
                  awaiting={false}
                  onRevoke={onRevoke}
                  revoking={false}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function KeyRow({
  apiKey: k,
  awaiting,
  onRevoke,
  revoking,
}: {
  apiKey: ApiKeySummary;
  awaiting: boolean;
  onRevoke: (key: ApiKeySummary) => void;
  revoking: boolean;
}) {
  const revoked = k.revokedAt != null;
  const name = k.name || 'Unnamed key';
  return (
    <div className="flex items-center gap-4 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p
            className={cn(
              'truncate text-sm font-medium',
              revoked ? 'text-muted-foreground line-through' : 'text-foreground',
            )}
          >
            {name}
          </p>
          {k.lastFour ? (
            <span className="readout shrink-0 text-xs text-faint">····{k.lastFour}</span>
          ) : null}
        </div>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
          {revoked ? (
            <span>
              Revoked <RelativeTime iso={k.revokedAt as string} />
            </span>
          ) : (
            <span>
              Created <RelativeTime iso={k.createdAt} />
              {k.createdByLogin ? <> by {k.createdByLogin}</> : null}
            </span>
          )}
          <span aria-hidden>·</span>
          <UsageState apiKey={k} awaiting={awaiting && !revoked} />
        </p>
      </div>
      {!revoked ? (
        <ConfirmDialog
          title="Revoke this key?"
          description={
            <>
              <span className="font-medium text-foreground">{name}</span>
              {k.lastFour ? <span className="readout text-faint"> ····{k.lastFour}</span> : null}{' '}
              stops working immediately. Any editor or job using it needs a new key. This can’t be
              undone.
            </>
          }
          confirmLabel="Revoke key"
          pending={revoking}
          onConfirm={() => onRevoke(k)}
          trigger={
            <Button variant="danger" size="sm" className="shrink-0">
              Revoke
            </Button>
          }
        />
      ) : null}
    </div>
  );
}

/** "Last used 2h ago", "Never used", or the live wait for a new key's first request. */
export function UsageState({ apiKey: k, awaiting }: { apiKey: ApiKeySummary; awaiting: boolean }) {
  if (k.lastUsedAt) {
    return awaiting ? (
      <span className="inline-flex items-center gap-1 text-success">
        <CheckCircle2 className="size-3.5" /> Connected · first request{' '}
        <RelativeTime iso={k.lastUsedAt} />
      </span>
    ) : (
      <span>
        Last used <RelativeTime iso={k.lastUsedAt} />
      </span>
    );
  }
  return awaiting ? (
    <span className="inline-flex items-center gap-1 text-drift">
      <Loader2 className="size-3.5 animate-spin" /> Waiting for first use…
    </span>
  ) : (
    <span>Never used</span>
  );
}
