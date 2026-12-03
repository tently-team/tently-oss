'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { EmptyState } from '@/components/empty-state';
import { PageShell } from '@/components/layout/page-header';
import { RepoOffBanner } from '@/components/repos/repo-power';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';
import { useRepos, wasDeleted } from '@/lib/queries/repos';
import { useSwitchWorkspace, useWorkspaces } from '@/lib/queries/workspaces';
import Link from 'next/link';
import { useParams } from 'next/navigation';

/**
 * The repo-scoped shell. Scope comes from the `[repoId]` route segment (see
 * `lib/scope.tsx`), so every page under here reads the right repo without prop
 * drilling. Guards against a stale/bad id — the repos query has already
 * resolved by the time we're here (ConsoleGate holds the console until then).
 */
export default function RepoLayout({ children }: { children: React.ReactNode }) {
  const { repoId } = useParams<{ repoId: string }>();
  const repos = useRepos().data ?? [];
  const repo = repos.find((r) => r.id === repoId);

  if (!repo) {
    // Just deleted here: the page is on its way to /repos.
    if (wasDeleted(repoId)) return null;
    return <RepoNotFound />;
  }

  // A repo Tently isn't working on (off, never indexed, paused) says so on every page.
  return (
    <>
      <RepoOffBanner repo={repo} />
      {children}
    </>
  );
}

/**
 * A repository this workspace doesn't have. A link from someone in another
 * workspace (or one you opened while switched elsewhere) lands here, so offer
 * your other workspaces: switching reloads this same page there.
 */
function RepoNotFound() {
  const { session } = useAuth();
  const others = (useWorkspaces().data ?? []).filter((w) => w.id !== session?.orgId);
  const switchTo = useSwitchWorkspace({ stay: true });
  return (
    <PageShell>
      <EmptyState
        icon={<ConceptIcon concept="repos" className="size-7 text-current" />}
        title="Repository not found"
        body={
          others.length > 0
            ? `It isn’t in ${session?.orgName ?? 'this workspace'}. If it’s in another of your workspaces, open it there:`
            : 'This repository isn’t connected, or it belongs to a workspace you’re not a member of.'
        }
        action={
          <div className="flex flex-col items-center gap-3">
            {others.length > 0 ? (
              <div className="flex flex-wrap justify-center gap-2">
                {others.map((w) => (
                  <Button
                    key={w.id}
                    variant="outline"
                    size="sm"
                    disabled={switchTo.isPending}
                    onClick={() => switchTo.mutate(w.id)}
                  >
                    Open in {w.name}
                  </Button>
                ))}
              </div>
            ) : null}
            <Button asChild variant="primary" size="sm">
              <Link href="/repos">All repositories</Link>
            </Button>
          </div>
        }
      />
    </PageShell>
  );
}
