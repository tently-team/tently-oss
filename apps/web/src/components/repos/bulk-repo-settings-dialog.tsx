'use client';

import {
  BRANCH_MODES,
  CHECK_MODES,
  TRIGGER_MODES,
  parsePatterns,
} from '@/components/repos/review-options';
import { Segmented, SettingRow, SettingSwitchRow } from '@/components/settings/settings-ui';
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
import type { BulkRepoSettings } from '@/lib/api';
import { useBulkRepoSettings } from '@/lib/queries/repos';
import type { Repo, ReviewBranchMode, ReviewCheckMode, ReviewTriggerMode } from '@/lib/types';
import { useEffect, useRef, useState } from 'react';

/** The value most repos have (ties: the first seen). */
function mostCommon<T>(values: T[], fallback: T): T {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
}

type Field = 'trigger' | 'branches' | 'check' | 'dependencies';

/**
 * Settings for every repository at once — the Repositories page's "Settings" —
 * or for the repos selected in its list (the selection bar's "Settings"):
 * when to review, branches, the check and dependency updates, the same controls
 * as a repository's own settings (`components/settings/settings-ui.tsx`). Each
 * opens on the value most repositories have; only the settings you change are
 * applied, so a repo's own choices elsewhere stay. Nothing is re-indexed.
 */
