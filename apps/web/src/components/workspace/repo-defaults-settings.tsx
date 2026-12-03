'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  BRANCH_MODES,
  CHECK_MODES,
  TRIGGER_MODES,
  parsePatterns,
} from '@/components/repos/review-options';
import {
  SaveBar,
  Segmented,
  SettingRow,
  SettingSwitchRow,
  SettingsCard,
} from '@/components/settings/settings-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import type { RepoDefaults } from '@/lib/api';
import { usePermissions } from '@/lib/permissions';
import { useRepoDefaults, useSetRepoDefaults } from '@/lib/queries/repo-defaults';
import { useBulkRepoSettings, useRepos } from '@/lib/queries/repos';
import { cn } from '@/lib/utils';
import { Info } from 'lucide-react';
import { useEffect, useState } from 'react';

const MAX_PR_MINING_LIMIT = 1000;
/** One-click budgets for "History to learn from". */
const BUDGET_PRESETS = [50, 100, 250, 500, 1000];

/** The settings "Apply to all" sets on every repo (everything but "new repos start on"). */
function repoSettings(d: RepoDefaults) {
  return {
    reviewTriggerMode: d.reviewTriggerMode,
    reviewCheckMode: d.reviewCheckMode,
    reviewDependencyPrs: d.reviewDependencyPrs,
    reviewBranchMode: d.reviewBranchMode,
    reviewBranchPatterns: d.reviewBranchMode === 'custom' ? d.reviewBranchPatterns : [],
    prMiningLimit: d.prMiningLimit,
  };
}

/**
 * Settings → Repository defaults: the review settings every repository added from
 * now on starts with (the Index dialog starts from its review mode), and whether
 * repositories granted on GitHub later start on. Two cards — Reviews; Indexing &
 * new repositories — of compact choices, each explaining the option picked; a
 * save bar that says when there are unsaved changes; and "Apply to existing
 * repositories" on its own, since saving never changes the repositories already
 * here. Everyone sees them; owners (`repos.manage`) change them.
 */
