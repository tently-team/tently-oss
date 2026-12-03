'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { usePermissions } from '@/lib/permissions';
import { useLlmKey, useRemoveLlmKey, useSetLlmKey } from '@/lib/queries/llm-key';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';

/** Mirrors the server's shape check (`openRouterApiKeySchema` in @repo/core). */
const OPENROUTER_KEY = /^sk-or-[A-Za-z0-9_-]{10,}$/;

/**
 * "AI provider" settings: which OpenRouter key this workspace's reviews and
 * indexing bill to. Everyone sees the status; only owners (`llmKey.manage`) can
 * set, replace or remove the key.
 */
export function LlmKeySettings() {
  const { can } = usePermissions();
  const canManage = can('llmKey.manage');
  const status = useLlmKey();
  const save = useSetLlmKey();
  const remove = useRemoveLlmKey();
  const [draft, setDraft] = useState('');

  const key = status.data;
  const trimmed = draft.trim();
  const shapeOk = OPENROUTER_KEY.test(trimmed);

  const submit = () => {
    if (!shapeOk || save.isPending) return;
    save.mutate(trimmed, { onSuccess: () => setDraft('') });
  };

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-surface">
      <header className="border-b border-border px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ConceptIcon concept="aiProvider" className="size-4" />
          Model API key
        </h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Use your own OpenRouter key for this workspace. It&apos;s encrypted at rest, used only for
          this workspace&apos;s reviews and indexing, and OpenRouter bills the usage to you.
        </p>
      </header>

      <div className="space-y-4 px-5 py-4">
        {status.isPending ? (
          <Skeleton className="h-5 w-56" />
        ) : status.isError ? (
          <p className="text-[13px] text-critical">Could not load the key status.</p>
        ) : key === null || key === undefined ? (
          <p className="text-[13px] text-muted-foreground">
            Bringing your own key isn&apos;t enabled on this server. This workspace uses
            Tently&apos;s key.
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-foreground">Status</p>
                {key.configured ? (
                  <p className="text-[13px] text-muted-foreground">
                    Using your key{' '}
                    <code className="readout text-foreground">••••{key.lastFour}</code>
                    {key.updatedAt ? (
                      <>
                        {' · updated '}
                        <RelativeTime iso={key.updatedAt} />
                      </>
                    ) : null}
                  </p>
                ) : (
                  <p className="text-[13px] text-muted-foreground">Using Tently&apos;s key</p>
                )}
              </div>
              {canManage && key.configured ? (
                <ConfirmDialog
                  trigger={
                    <Button
                      variant="danger"
                      size="sm"
                      className="shrink-0 border border-critical/40"
                      disabled={remove.isPending}
                    >
                      <Trash2 className="size-4" /> Remove
                    </Button>
                  }
                  title="Remove your API key?"
                  description="Reviews and indexing for this workspace will go back to using Tently's key."
                  confirmLabel="Remove key"
                  pending={remove.isPending}
                  onConfirm={() => remove.mutate()}
                />
              ) : null}
            </div>

            {canManage ? (
              <div className="space-y-2 border-t border-border pt-4">
                <label htmlFor="llm-key" className="block text-[13px] text-muted-foreground">
                  {key.configured ? 'Replace key' : 'OpenRouter API key'}
                </label>
                <div className="flex gap-2">
                  <Input
                    id="llm-key"
                    type="password"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && submit()}
                    placeholder="sk-or-v1-…"
                    autoComplete="off"
                    spellCheck={false}
                    className="max-w-sm"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!shapeOk || save.isPending}
                    onClick={submit}
                  >
                    {save.isPending ? 'Verifying…' : key.configured ? 'Replace' : 'Save'}
                  </Button>
                </div>
                {trimmed && !shapeOk ? (
                  <p className="text-xs text-faint">OpenRouter keys start with “sk-or-”.</p>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-faint">Only workspace owners can change the key.</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
