'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { CopyButton } from '@/components/connect/copy-block';
import { DocumentTitle } from '@/components/layout/document-title';

import { PageHeader, PageShell } from '@/components/layout/page-header';
import { BranchSelect } from '@/components/repos/branch-select';
import { DeferredNote, LastIndexed, RepoPowerCard } from '@/components/repos/repo-power';
import { RepoStatus, repoStatus, shortSha } from '@/components/repos/repo-status';
import { BRANCH_MODES, CHECK_MODES, TRIGGER_MODES } from '@/components/repos/review-options';
import {
  SaveBar,
  Segmented,
  SettingInfoRow,
  SettingRow,
  SettingSwitchRow,
  SettingsCard,
} from '@/components/settings/settings-ui';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { usePermissions } from '@/lib/permissions';
import { useGithubAccess, useGithubAppInfo } from '@/lib/queries/github';
import {
  useRemoveRepo,
  useRepoBranches,
  useRepoCommit,
  useRepos,
  useUpdateRepoSettings,
} from '@/lib/queries/repos';
import type { Repo, ReviewBranchMode, ReviewCheckMode, ReviewTriggerMode } from '@/lib/types';
import {
  Asterisk,
  Check,
  ChevronDown,
  GitBranch,
  GitCommitHorizontal,
  Info,
  ListFilter,
  Loader2,
  type LucideIcon,
  ShieldAlert,
  SquareArrowOutUpRight,
  Trash2,
} from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

export default function SettingsPage() {
  // The repo is the `[repoId]` route segment; the layout above already
  // guaranteed it exists, so this is a straight lookup.
  const { repoId } = useParams<{ repoId: string }>();
  const repo = (useRepos().data ?? []).find((r) => r.id === repoId);

  if (!repo) return null;

  return (
    <PageShell>
      <DocumentTitle title="Repository settings · Tently" />
      <PageHeader
        concept="repoSettings"
        title="Repository settings"
        description={`Configuration for ${repo.name}.`}
      />
      <RepoSettings repo={repo} />
    </PageShell>
  );
}

function RepoSettings({ repo }: { repo: Repo }) {
  // Members and viewers see the settings, read-only: the server refuses their writes.
  const canManage = usePermissions().can('repos.manage');
  const status = repoStatus(repo);
  return (
    <div className="space-y-5">
      {canManage ? null : (
        <p className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px] text-muted-foreground">
          <Info aria-hidden className="size-4 shrink-0" />
          Only owners can change these settings.
        </p>
      )}

      <RepoPowerCard repo={repo} />

      <SettingsCard
        concept="repos"
        title="Repository"
        description={`Read-only details for ${repo.name}.`}
      >
        <dl className="divide-y divide-border">
          <SettingInfoRow label="Full name">
            <span className="readout text-foreground">{repo.fullName}</span>
          </SettingInfoRow>
          <SettingInfoRow label="Default branch">
            <span className="readout text-foreground">{repo.defaultBranch || '—'}</span>
          </SettingInfoRow>
          <SettingInfoRow label="Index status">
            <span className="flex flex-col items-end gap-0.5">
              <RepoStatus repo={repo} className="justify-end" />
              {(status.key === 'failed' || status.key === 'disconnected') && repo.indexError ? (
                <span className="max-w-xs whitespace-normal text-[12px] text-muted-foreground">
                  {repo.indexError}
                </span>
              ) : null}
              <DeferredNote repo={repo} />
            </span>
          </SettingInfoRow>
          <SettingInfoRow label="Last indexed">
            <LastIndexed repo={repo} className="text-foreground" />
            {repo.indexState === 'READY' && repo.indexUpdatedAt ? null : (
              <span className="text-faint">—</span>
            )}
          </SettingInfoRow>
          <SettingInfoRow label="Last indexed commit">
            <LastIndexedCommit repo={repo} />
          </SettingInfoRow>
        </dl>
      </SettingsCard>

      <ReviewSettings repo={repo} readOnly={!canManage} />

      {canManage ? <DangerZone repo={repo} /> : null}
    </div>
  );
}

/**
 * Ask before leaving the page with unsaved changes: closing or reloading the
 * tab (`beforeunload`), and following an in-app link (a capture-phase click
 * guard, since the app router has no navigation event to cancel).
 */
function useUnsavedChangesGuard(dirty: boolean) {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    const onClick = (e: MouseEvent) => {
      if (!dirtyRef.current || e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // a new tab keeps this one
      const link = (e.target as Element | null)?.closest?.('a[href]');
      if (!(link instanceof HTMLAnchorElement) || link.target === '_blank') return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) {
        return;
      }
      if (!window.confirm('Leave without saving? Your changes to these settings will be lost.')) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, []);
}

/** Order-insensitive-ish equality for the pattern lists (compares as saved). */
function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * The repo's review settings — when, which branches, the check, dependency
 * updates — as one form with one save, built from the same pieces as the
 * workspace's repository defaults (`components/settings/settings-ui.tsx`).
 */
