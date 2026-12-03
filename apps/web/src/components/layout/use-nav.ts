'use client';

import {
  type NavBadge,
  type NavItem,
  repoNavItems,
  workspaceNav,
} from '@/components/layout/nav-items';
import { useDecisionCounts } from '@/lib/queries/decisions';
import { useFindingCounts } from '@/lib/queries/findings';
import { usePrCounts } from '@/lib/queries/prs';
import { useRepos } from '@/lib/queries/repos';
import { useScope } from '@/lib/scope';
import type { Repo } from '@/lib/types';

/**
 * Resolves the navigation the chrome should render for the current scope: the
 * workspace list, or — when you're inside a repo — that repo's list plus the
 * repo itself for the header/back affordance. The badge counts come from the
 * scoped decisions/findings queries, so inside a repo they reflect that repo.
 */
export function useNav(): {
  items: NavItem[];
  counts: Record<NavBadge, number>;
  activeRepo: Repo | null;
} {
  const { activeRepoId } = useScope();
  const repos = useRepos().data ?? [];
  // Server-side counts (scoped to the active repo) — accurate regardless of how
  // many list pages have loaded, and cheap (no full list fetch just for a badge).
  // Decisions and patterns are counted separately: they are curated on separate
  // pages, so one combined badge would point at a queue you can't fully see.
  const decisionCounts = useDecisionCounts({ enforcements: ['BLOCKING'] });
  const patternCounts = useDecisionCounts({ enforcements: ['ADVISORY'] });
  const findingCounts = useFindingCounts();
  const prCounts = usePrCounts();

  const activeRepo =
    activeRepoId === 'all' ? null : (repos.find((r) => r.id === activeRepoId) ?? null);
  const items = activeRepo ? repoNavItems(activeRepo.id) : workspaceNav;
  const counts: Record<NavBadge, number> = {
    proposedDecisions: decisionCounts.PROPOSED,
    proposedPatterns: patternCounts.PROPOSED,
    open: findingCounts.POSTED,
    attention: prCounts.open,
  };

  return { items, counts, activeRepo };
}