export function BulkRepoSettingsDialog({
  repos,
  selection = false,
  open,
  onOpenChange,
}: {
  /** The repos it applies to: every repo, or the selection. */
  repos: Repo[];
  /** `repos` is the list's selection (only they change), not every repo. */
  selection?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const bulk = useBulkRepoSettings();
  const [trigger, setTrigger] = useState<ReviewTriggerMode>('on_open_and_commit');
  const [branchMode, setBranchMode] = useState<ReviewBranchMode>('default_only');
  const [patternsText, setPatternsText] = useState('');
  const [checkMode, setCheckMode] = useState<ReviewCheckMode>('advisory');
  const [dependencies, setDependencies] = useState(false);
  const [touched, setTouched] = useState<Set<Field>>(new Set());

  // Seed from the repos when the dialog opens — only then: the repo list is
  // replaced on every indexing event, and re-seeding would undo the choices.
  const reposRef = useRef(repos);
  reposRef.current = repos;
  useEffect(() => {
    if (!open) return;
    const all = reposRef.current;
    const mode = mostCommon(
      all.map((r) => r.reviewBranchMode),
      'default_only',
    );
    setTrigger(
      mostCommon(
        all.map((r) => r.reviewTriggerMode),
        'on_open_and_commit',
      ),
    );
    setBranchMode(mode);
    setPatternsText(
      (all.find((r) => r.reviewBranchMode === 'custom')?.reviewBranchPatterns ?? []).join(', '),
    );
    setCheckMode(
      mostCommon(
        all.map((r) => r.reviewCheckMode),
        'advisory',
      ),
    );
    setDependencies(
      mostCommon(
        all.map((r) => r.reviewDependencyPrs),
        false,
      ),
    );
    setTouched(new Set());
  }, [open]);

  const touch = (field: Field) => setTouched((prev) => new Set(prev).add(field));
  const patterns = parsePatterns(patternsText);
  const patternsOk = branchMode !== 'custom' || patterns.length > 0;

  const settings: BulkRepoSettings = {
    ...(touched.has('trigger') ? { reviewTriggerMode: trigger } : {}),
    ...(touched.has('branches')
      ? {
          reviewBranchMode: branchMode,
          reviewBranchPatterns: branchMode === 'custom' ? patterns : [],
        }
      : {}),
    ...(touched.has('check') ? { reviewCheckMode: checkMode } : {}),
    ...(touched.has('dependencies') ? { reviewDependencyPrs: dependencies } : {}),
  };
  const changing = repos.filter(
    (r) =>
      (settings.reviewTriggerMode !== undefined &&
        r.reviewTriggerMode !== settings.reviewTriggerMode) ||
      (settings.reviewBranchMode !== undefined &&
        (r.reviewBranchMode !== settings.reviewBranchMode ||
          (settings.reviewBranchMode === 'custom' &&
            r.reviewBranchPatterns.join(',') !== patterns.join(',')))) ||
      (settings.reviewCheckMode !== undefined && r.reviewCheckMode !== settings.reviewCheckMode) ||
      (settings.reviewDependencyPrs !== undefined &&
        r.reviewDependencyPrs !== settings.reviewDependencyPrs),
  ).length;
  const total = repos.length;
  const plural = (n: number) => (n === 1 ? 'repository' : 'repositories');
  const disabled = bulk.isPending;

  const apply = () => {
    if (changing === 0 || !patternsOk) return;
    bulk.mutate(
      { settings, repoIds: selection ? repos.map((r) => r.id) : 'all' },
      { onSuccess: () => onOpenChange(false) },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {selection
              ? `Settings for ${total} selected ${plural(total)}`
              : 'Settings for all repositories'}
          </DialogTitle>
          <DialogDescription>
            {selection
              ? `Applies to the ${total} selected ${plural(total)}.`
              : `Applies to all ${total} ${plural(total)}.`}{' '}
            Only the settings you change are applied; each repository can still be changed on its
            own settings page. Nothing is re-indexed.
          </DialogDescription>
        </DialogHeader>

        <div className="divide-y divide-border">
          <SettingRow concept="reviewTrigger" title="When to review" className="px-0">
            <Segmented
              label="When to review"
              value={trigger}
              options={TRIGGER_MODES}
              onChange={(v) => {
                setTrigger(v);
                touch('trigger');
              }}
              disabled={disabled}
            />
          </SettingRow>

          <SettingRow concept="branches" title="Branches" className="px-0">
            <Segmented
              label="Branches to review"
              value={branchMode}
              options={BRANCH_MODES.map((m) => ({
                ...m,
                describe: m.describe('each repository’s default branch'),
              }))}
              onChange={(v) => {
                setBranchMode(v);
                touch('branches');
              }}
              disabled={disabled}
            />
            {branchMode === 'custom' ? (
              <div className="mt-3 space-y-1.5">
                <label htmlFor="bulk-patterns" className="block text-[12px] text-muted-foreground">
                  Branches, comma-separated (globs like <span className="readout">release/*</span>)
                </label>
                <Input
                  id="bulk-patterns"
                  value={patternsText}
                  onChange={(e) => {
                    setPatternsText(e.target.value);
                    touch('branches');
                  }}
                  placeholder="release/*, develop"
                  disabled={disabled}
                />
                {patternsOk ? null : (
                  <p className="text-[12px] text-critical">Add at least one branch.</p>
                )}
              </div>
            ) : null}
          </SettingRow>

          <SettingRow concept="reviewCheck" title="Check result" className="px-0">
            <Segmented
              label="Check result"
              value={checkMode}
              options={CHECK_MODES}
              onChange={(v) => {
                setCheckMode(v);
                touch('check');
              }}
              disabled={disabled}
            />
          </SettingRow>

          <SettingSwitchRow
            concept="dependencyUpdates"
            title="Review dependency updates"
            hint="Pull requests from Dependabot, Renovate and similar bots."
            checked={dependencies}
            onChange={(v) => {
              setDependencies(v);
              touch('dependencies');
            }}
            disabled={disabled}
            ariaLabel="Review dependency-update pull requests"
            className="px-0"
          />
        </div>

        <DialogFooter className="items-center sm:justify-between">
          <p className="text-[12px] text-muted-foreground">
            {touched.size === 0
              ? 'Change a setting to apply it.'
              : changing === 0
                ? 'Every repository already has these settings.'
                : `${changing} of ${total} ${plural(total)} will change.`}
          </p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={changing === 0 || !patternsOk || bulk.isPending}
              onClick={apply}
            >
              {bulk.isPending ? 'Applying…' : `Apply to ${changing} ${plural(changing)}`}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
