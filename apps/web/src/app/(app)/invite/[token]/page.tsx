'use client';

import { EmptyState } from '@/components/empty-state';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageShell } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { acceptInvite, previewInvite } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useDeclineInvite, useSwitchWorkspace } from '@/lib/queries/workspaces';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, Mail } from 'lucide-react';
import { useParams } from 'next/navigation';
import { toast } from 'sonner';

/**
 * Accept-invite landing. AuthGate (the (app) layout) guarantees a session — an
 * unauthenticated visitor is bounced through GitHub login with `next` set here.
 * Accepting binds to the session identity server-side and makes the joined
 * workspace active, so we hard-navigate to /overview to reload the new scope.
 * The preview says up front what would stop it (wrong address, already a
 * member), and who sent it.
 */
export default function AcceptInvitePage() {
  const { token } = useParams<{ token: string }>();
  const { session } = useAuth();
  const preview = useQuery({
    queryKey: ['invite-preview', token],
    queryFn: () => previewInvite(token),
    retry: false,
  });
  const accept = useMutation({
    mutationFn: () => acceptInvite(token),
    onSuccess: () => window.location.assign('/overview'),
    onError: (e) =>
      toast.error('Could not accept invite', {
        description: e instanceof Error ? e.message : 'Request failed.',
      }),
  });
  const decline = useDeclineInvite();
  const switchTo = useSwitchWorkspace();
  const data = preview.data;

  return (
    <PageShell className="flex min-h-[70dvh] items-center justify-center">
      <DocumentTitle title="Accept invite · Tently" />
      {preview.isPending ? (
        <p className="text-sm text-muted-foreground">Loading invite…</p>
      ) : preview.isError || !data ? (
        <EmptyState
          icon={<AlertTriangle className="size-7" />}
          title="This invite can’t be used"
          body={
            preview.error instanceof Error
              ? preview.error.message
              : 'This invite is invalid, expired, or already used.'
          }
          action={
            <Button variant="outline" size="sm" onClick={() => window.location.assign('/overview')}>
              Go to dashboard
            </Button>
          }
        />
      ) : (
        <div className="w-full max-w-md rounded-xl border border-border bg-surface p-6 text-center">
          <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-anchor-soft text-anchor">
            <Mail className="size-6" />
          </div>
          <h1 className="text-lg font-semibold text-foreground">Join {data.orgName}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {data.invitedBy ? (
              <>
                <span className="font-medium text-foreground">{data.invitedBy}</span> invited you
              </>
            ) : (
              'You’ve been invited'
            )}{' '}
            as a <span className="font-medium capitalize">{data.role}</span>.
          </p>

          {data.alreadyMember ? (
            <p className="mt-4 rounded-md border border-border bg-surface-2 px-3 py-2 text-[13px] text-muted-foreground">
              You’re already a member of {data.orgName}.
            </p>
          ) : data.emailMismatch ? (
            <p className="mt-4 rounded-md border border-drift/25 bg-drift/[0.07] px-3 py-2 text-left text-[13px] leading-relaxed text-drift">
              This invite was sent to an email address that isn’t verified on the GitHub account
              you’re signed in with{session ? ` (${session.login})` : ''}. Sign in with the account
              that uses that address, or ask {data.invitedBy ?? 'an owner'} for an invite link.
            </p>
          ) : (
            <p className="mt-3 text-[12px] text-faint">
              Joining switches you to {data.orgName}. Your other workspaces stay in the switcher.
            </p>
          )}

          <div className="mt-6 flex justify-center gap-2">
            {data.alreadyMember ? (
              <Button
                variant="primary"
                size="sm"
                disabled={switchTo.isPending}
                onClick={() => switchTo.mutate(data.orgId)}
              >
                Open {data.orgName}
              </Button>
            ) : (
              <>
                {data.kind === 'email' && !data.emailMismatch ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={decline.isPending || accept.isPending}
                    onClick={() =>
                      decline.mutate(token, {
                        onSuccess: () => window.location.assign('/overview'),
                      })
                    }
                  >
                    Decline
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => window.location.assign('/overview')}
                >
                  Not now
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={accept.isPending || data.emailMismatch === true}
                  onClick={() => accept.mutate()}
                >
                  {accept.isPending ? 'Joining…' : `Join ${data.orgName}`}
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </PageShell>
  );
}
