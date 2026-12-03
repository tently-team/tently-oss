import type { DecisionEnforcement } from './types';

/**
 * The enforcement → page registry.
 *
 * A decision's `enforcement` is what it costs to violate, and it is the axis the
 * dashboard is organised around: **Decisions** (violating breaks something) and
 * **Patterns** (violating just costs quality) are two routes over one store.
 * This is the single source of truth tying the stored value to its URL segment
 * and its user-facing words, so a page, a nav entry, a title, and a "moved to the
 * other page" toast can never disagree about what to call one of them.
 *
 * The stored values stay `BLOCKING`/`ADVISORY` — those are what the miner emits,
 * what the DB holds, and what the review gate acts on. Only the words change
 * here. Note the deliberate overload: "decision" is both the domain object (every
 * row in the store is a `Decision`) and the user-facing name for the blocking
 * half. Code should keep saying `Decision` for the model and reach for this
 * registry whenever it needs the words a person reads.
 */
export interface EnforcementPage {
  enforcement: DecisionEnforcement;
  /** URL segment under `/repos/<id>/`. */
  slug: 'decisions' | 'patterns';
  /** Singular noun, for one row ("this pattern"). */
  noun: string;
  /** The singular noun capitalised, for copy that starts a sentence. */
  Noun: string;
  /** Plural noun, for the page title and nav. */
  plural: string;
  /** One line under the page title: what this page is for. */
  description: string;
  /** The consequence, in a phrase — badges, tooltips, toasts. */
  hint: string;
  /** The consequence in full, for the detail sheet. */
  blurb: string;
  /** Empty-state copy for the Active tab. */
  activeEmpty: string;
}

export const DECISIONS_PAGE: EnforcementPage = {
  enforcement: 'BLOCKING',
  slug: 'decisions',
  noun: 'decision',
  Noun: 'Decision',
  plural: 'Decisions',
  description:
    'Violating one of these breaks something. Review can raise a finding at any severity, up to failing the check.',
  hint: 'Violating this breaks something',
  blurb:
    'Violating this breaks something — an architectural one-way door, a security or tenancy invariant, or a contract other code relies on. Review can flag it at any severity.',
  activeEmpty: 'Approved decisions land here, and the review gate starts enforcing them.',
};

export const PATTERNS_PAGE: EnforcementPage = {
  enforcement: 'ADVISORY',
  slug: 'patterns',
  noun: 'pattern',
  Noun: 'Pattern',
  plural: 'Patterns',
  description:
    'Conventions worth following. Violating one makes the code worse but nothing breaks, so findings that cite them are capped at low severity.',
  hint: 'Violating this just makes the code worse',
  blurb:
    'Violating this makes the code worse, but nothing breaks — style, size limits, preferred idioms. Findings that cite it are capped at low severity.',
  activeEmpty: 'Approved patterns land here, and review starts mentioning them.',
};

export const ENFORCEMENT_PAGES: Record<DecisionEnforcement, EnforcementPage> = {
  BLOCKING: DECISIONS_PAGE,
  ADVISORY: PATTERNS_PAGE,
};

/** The page a decision belongs on, given its enforcement. */
export function pageFor(enforcement: DecisionEnforcement): EnforcementPage {
  return ENFORCEMENT_PAGES[enforcement];
}

/**
 * The page a *set* of rows belongs to, or `null` when they are mixed (in which
 * case the caller falls back to the generic "decision", the domain-object word).
 */
export function sharedPage(enforcements: Iterable<DecisionEnforcement>): EnforcementPage | null {
  let seen: DecisionEnforcement | null = null;
  for (const e of enforcements) {
    if (seen === null) seen = e;
    else if (seen !== e) return null;
  }
  return seen === null ? null : ENFORCEMENT_PAGES[seen];
}

/** The *other* page — powers cross-links between the two queues. */
export function otherPage(enforcement: DecisionEnforcement): EnforcementPage {
  return enforcement === 'BLOCKING' ? PATTERNS_PAGE : DECISIONS_PAGE;
}

/** Route to a repo's rules or guidelines page. */
export function enforcementHref(repoId: string, page: EnforcementPage): string {
  return `/repos/${repoId}/${page.slug}`;
}

/**
 * The shareable link to one decision: its repo's Decisions or Patterns page
 * (by enforcement) with the detail sheet open. The page picks the tab that
 * holds the decision, so the link stays right after it is approved or archived.
 * Use this anywhere a decision is linked — copy link, a finding's cited
 * decision, toasts — never `window.location`, which is the page you're on.
 */
export function decisionHref(decision: {
  id: string;
  repoId: string;
  enforcement: DecisionEnforcement;
}): string {
  return `${enforcementHref(decision.repoId, pageFor(decision.enforcement))}?d=${encodeURIComponent(decision.id)}`;
}
