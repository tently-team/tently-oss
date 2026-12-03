import { Skeleton } from '@/components/ui/skeleton';

/**
 * Full-shell loading placeholder that mirrors the authenticated console layout
 * (sidebar + topbar + content). Shown by `AuthGate` while the session resolves
 * and by `StoreGate` while data hydrates, so the refresh → app transition lands
 * on the same silhouette instead of a text flash.
 */

// Stable keys for the fixed-length skeleton placeholders (no array-index keys).
const NAV_KEYS = ['nav-a', 'nav-b', 'nav-c', 'nav-d'];
const STAT_KEYS = ['stat-a', 'stat-b', 'stat-c', 'stat-d'];
const ROW_KEYS = ['row-a', 'row-b', 'row-c', 'row-d', 'row-e', 'row-f', 'row-g', 'row-h'];

export function DashboardSkeleton() {
  return (
    <div className="flex min-h-dvh bg-background">
      {/* Sidebar */}
      <aside className="sticky top-0 hidden h-dvh w-[220px] shrink-0 flex-col border-r border-border bg-surface px-3 py-4 lg:flex">
        <div className="px-2.5 pb-6">
          <Skeleton className="h-5 w-24" />
        </div>
        <div className="flex flex-col gap-1.5">
          {NAV_KEYS.map((k) => (
            <div key={k} className="flex items-center gap-2.5 px-2.5 py-1.5">
              <Skeleton className="size-4 rounded" />
              <Skeleton className="h-3.5 w-24" />
            </div>
          ))}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Topbar */}
        <header className="sticky top-0 z-30 flex h-13 items-center gap-2 border-b border-border bg-background/85 px-4 backdrop-blur-md md:px-6">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="ml-auto size-7 rounded-full" />
        </header>

        {/* Content */}
        <main className="flex-1">
          <div className="mx-auto w-full max-w-[960px] px-4 py-8 md:px-6 md:py-10">
            <Skeleton className="h-6 w-40" />
            <Skeleton className="mt-2 h-4 w-72" />

            <div className="mt-7 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {STAT_KEYS.map((k) => (
                <Skeleton key={k} className="h-20 rounded-xl" />
              ))}
            </div>

            <div className="mt-6 divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
              {ROW_KEYS.slice(0, 5).map((k) => (
                <div key={k} className="flex items-center gap-4 px-4 py-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-4 w-2/5" />
                    <Skeleton className="h-3 w-3/5" />
                  </div>
                  <Skeleton className="hidden h-5 w-16 rounded-full sm:block" />
                </div>
              ))}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

/**
 * Content-only skeleton rows for a list area (e.g. decisions "load more").
 * Reuses the same row silhouette as the shell content block.
 */
export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border">
      {ROW_KEYS.slice(0, Math.min(rows, ROW_KEYS.length)).map((k) => (
        <div key={k} className="flex items-center gap-4 px-4 py-3.5">
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="h-3 w-3/5" />
          </div>
          <Skeleton className="hidden h-5 w-16 rounded-full sm:block" />
        </div>
      ))}
    </div>
  );
}
