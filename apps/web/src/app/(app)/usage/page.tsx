'use client';

import { DocumentTitle } from '@/components/layout/document-title';
import { PageShell } from '@/components/layout/page-header';
import { UsageView } from '@/components/usage/usage-view';

/** Workspace usage — every repository; each repo has its own tab too. */
export default function UsagePage() {
  return (
    <PageShell>
      <DocumentTitle title="Usage · Tently" />
      <UsageView description="Reviews Tently ran for this workspace, what they found, how quickly, and what they cost." />
    </PageShell>
  );
}
