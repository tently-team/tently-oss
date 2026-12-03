'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { EmptyState } from '@/components/empty-state';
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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ActivityLog } from '@/components/workspace/activity-log';
import { CreateInvite } from '@/components/workspace/create-invite';
import { InviteList } from '@/components/workspace/invite-list';
import { LlmKeySettings } from '@/components/workspace/llm-key-settings';
import { MemberList } from '@/components/workspace/member-list';
import { ReceivedInvites } from '@/components/workspace/received-invites';
import { RepoDefaultsSettings } from '@/components/workspace/repo-defaults-settings';
import { useAuth } from '@/lib/auth';
import { useDeleteWorkspace, useUpdateWorkspace } from '@/lib/queries/workspaces';
import { Trash2 } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

type Tab = 'general' | 'members' | 'invites' | 'repos' | 'ai' | 'activity';
const TABS: readonly Tab[] = ['general', 'members', 'invites', 'repos', 'ai', 'activity'];

/** `?tab=` → a tab; anything else is General. */
function parseTab(value: string | null): Tab {
  return value && (TABS as readonly string[]).includes(value) ? (value as Tab) : 'general';
}

export default function WorkspaceSettingsPage() {
  // useSearchParams (the tab lives in the URL) needs a Suspense boundary at build.
  return (
    <Suspense fallback={null}>
      <WorkspaceSettings />
    </Suspense>
  );
}

function WorkspaceSettings() {
  const { session } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  // The tab is the URL's `?tab=` — linkable (a failed-key notice on a PR links
  // to `?tab=ai`), and Back/forward land on the tab they left. Changing it
  // replaces the entry rather than stacking one per click.
  const tab = parseTab(params.get('tab'));
  const setTab = (next: Tab) => {
    const query = new URLSearchParams(params.toString());
    if (next === 'general') query.delete('tab');
    else query.set('tab', next);
    const search = query.toString();
    router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false });
  };
  const isOwner = session?.role === 'owner';

  return (
    <PageShell>
      <DocumentTitle title="Workspace settings · Tently" />
      <PageHeader
        concept="members"
        title="Workspace settings"
        description="Manage this workspace, its members, invitations, repository defaults and AI provider, and see its activity."
      />

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        {/* At phone width the tabs scroll inside their own row, not the page. */}
        <TabsList className="-mx-1 flex max-w-full overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <TabsTrigger value="general" className="inline-flex shrink-0 items-center gap-1.5">
            <ConceptIcon concept="general" className="text-current" />
            General
          </TabsTrigger>
          <TabsTrigger value="members" className="inline-flex shrink-0 items-center gap-1.5">
            <ConceptIcon concept="members" className="text-current" />
            Members
          </TabsTrigger>
          <TabsTrigger value="invites" className="inline-flex shrink-0 items-center gap-1.5">
            <ConceptIcon concept="invites" className="text-current" />
            Invites
          </TabsTrigger>
          <TabsTrigger value="repos" className="inline-flex shrink-0 items-center gap-1.5">
            <ConceptIcon concept="repoDefaults" className="text-current" />
            <span className="whitespace-nowrap">Repository defaults</span>
          </TabsTrigger>
          <TabsTrigger value="ai" className="inline-flex shrink-0 items-center gap-1.5">
            <ConceptIcon concept="aiProvider" className="text-current" />
            <span className="whitespace-nowrap">AI provider</span>
          </TabsTrigger>
          {/* The workspace's audit log: owners only (the API refuses others). */}
          {isOwner ? (
            <TabsTrigger value="activity" className="inline-flex shrink-0 items-center gap-1.5">
              <ConceptIcon concept="history" className="text-current" />
              Activity
            </TabsTrigger>
          ) : null}
        </TabsList>
      </Tabs>

      <div className="mt-6">
        {tab === 'general' ? <General isOwner={isOwner} /> : null}
        {tab === 'members' ? <MemberList isOwner={isOwner} /> : null}
        {tab === 'invites' ? (
          <div className="space-y-8">
            <ReceivedInvites />
            {isOwner ? (
              <>
                <CreateInvite />
                <InviteList isOwner />
              </>
            ) : (
              <EmptyState
                icon={<ConceptIcon concept="invites" className="size-7 text-current" />}
                title="Only owners invite people"
                body="Ask a workspace owner to invite a teammate. Invitations sent to you show here and in the workspace switcher."
              />
            )}
          </div>
        ) : null}
        {tab === 'repos' ? <RepoDefaultsSettings /> : null}
        {tab === 'ai' ? <LlmKeySettings /> : null}
        {tab === 'activity' && isOwner ? <ActivityLog /> : null}
      </div>
    </PageShell>
  );
}

