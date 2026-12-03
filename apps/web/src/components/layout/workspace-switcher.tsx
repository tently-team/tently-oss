'use client';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAuth } from '@/lib/auth';
import {
  useAcceptInvite,
  useCreateWorkspace,
  useDeclineInvite,
  useReceivedInvites,
  useSwitchWorkspace,
  useWorkspaces,
} from '@/lib/queries/workspaces';
import { cn } from '@/lib/utils';
import { Check, ChevronsUpDown, Loader2, Mail, Plus, Settings } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';

/** The active-workspace switcher in the top bar — lists memberships, switches, and
 * opens create/settings. Sits left of the repo switcher. */
export function WorkspaceSwitcher() {
  const { session } = useAuth();
  const workspaces = useWorkspaces().data ?? [];
  const switchWs = useSwitchWorkspace();
  const invites = useReceivedInvites().data ?? [];
  const accept = useAcceptInvite();
  const decline = useDeclineInvite();
  const router = useRouter();
  const [createOpen, setCreateOpen] = useState(false);

  // Populated in both modes now (demo carries its seeded active workspace id),
  // so the active row gets its check and clicking it is a real no-op.
  const activeId = session?.orgId;
  const activeName = session?.orgName ?? 'Workspace';

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Workspace: ${activeName}. Switch workspace${invites.length > 0 ? ` (${invites.length} invitation${invites.length === 1 ? '' : 's'})` : ''}`}
            className="flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
          >
            <span className="max-w-[96px] truncate sm:max-w-[160px]">{activeName}</span>
            {switchWs.isPending ? (
              <Loader2 className="size-3.5 shrink-0 animate-spin text-faint" />
            ) : (
              <ChevronsUpDown className="size-3.5 shrink-0 text-faint" />
            )}
            {invites.length > 0 ? (
              <span
                aria-hidden
                className="grid size-4 shrink-0 place-items-center rounded-full bg-anchor text-[10px] font-semibold text-background"
              >
                {invites.length}
              </span>
            ) : null}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          {invites.length > 0 ? (
            <>
              <DropdownMenuLabel>Invitations</DropdownMenuLabel>
              {invites.map((inv) => (
                <div key={inv.token} className="flex items-center gap-2 px-2 py-1.5 text-[13px]">
                  <Mail className="size-3.5 shrink-0 text-anchor" />
                  <span className="min-w-0 flex-1 truncate">
                    {inv.orgName}
                    <span className="ml-1.5 text-[11px] capitalize text-faint">{inv.role}</span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[12px]"
                    disabled={decline.isPending || accept.isPending}
                    onClick={() => decline.mutate(inv.token)}
                  >
                    Decline
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="h-6 px-2 text-[12px]"
                    disabled={decline.isPending || accept.isPending}
                    onClick={() => accept.mutate(inv.token)}
                  >
                    Join
                  </Button>
                </div>
              ))}
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
          {workspaces.map((w) => (
            <DropdownMenuItem
              key={w.id}
              disabled={switchWs.isPending}
              onClick={() => w.id !== activeId && switchWs.mutate(w.id)}
              className="justify-between"
            >
              <span className="min-w-0 flex-1 truncate">{w.name}</span>
              <span className="ml-2 flex items-center gap-2">
                <span className="text-[11px] text-faint capitalize">{w.role}</span>
                {w.id === activeId ? <Check className="size-4 text-anchor" /> : null}
              </span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => router.push('/settings')}>
            <Settings className="size-4 text-faint" /> Workspace settings…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
            <Plus className="size-4 text-faint" /> Create workspace…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} />
    </>
  );
}

export function CreateWorkspaceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const create = useCreateWorkspace();
  const [name, setName] = useState('');

  const submit = () => {
    const trimmed = name.trim();
    // Enter while a create is in flight must not make a second workspace.
    if (trimmed && !create.isPending) create.mutate(trimmed);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create a workspace</DialogTitle>
          <DialogDescription>
            A workspace groups repositories, decisions, and members. You’ll be its owner.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <label htmlFor="create-ws-name" className="block text-[13px] text-muted-foreground">
            Name
          </label>
          <Input
            id="create-ws-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Platform team"
            maxLength={120}
            onKeyDown={(e) => e.key === 'Enter' && submit()}
          />
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            className={cn(create.isPending && 'opacity-70')}
            disabled={create.isPending || name.trim() === ''}
            onClick={submit}
          >
            {create.isPending ? 'Creating…' : 'Create workspace'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
