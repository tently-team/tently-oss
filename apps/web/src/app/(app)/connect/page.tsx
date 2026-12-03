'use client';

import { CopyButton } from '@/components/connect/copy-block';
import { KeyList, UsageState } from '@/components/connect/key-list';
import { SetupGuide } from '@/components/connect/setup-guide';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageHeader, PageShell } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { API_BASE, type ApiKeySummary, type CreatedApiKey } from '@/lib/api';
import { usePermissions } from '@/lib/permissions';
import { useApiKeys, useCreateApiKey, useRevokeApiKey } from '@/lib/queries/api-keys';
import { Info, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';

/**
 * Connect page: mint the API key an editor's MCP server authenticates with, and
 * show how to wire Tently's write-time gate into a coding agent without the key
 * ever landing in the repo.
 *
 * Every member mints and revokes their own keys (a key only searches the
 * workspace's approved decisions, and stops working when its creator leaves);
 * owners see and revoke everyone's. Viewers get the setup, and are told how to
 * get a key. The query hooks own the live/demo seam.
 */
export default function ConnectPage() {
  const { can } = usePermissions();
  const canCreate = can('keys.create');
  const seesAll = can('keys.manage');

  // A key created here: we watch for its first request ("Connected").
  const [awaitingId, setAwaitingId] = useState<string | null>(null);
  const keysQuery = useApiKeys({ awaitingFirstUse: awaitingId });
  const createKeyMutation = useCreateApiKey();
  const revokeKeyMutation = useRevokeApiKey();

  // The raw secret from the most recent create, shown exactly once.
  const [revealed, setRevealed] = useState<CreatedApiKey | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');

  const createKey = () => {
    if (createKeyMutation.isPending) return;
    createKeyMutation.mutate(newKeyName.trim() || undefined, {
      onSuccess: (created) => {
        setRevealed(created);
        setAwaitingId(created.id);
        setCreateOpen(false);
        setNewKeyName('');
      },
    });
  };

  const revokeKey = (key: ApiKeySummary) => {
    if (revokeKeyMutation.isPending) return;
    revokeKeyMutation.mutate(key.id, {
      onSuccess: () => {
        // If we were still showing this key's secret, drop it — it's dead now.
        setRevealed((r) => (r?.id === key.id ? null : r));
        setAwaitingId((id) => (id === key.id ? null : id));
      },
    });
  };

  const keys = keysQuery.data ?? [];
  const awaited = keys.find((k) => k.id === revealed?.id) ?? null;

  return (
    <PageShell>
      <DocumentTitle title="Connect · Tently" />
      <PageHeader
        concept="connect"
        title="Connect"
        description="Give your coding agent your team’s decisions while it writes code. Create a key, keep it in your environment, then add the Tently MCP server to your agent."
        actions={
          canCreate ? (
            <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
              <Plus /> Create key
            </Button>
          ) : undefined
        }
      />

      {revealed ? (
        <RevealedKey created={revealed} status={awaited} onDismiss={() => setRevealed(null)} />
      ) : null}

      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            {seesAll ? 'API keys' : 'Your API keys'}
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {seesAll
              ? 'Every key in this workspace. Each authenticates one editor or CI job, and stops working if the person who created it leaves the workspace.'
              : 'Each key authenticates one editor or CI job, and stops working if you leave the workspace.'}{' '}
            The secret is only shown once, when you create it.
          </p>
        </div>
        {canCreate || keys.length > 0 ? (
          <KeyList
            keys={keys}
            loading={keysQuery.isPending}
            loadError={
              keysQuery.isError
                ? keysQuery.error instanceof Error
                  ? keysQuery.error.message
                  : 'Request failed'
                : null
            }
            canCreate={canCreate}
            awaitingId={awaitingId}
            onCreate={() => setCreateOpen(true)}
            onRevoke={revokeKey}
            revoking={revokeKeyMutation.isPending}
          />
        ) : (
          <ViewerNotice />
        )}
      </section>

      <SetupGuide apiUrl={API_BASE} apiKey={revealed?.key ?? null} />

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Create API key</DialogTitle>
            <DialogDescription>
              Name it after where it will run, so you can tell your keys apart (optional). The
              secret is shown once on the next screen — copy it then.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              createKey();
            }}
          >
            <label htmlFor="new-key-name" className="block text-[13px] text-muted-foreground">
              Name
            </label>
            <Input
              id="new-key-name"
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder="e.g. MacBook Pro, CI"
              autoComplete="off"
              maxLength={80}
            />
          </form>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={createKeyMutation.isPending}
              onClick={createKey}
            >
              {createKeyMutation.isPending ? 'Creating…' : 'Create key'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}

/** Viewers can't mint keys (it's the read-only seat); say how to get one. */
function ViewerNotice() {
  return (
    <div className="flex items-start gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
      <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <p className="text-[13px] text-muted-foreground">
        <span className="font-medium text-foreground">Viewers can’t create API keys.</span> Ask a
        workspace owner to make you a member, then create your own key here. The setup below is the
        same once you have one.
      </p>
    </div>
  );
}

/**
 * The show-once secret box: prominent, with a copy control, a hard warning, and
 * the key's connection status (waiting for its first request, then connected).
 */
function RevealedKey({
  created,
  status,
  onDismiss,
}: {
  created: CreatedApiKey;
  /** The key as the list sees it now (null until the list has it). */
  status: ApiKeySummary | null;
  onDismiss: () => void;
}) {
  return (
    <div className="mb-7 rounded-xl border border-anchor/50 bg-anchor-soft/40 p-4">
      <div className="flex items-start gap-2.5">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-anchor" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">
            Copy your key now — you won’t see it again
          </p>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            This is the only time the full secret for{' '}
            <span className="font-medium text-foreground">{created.name || 'this key'}</span> is
            shown. Put it in your shell profile (step 1 below), never in a file in the repo. If you
            lose it, revoke it and create a new one.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <code className="readout min-w-0 flex-1 truncate rounded-md border border-border bg-surface px-3 py-2 text-[13px] text-foreground">
              {created.key}
            </code>
            <CopyButton
              value={created.key}
              label="Copy key"
              variant="outline"
              className="shrink-0"
            />
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground" aria-live="polite">
              {status ? <UsageState apiKey={status} awaiting /> : null}
            </p>
            <Button variant="ghost" size="sm" onClick={onDismiss}>
              I’ve saved it
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