export function RepoDefaultsSettings() {
  const canManage = usePermissions().can('repos.manage');
  const status = useRepoDefaults();
  const save = useSetRepoDefaults();
  const applyAll = useBulkRepoSettings();
  const repoCount = useRepos().data?.length ?? 0;
  const [draft, setDraft] = useState<RepoDefaults | null>(null);
  const [patternsText, setPatternsText] = useState('');
  const [budgetText, setBudgetText] = useState('');

  const saved = status.data?.defaults;
  const reset = (to: RepoDefaults) => {
    setDraft(to);
    setPatternsText(to.reviewBranchPatterns.join(', '));
    setBudgetText(String(to.prMiningLimit));
  };
  // Start from the saved defaults, and again after each save.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the saved defaults change
  useEffect(() => {
    if (saved) reset(saved);
  }, [saved]);

  if (status.isError) {
    return <p className="text-[13px] text-critical">Could not load the repository defaults.</p>;
  }
  if (!draft || !saved) return <Skeleton className="h-64 w-full rounded-xl" />;

  const patterns = parsePatterns(patternsText);
  const budget = Number(budgetText);
  const budgetOk = Number.isInteger(budget) && budget >= 1 && budget <= MAX_PR_MINING_LIMIT;
  const patternsOk = draft.reviewBranchMode !== 'custom' || patterns.length > 0;
  const next: RepoDefaults = {
    ...draft,
    reviewBranchPatterns: draft.reviewBranchMode === 'custom' ? patterns : [],
    prMiningLimit: budgetOk ? budget : draft.prMiningLimit,
  };
  const valid = budgetOk && patternsOk;
  const dirty = JSON.stringify(next) !== JSON.stringify(saved);
  const set = <K extends keyof RepoDefaults>(key: K, value: RepoDefaults[K]) =>
    setDraft((d) => (d ? { ...d, [key]: value } : d));
  const disabled = !canManage || save.isPending;
  const plural = repoCount === 1 ? 'repository' : 'repositories';

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface">
          <ConceptIcon concept="repoDefaults" className="size-4 text-muted-foreground" />
        </span>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Repository defaults</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            New repositories start with these settings. You can still change any repository on its
            own settings page.
          </p>
        </div>
      </div>

      <SettingsCard title="Reviews" description="When and how Tently reviews pull requests.">
        <SettingRow concept="reviewTrigger" title="When to review">
          <Segmented
            label="When to review"
            value={draft.reviewTriggerMode}
            options={TRIGGER_MODES}
            onChange={(v) => set('reviewTriggerMode', v)}
            disabled={disabled}
          />
        </SettingRow>

        <SettingRow concept="branches" title="Branches">
          <Segmented
            label="Branches to review"
            value={draft.reviewBranchMode}
            options={BRANCH_MODES.map((m) => ({
              ...m,
              describe: m.describe('the default branch'),
            }))}
            onChange={(v) => set('reviewBranchMode', v)}
            disabled={disabled}
          />
          {draft.reviewBranchMode === 'custom' ? (
            <div className="mt-3 space-y-1.5">
              <label
                htmlFor="defaults-patterns"
                className="block text-[12px] text-muted-foreground"
              >
                Branches, comma-separated (globs like <span className="readout">release/*</span>)
              </label>
              <Input
                id="defaults-patterns"
                value={patternsText}
                onChange={(e) => setPatternsText(e.target.value)}
                placeholder="release/*, develop"
                disabled={disabled}
                className="max-w-md"
              />
              {patterns.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {patterns.map((p) => (
                    <span
                      key={p}
                      className="readout rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px] text-foreground"
                    >
                      {p}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-[12px] text-critical">Add at least one branch.</p>
              )}
            </div>
          ) : null}
        </SettingRow>

        <SettingRow concept="reviewCheck" title="Check result">
          <Segmented
            label="Check result"
            value={draft.reviewCheckMode}
            options={CHECK_MODES}
            onChange={(v) => set('reviewCheckMode', v)}
            disabled={disabled}
          />
        </SettingRow>

        <SettingSwitchRow
          concept="dependencyUpdates"
          title="Review dependency updates"
          hint="Pull requests from Dependabot, Renovate and similar bots."
          checked={draft.reviewDependencyPrs}
          onChange={(v) => set('reviewDependencyPrs', v)}
          disabled={disabled}
          ariaLabel="Review dependency-update pull requests"
        />
      </SettingsCard>

      <SettingsCard
        title="Indexing & new repositories"
        description="What a first index learns from, and what happens to repositories granted later."
      >
        <SettingRow
          concept="history"
          title="History to learn from"
          hint="Merged pull requests a first index mines for decisions. More means deeper history and a longer index."
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={1}
                max={MAX_PR_MINING_LIMIT}
                value={budgetText}
                onChange={(e) => setBudgetText(e.target.value)}
                disabled={disabled}
                aria-label="Merged pull requests to mine"
                className="h-8 w-24"
              />
              <span className="text-[12px] text-muted-foreground">merged PRs</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {BUDGET_PRESETS.map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={disabled}
                  onClick={() => setBudgetText(String(n))}
                  className={cn(
                    'readout rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60',
                    budget === n
                      ? 'border-anchor bg-anchor/[0.08] text-foreground'
                      : 'border-border text-muted-foreground hover:bg-surface-2 hover:text-foreground',
                  )}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
          {!budgetOk ? (
            <p className="mt-1.5 text-[12px] text-critical">Enter a number from 1 to 1000.</p>
          ) : null}
        </SettingRow>

        <SettingSwitchRow
          concept="repos"
          title="Start repositories granted later"
          hint={
            draft.newRepoEnabled
              ? 'On: a repository granted on GitHub later starts with these settings — with an automatic review mode it is indexed right away.'
              : 'Off: a repository granted on GitHub later waits on the Repositories page, not indexed, until you index it. Recommended.'
          }
          checked={draft.newRepoEnabled}
          onChange={(v) => set('newRepoEnabled', v)}
          disabled={disabled}
          ariaLabel="Repositories granted later start on (and index with an automatic review mode)"
        />
      </SettingsCard>

      {canManage ? (
        <SaveBar
          dirty={dirty}
          saving={save.isPending}
          canSave={valid}
          onSave={() => save.mutate(next)}
          onDiscard={() => reset(saved)}
          saveLabel="Save defaults"
        />
      ) : (
        <p className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
          <Info className="size-3.5" /> Only workspace owners can change these.
        </p>
      )}

      {canManage && repoCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border px-5 py-3.5">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-foreground">
              Apply to existing repositories
            </p>
            <p className="mt-0.5 text-[12px] text-muted-foreground">
              Saving only affects repositories added from now on. This sets the review settings and
              history above on all {repoCount} {plural} you have — nothing is re-indexed.
            </p>
          </div>
          <ConfirmDialog
            trigger={
              <Button variant="outline" size="sm" disabled={!valid || applyAll.isPending}>
                Apply to all {repoCount} {plural}
              </Button>
            }
            title={`Apply these settings to all ${repoCount} ${plural}?`}
            description="Every repository's review trigger, branches, check result, dependency updates and history budget change to these. Nothing is re-indexed."
            confirmLabel="Apply to all"
            destructive={false}
            pending={applyAll.isPending}
            onConfirm={() => applyAll.mutate({ settings: repoSettings(next) })}
          />
        </div>
      ) : null}
    </div>
  );
}
