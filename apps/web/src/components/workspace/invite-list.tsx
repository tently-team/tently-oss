'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { useInvites, useRevokeInvite } from '@/lib/queries/workspaces';
import { Copy, Mail } from 'lucide-react';
import { toast } from 'sonner';

/** The invite URL a shareable-link token resolves to (the accept page). */
function inviteUrl(token: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/invite/${token}`;
}

/**
 * Pending invites — copy the link or revoke. Owners only: the API keeps the
 * list (and its tokens) from everyone else, so there's nothing to show them.
 */
export function InviteList({ isOwner }: { isOwner: boolean }) {
  const invites = useInvites({ enabled: isOwner }).data ?? [];
  const revoke = useRevokeInvite();

  if (!isOwner) return null;

  if (invites.length === 0) {
    return (
      <EmptyState
        icon={<Mail className="size-7" />}
        title="No pending invites"
        body="Invite people by email or a shareable link."
      />
    );
  }

  const copy = (token: string) => {
    void navigator.clipboard?.writeText(inviteUrl(token));
    toast.success('Invite link copied');
  };

  return (
    <div>
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground">
        <ConceptIcon concept="invites" className="size-4" />
        Pending invites
      </h3>
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
        {invites.map((inv) => (
          <div key={inv.id} className="flex items-center gap-4 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">
                {inv.kind === 'email' ? inv.invitedEmail : 'Shareable link'}
                <span className="ml-2 text-xs capitalize text-faint">{inv.role}</span>
              </p>
              <p className="mt-0.5 text-xs text-faint">
                {inv.kind === 'link'
                  ? `${inv.usedCount}${inv.maxUses ? `/${inv.maxUses}` : ''} used`
                  : 'email sent'}
                {inv.expiresAt ? (
                  <>
                    {' · expires '}
                    <RelativeTime iso={inv.expiresAt} />
                  </>
                ) : null}
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={() => copy(inv.token)}>
              <Copy className="size-3.5" /> Copy link
            </Button>
            {isOwner ? (
              <ConfirmDialog
                title="Revoke this invite?"
                description={
                  inv.kind === 'email'
                    ? `The invite sent to ${inv.invitedEmail} will stop working.`
                    : 'The shareable link will stop working for anyone who has it.'
                }
                confirmLabel="Revoke"
                pending={revoke.isPending}
                onConfirm={() => revoke.mutate(inv.id)}
                trigger={
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-critical hover:bg-critical-soft"
                  >
                    Revoke
                  </Button>
                }
              />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
