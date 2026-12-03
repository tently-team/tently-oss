'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { GhAvatar } from '@/components/gh-avatar';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuth } from '@/lib/auth';
import { useMembers, useRemoveMember, useUpdateMemberRole } from '@/lib/queries/workspaces';
import type { Role, WorkspaceMember } from '@/lib/types';
import { Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';

const ROLES: Role[] = ['owner', 'member', 'viewer'];

const ROLE_HINT: Record<Role, string> = {
  owner: 'Everything, including members, settings and deleting the workspace',
  member: 'Curate decisions, use the MCP gate, give feedback on findings',
  viewer: 'Read-only',
};

/** A role change that needs a second look: granting owner, or giving up your own. */
interface PendingRole {
  member: WorkspaceMember;
  role: Role;
  self: boolean;
}

/** The members table. Owners can change roles and remove; anyone can leave. */
export function MemberList({ isOwner }: { isOwner: boolean }) {
  const { session } = useAuth();
  const membersQuery = useMembers();
  const members = membersQuery.data ?? [];
  const updateRole = useUpdateMemberRole();
  const removeMember = useRemoveMember();
  const [pendingRole, setPendingRole] = useState<PendingRole | null>(null);

  const owners = members.filter((m) => m.role === 'owner').length;

  if (membersQuery.isPending) {
    return (
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center gap-4 px-4 py-3.5">
            <Skeleton className="size-8 rounded-full" />
            <Skeleton className="h-4 w-40" />
          </div>
        ))}
      </div>
    );
  }

  if (members.length === 0) {
    return (
      <EmptyState
        icon={<ConceptIcon concept="members" className="size-7 text-current" />}
        title="No members yet"
        body="Invite people to collaborate."
      />
    );
  }

  const change = (m: WorkspaceMember, role: Role, self: boolean) => {
    if (role === m.role) return;
    // Granting owner hands over settings and deletion; demoting yourself can't
    // be undone by you. Both get a confirm; the rest apply at once.
    if (role === 'owner' || (self && m.role === 'owner')) {
      setPendingRole({ member: m, role, self });
      return;
    }
    updateRole.mutate({ githubUserId: m.githubUserId, role, login: m.githubLogin, self });
  };

  return (
    <>
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
        {members.map((m) => {
          const isSelf = m.githubLogin === session?.login;
          // Guard the last owner from demotion/removal (mirrors the server).
          const lastOwner = m.role === 'owner' && owners <= 1;
          return (
            <div
              key={m.githubUserId}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5"
            >
              <GhAvatar
                login={m.githubLogin}
                hotlink={session?.mode === 'live'}
                size={32}
                className="size-8"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">
                  {m.githubLogin}
                  {isSelf ? <span className="ml-1.5 text-xs text-faint">(you)</span> : null}
                </p>
                {m.email ? <p className="truncate text-xs text-faint">{m.email}</p> : null}
              </div>

              {isOwner && !lastOwner ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={`Role of ${m.githubLogin}: ${m.role}. Change role`}
                      disabled={updateRole.isPending}
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-xs capitalize text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40 disabled:opacity-60"
                    >
                      {m.role} <ChevronDown className="size-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64">
                    {ROLES.map((r) => (
                      <DropdownMenuItem
                        key={r}
                        className="items-start"
                        onSelect={() => change(m, r, isSelf)}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block capitalize">{r}</span>
                          <span className="mt-0.5 block text-[12px] text-faint">
                            {ROLE_HINT[r]}
                          </span>
                        </span>
                        {r === m.role ? <Check className="mt-0.5 shrink-0 text-anchor" /> : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="px-2 text-xs capitalize text-muted-foreground">{m.role}</span>
              )}

              {(isOwner || isSelf) && !lastOwner ? (
                <ConfirmDialog
                  title={isSelf ? 'Leave this workspace?' : `Remove ${m.githubLogin}?`}
                  description={
                    isSelf
                      ? 'You’ll lose access to this workspace immediately. An owner can invite you back.'
                      : `${m.githubLogin} will lose access to this workspace immediately.`
                  }
                  confirmLabel={isSelf ? 'Leave' : 'Remove'}
                  pending={removeMember.isPending}
                  onConfirm={() =>
                    removeMember.mutate({ githubUserId: m.githubUserId, self: isSelf })
                  }
                  trigger={
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-critical hover:bg-critical-soft"
                    >
                      {isSelf ? 'Leave' : 'Remove'}
                    </Button>
                  }
                />
              ) : isSelf && lastOwner ? (
                <span className="text-[12px] text-faint">
                  The only owner — make someone else an owner to leave
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={pendingRole !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRole(null);
        }}
        destructive={pendingRole?.self ?? false}
        title={
          pendingRole?.self
            ? `Become a ${pendingRole.role}?`
            : `Make ${pendingRole?.member.githubLogin} an owner?`
        }
        description={
          pendingRole?.self
            ? 'You’ll lose owner access right away — members and settings. Only another owner can give it back.'
            : 'Owners can change settings, manage members and delete the workspace.'
        }
        confirmLabel={pendingRole?.self ? `Become ${pendingRole.role}` : 'Make owner'}
        pending={updateRole.isPending}
        onConfirm={() => {
          if (!pendingRole) return;
          updateRole.mutate({
            githubUserId: pendingRole.member.githubUserId,
            role: pendingRole.role,
            login: pendingRole.member.githubLogin,
            self: pendingRole.self,
          });
        }}
      />
    </>
  );
}