function ReviewSettings({ repo, readOnly }: { repo: Repo; readOnly: boolean }) {
  const update = useUpdateRepoSettings();
  const [trigger, setTrigger] = useState<ReviewTriggerMode>(repo.reviewTriggerMode);
  const [branchMode, setBranchMode] = useState<ReviewBranchMode>(repo.reviewBranchMode);
  const [patterns, setPatterns] = useState<string[]>(repo.reviewBranchPatterns);
  const [checkMode, setCheckMode] = useState<ReviewCheckMode>(repo.reviewCheckMode);
  const [dependencies, setDependencies] = useState(repo.reviewDependencyPrs);
  // The repo's real branches, fetched only while the custom editor is showing.
  const branchesQuery = useRepoBranches(repo.id, branchMode === 'custom');

  const branch = repo.defaultBranch || 'the default branch';
  const patternsChanged = branchMode === 'custom' && !sameList(patterns, repo.reviewBranchPatterns);
  const dirty =
    trigger !== repo.reviewTriggerMode ||
    branchMode !== repo.reviewBranchMode ||
    patternsChanged ||
    checkMode !== repo.reviewCheckMode ||
    dependencies !== repo.reviewDependencyPrs;
  const valid = branchMode !== 'custom' || patterns.length > 0;
  const disabled = readOnly || update.isPending;

  const discard = () => {
    setTrigger(repo.reviewTriggerMode);
    setBranchMode(repo.reviewBranchMode);
    setPatterns(repo.reviewBranchPatterns);
    setCheckMode(repo.reviewCheckMode);
    setDependencies(repo.reviewDependencyPrs);
  };

  // The repo changed under the form (a save landed, another tab or teammate
  // changed it, a refetch): take the server's values unless something was
  // edited since the form was last seeded (`base`), which a save would lose.
  const edited = (base: Repo) =>
    trigger !== base.reviewTriggerMode ||
    branchMode !== base.reviewBranchMode ||
    (branchMode === 'custom' && !sameList(patterns, base.reviewBranchPatterns)) ||
    checkMode !== base.reviewCheckMode ||
    dependencies !== base.reviewDependencyPrs;
  const editedRef = useRef(edited);
  editedRef.current = edited;
  const base = useRef(repo);
  const serverValues = [
    repo.id,
    repo.reviewTriggerMode,
    repo.reviewBranchMode,
    repo.reviewBranchPatterns.join('\n'),
    repo.reviewCheckMode,
    repo.reviewDependencyPrs,
  ].join('|');
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the server's values
  useEffect(() => {
    const previous = base.current;
    base.current = repo;
    if (previous === repo || editedRef.current(previous)) return;
    setTrigger(repo.reviewTriggerMode);
    setBranchMode(repo.reviewBranchMode);
    setPatterns(repo.reviewBranchPatterns);
    setCheckMode(repo.reviewCheckMode);
    setDependencies(repo.reviewDependencyPrs);
  }, [serverValues]);

  useUnsavedChangesGuard(dirty && !readOnly);
  const save = () => {
    if (!dirty || !valid) return;
    update.mutate({
      id: repo.id,
      mode: branchMode,
      patterns: branchMode === 'custom' ? patterns : [],
      reviewTriggerMode: trigger,
      reviewCheckMode: checkMode,
      reviewDependencyPrs: dependencies,
    });
  };

  return (
    <div className="space-y-3">
      <SettingsCard
        concept="reviews"
        title="Reviews"
        description={
          <>
            When and how Tently reviews this repository’s pull requests. Commenting{' '}
            <span className="readout">@tently review</span> on one always works.
          </>
        }
      >
        <SettingRow concept="reviewTrigger" title="When to review">
          <Segmented
            label="When to review"
            value={trigger}
            options={TRIGGER_MODES}
            onChange={setTrigger}
            disabled={disabled}
          />
        </SettingRow>

        <SettingRow concept="branches" title="Branches">
          <Segmented
            label="Branches to review"
            value={branchMode}
            options={BRANCH_MODES.map((m) => ({ ...m, describe: m.describe(branch) }))}
            onChange={setBranchMode}
            disabled={disabled}
          />
          {branchMode === 'custom' ? (
            <div className="mt-3 space-y-1.5">
              <span className="block text-[12px] text-muted-foreground">
                Pick the branches to review. You can also type a glob pattern like{' '}
                <span className="readout">release/*</span> and add it.
              </span>
              {readOnly ? (
                <p className="readout text-[13px] text-foreground">
                  {patterns.length > 0 ? patterns.join(', ') : '—'}
                </p>
              ) : (
                <BranchSelect
                  value={patterns}
                  onChange={setPatterns}
                  branches={branchesQuery.data ?? []}
                  defaultBranch={repo.defaultBranch}
                  loading={branchesQuery.isLoading}
                />
              )}
              {patterns.length === 0 && !readOnly ? (
                <p className="text-[12px] text-critical">Add at least one branch.</p>
              ) : null}
            </div>
          ) : null}
        </SettingRow>

        <SettingRow concept="reviewCheck" title="Check result">
          <Segmented
            label="Check result"
            value={checkMode}
            options={CHECK_MODES}
            onChange={setCheckMode}
            disabled={disabled}
          />
        </SettingRow>

        <SettingSwitchRow
          concept="dependencyUpdates"
          title="Review dependency updates"
          hint={
            dependencies
              ? 'Tently reviews pull requests from Dependabot, Renovate and similar bots like any other.'
              : 'Tently skips pull requests from Dependabot, Renovate and similar bots. Comment @tently review on one to review it anyway.'
          }
          checked={dependencies}
          onChange={setDependencies}
          disabled={disabled}
          ariaLabel="Review dependency-update pull requests"
        />
      </SettingsCard>

      {readOnly ? null : (
        <SaveBar
          dirty={dirty}
          saving={update.isPending}
          canSave={valid}
          onSave={save}
          onDiscard={discard}
        />
      )}
    </div>
  );
}

function LastIndexedCommit({ repo }: { repo: Repo }) {
  const sha = repo.lastIndexedSha;
  const commit = useRepoCommit(repo.id, sha);

  if (!sha) return <span className="text-faint">Not indexed yet</span>;

  const short = shortSha(sha);
  const subject = commit.data?.message?.trim();
  const url = `https://github.com/${repo.fullName}/commit/${sha}`;

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={subject ? `${subject} (${sha})` : sha}
      className="inline-flex max-w-full items-center gap-1.5 text-anchor hover:underline"
    >
      <GitCommitHorizontal className="size-3.5 shrink-0 text-faint" />
      <span className="min-w-0 truncate">{subject || short}</span>
      {subject && <span className="readout shrink-0 text-faint">{short}</span>}
      <SquareArrowOutUpRight className="size-3 shrink-0 text-faint" />
    </a>
  );
}

function DangerZone({ repo }: { repo: Repo }) {
  const removeRepo = useRemoveRepo();
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  // Only fetched while the delete dialog is open — powers the toast's "Manage
  // on GitHub" action, which sends the user to the settings page of the App
  // installation that grants this repo (GitHub's install page as a fallback)
  // to revoke access repo-side (delete alone only removes Tently's data).
  const appInfo = useGithubAppInfo(open);
  const access = useGithubAccess(open);
  const installationId = access.data?.repos.find(
    (r) => r.fullName.toLowerCase() === repo.fullName.toLowerCase(),
  )?.installationId;
  const manageUrl =
    access.data?.installations.find((i) => i.id === installationId)?.settingsUrl ??
    appInfo.data?.installUrl ??
    null;

  const matches = confirmText.trim() === repo.fullName;

  const onConfirm = () => {
    if (!matches || removeRepo.isPending) return;
    // Waits for the server: the dialog stays open (and says so) until it
    // confirms, then the mutation goes to /repos and drops the repo. A refusal
    // leaves everything where it was, with a toast.
    removeRepo.mutate({ id: repo.id, manageUrl });
  };

  return (
    <SettingsCard concept="dangerZone" title="Danger zone" tone="danger">
      <div className="flex flex-col gap-4 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-foreground">Delete repository</p>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Permanently remove this repository and all of its decisions, findings, and indexing data
            from Tently. This cannot be undone.
          </p>
        </div>
        <Button
          variant="danger"
          size="sm"
          className="shrink-0 border border-critical/40"
          onClick={() => {
            setConfirmText('');
            setOpen(true);
          }}
        >
          <Trash2 className="size-4" /> Delete
        </Button>
      </div>

      <Dialog open={open} onOpenChange={(next) => (removeRepo.isPending ? null : setOpen(next))}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {repo.name}?</DialogTitle>
            <DialogDescription>
              This permanently deletes everything Tently stored for{' '}
              <span className="font-medium text-foreground">{repo.fullName}</span> — all of its
              decisions, findings, and indexing data — and cancels any pending jobs. Source code is
              never stored. This cannot be undone.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <label
              htmlFor="confirm-repo-name"
              className="flex items-center gap-1.5 text-[13px] text-muted-foreground"
            >
              <span>
                Type <span className="readout text-foreground">{repo.fullName}</span> to confirm.
              </span>
              <CopyButton
                value={repo.fullName}
                label="Copy repository name"
                size="icon-sm"
                variant="ghost"
                tooltip={false}
              />
            </label>

            <Input
              id="confirm-repo-name"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={repo.fullName}
            />
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setOpen(false)}
              disabled={removeRepo.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              className="border border-critical/40"
              disabled={!matches || removeRepo.isPending}
              onClick={onConfirm}
            >
              {removeRepo.isPending ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Trash2 className="size-4" />
              )}
              {removeRepo.isPending ? 'Deleting…' : 'Delete this repository'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsCard>
  );
}
