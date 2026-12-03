'use client';

import { DecisionsPage } from '@/components/decisions/decisions-view';
import { DECISIONS_PAGE } from '@/lib/decisions';

/**
 * Decisions — the half of the store whose violation breaks something, and the
 * only half the review gate can raise a high-severity finding against. Its
 * counterpart is `/patterns`; both render {@link DecisionsPage} over the same
 * store, split on `enforcement`.
 */
export default function DecisionsRoute() {
  return <DecisionsPage page={DECISIONS_PAGE} />;
}
