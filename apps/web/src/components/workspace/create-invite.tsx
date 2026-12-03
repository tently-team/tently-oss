'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useCreateInvite } from '@/lib/queries/workspaces';
import type { InviteKind, Role } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Copy } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

/** Roles any invite may grant — never owner (ownership is an in-app promotion,
 * mirrors the server's CHECK invites_role_not_owner). */
const INVITE_ROLES: Role[] = ['member', 'viewer'];

/** Owner-only form to mint an email invite or a shareable-link invite. */
export function CreateInvite() {
  const create = useCreateInvite();
  const [kind, setKind] = useState<InviteKind>('email');
  const [role, setRole] = useState<Role>('member');
  const [email, setEmail] = useState('');
  // The accept link for the just-created invite — shown so it's deliverable even
  // when email isn't configured (owner can copy it).
  const [lastUrl, setLastUrl] = useState<string | null>(null);

  const roles = INVITE_ROLES;
  const emailValid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());

  const submit = () => {
    if (kind === 'email' && !emailValid) return;
    create.mutate(
      {
        kind,
        role,
        email: kind === 'email' ? email.trim() : undefined,
        expiresInDays: 14,
      },
      {
        onSuccess: (inv) => {
          setLastUrl(`${window.location.origin}/invite/${inv.token}`);
          if (inv.kind === 'link') {
            void navigator.clipboard?.writeText(`${window.location.origin}/invite/${inv.token}`);
            toast.success('Invite link created and copied');
          } else {
            toast.success(`Invitation sent to ${inv.invitedEmail}`);
            setEmail('');
          }
        },
      },
    );
  };

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-surface">
      <header className="border-b border-border px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ConceptIcon concept="invites" className="size-4" />
          Invite teammates
        </h2>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Add people to this workspace by email or a shareable link. Invites grant member or viewer;
          promote to owner in the members list after they join.
        </p>
      </header>
      <div className="space-y-4 px-5 py-4">
        <Segment
          value={kind}
          onChange={(k) => {
            setKind(k);
            setLastUrl(null);
          }}
          options={[
            { value: 'email', label: 'By email' },
            { value: 'link', label: 'Shareable link' },
          ]}
        />

        <div className="flex flex-wrap items-end gap-3">
          {kind === 'email' ? (
            <div className="min-w-[220px] flex-1 space-y-1.5">
              <label htmlFor="inv-email" className="block text-[13px] text-muted-foreground">
                Email address
              </label>
              <Input
                id="inv-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="teammate@example.com"
                onKeyDown={(e) => e.key === 'Enter' && submit()}
              />
            </div>
          ) : null}

          <div className="space-y-1.5">
            <label htmlFor="inv-role" className="block text-[13px] text-muted-foreground">
              Role
            </label>
            <Select
              id="inv-role"
              value={role}
              onChange={setRole}
              options={roles.map((r) => ({
                value: r,
                label: r.charAt(0).toUpperCase() + r.slice(1),
              }))}
              className="w-32"
            />
          </div>

          <Button
            variant="primary"
            size="sm"
            disabled={create.isPending || (kind === 'email' && !emailValid)}
            onClick={submit}
          >
            {create.isPending ? 'Creating…' : kind === 'link' ? 'Create link' : 'Send invitation'}
          </Button>
        </div>

        {lastUrl ? (
          <div className="space-y-1.5">
            {kind === 'email' ? (
              <p className="text-xs text-faint">
                Email sent. You can also copy the invite link and share it directly:
              </p>
            ) : null}
            <div className="flex items-center gap-2 rounded-md border border-border bg-surface-2/40 px-3 py-2">
              <code className="readout min-w-0 flex-1 truncate text-[13px] text-foreground">
                {lastUrl}
              </code>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(lastUrl);
                  toast.success('Copied');
                }}
              >
                <Copy className="size-3.5" /> Copy
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function Segment<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <div className="inline-flex rounded-md border border-border p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded px-3 py-1 text-xs transition-colors',
            value === o.value
              ? 'bg-surface-2 font-medium text-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
