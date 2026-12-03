'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { useAcceptInvite, useDeclineInvite, useReceivedInvites } from '@/lib/queries/workspaces';

/**
 * Invitations addressed to the current user's email — shown to everyone (not just
 * owners), here and in the workspace switcher. Accepting joins the workspace and
 * switches into it; declining removes the invitation.
 */
export function ReceivedInvites() {
  const received = useReceivedInvites().data ?? [];
  const accept = useAcceptInvite();
  const decline = useDeclineInvite();

  if (received.length === 0) return null;

  return (
    <section className="overflow-hidden rounded-xl border border-anchor/40 bg-surface">
      <header className="flex items-center gap-2 border-b border-border px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ConceptIcon concept="contact" className="size-4" />
          Invitations you’ve received
        </h2>
      </header>
      <div className="divide-y divide-border">
        {received.map((inv) => (
          <div key={inv.token} className="flex items-center gap-4 px-5 py-3.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">
                {inv.orgName}
                <span className="ml-2 text-xs capitalize text-faint">{inv.role}</span>
              </p>
              <p className="mt-0.5 text-xs text-faint">
                invited <RelativeTime iso={inv.createdAt} />
                {inv.expiresAt ? (
                  <>
                    {' · expires '}
                    <RelativeTime iso={inv.expiresAt} />
                  </>
                ) : null}
              </p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={accept.isPending || decline.isPending}
                onClick={() => decline.mutate(inv.token)}
              >
                Decline
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={accept.isPending || decline.isPending}
                onClick={() => accept.mutate(inv.token)}
              >
                {accept.isPending ? 'Joining…' : 'Accept'}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
