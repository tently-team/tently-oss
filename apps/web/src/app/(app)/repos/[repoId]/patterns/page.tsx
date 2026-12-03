'use client';

import { DecisionsPage } from '@/components/decisions/decisions-view';
import { PATTERNS_PAGE } from '@/lib/decisions';

/**
 * Patterns — conventions worth following, whose violation costs quality rather
 * than correctness. Findings citing them are severity-capped, so this page is
 * curation without urgency. Counterpart of `/decisions`.
 */
export default function PatternsRoute() {
  return <DecisionsPage page={PATTERNS_PAGE} />;
}