function General({ isOwner }: { isOwner: boolean }) {
  const { session, refreshSession } = useAuth();
  const update = useUpdateWorkspace();
  const [name, setName] = useState(session?.orgName ?? '');
  // A refreshed session (after the rename, or another tab's) is the new baseline.
  useEffect(() => setName(session?.orgName ?? ''), [session?.orgName]);
  const dirty = name.trim() !== '' && name.trim() !== session?.orgName;

  return (
    <div className="space-y-6">
      <section className="overflow-hidden rounded-xl border border-border bg-surface">
        <header className="border-b border-border px-5 py-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <ConceptIcon concept="general" className="size-4" />
            General
          </h2>
        </header>
        <div className="space-y-4 px-5 py-4">
          <div className="space-y-2">
            <label htmlFor="ws-name" className="block text-[13px] text-muted-foreground">
              Workspace name
            </label>
            <div className="flex gap-2">
              <Input
                id="ws-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={!isOwner}
                maxLength={120}
                className="max-w-sm"
              />
              {isOwner ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!dirty || update.isPending}
                  // The topbar, this form and the delete check all read the
                  // session's name: re-read it once the rename lands.
                  onClick={() => update.mutate(name.trim(), { onSuccess: () => refreshSession() })}
                >
                  {update.isPending ? 'Saving…' : 'Save'}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      {isOwner ? <DangerZone /> : null}
    </div>
  );
}

function DangerZone() {
  const { session } = useAuth();
  const remove = useDeleteWorkspace();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState('');
  const matches = confirm.trim() === session?.orgName;
  // The personal workspace (keyed to a GitHub login) stays: it is the account's
  // home, and deleting it would only make sign-in create a fresh one.
  const personal = Boolean(session?.orgLogin);

  return (
    <section className="overflow-hidden rounded-xl border border-critical/40 bg-surface">
      <header className="border-b border-critical/40 px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-critical">
          <ConceptIcon concept="dangerZone" className="size-4 text-critical" />
          Danger zone
        </h2>
      </header>
      <div className="flex flex-col gap-4 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-foreground">Delete workspace</p>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {personal
              ? 'Your personal workspace can’t be deleted. Delete its repositories to remove their data.'
              : 'Permanently remove this workspace and all of its repositories, decisions, findings, and members. This cannot be undone.'}
          </p>
        </div>
        {personal ? null : (
          <Button
            variant="danger"
            size="sm"
            className="shrink-0 border border-critical/40"
            onClick={() => {
              setConfirm('');
              setOpen(true);
            }}
          >
            <Trash2 className="size-4" /> Delete
          </Button>
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {session?.orgName}?</DialogTitle>
            <DialogDescription>
              This permanently deletes the workspace and everything in it. Type the workspace name
              to confirm.
            </DialogDescription>
          </DialogHeader>
          <Input
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder={session?.orgName ?? ''}
            aria-label="Workspace name, to confirm"
            autoComplete="off"
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              className="border border-critical/40"
              disabled={!matches || remove.isPending}
              onClick={() => remove.mutate()}
            >
              <Trash2 className="size-4" /> Delete this workspace
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
