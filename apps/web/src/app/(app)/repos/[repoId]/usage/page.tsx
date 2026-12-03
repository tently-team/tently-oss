'use client';

import { DocumentTitle } from '@/components/layout/document-title';
import { PageShell } from '@/components/layout/page-header';
import { UsageView } from '@/components/usage/usage-view';
import { useRepos } from '@/lib/queries/repos';
import { useParams } from 'next/navigation';

/** One repository's usage. */
export default function RepoUsagePage() {
  const { repoId } = useParams<{ repoId: string }>();
  const repo = (useRepos().data ?? []).find((r) => r.id === repoId);
  return (
    <PageShell>
      <DocumentTitle title={`Usage · ${repo?.name ?? 'Repository'} · Tently`} />
      <UsageView
        repoId={repoId}
        description={`Reviews Tently ran for ${repo?.fullName ?? 'this repository'}, what they found, how quickly, and what they cost.`}
      />
    </PageShell>
  );
}
