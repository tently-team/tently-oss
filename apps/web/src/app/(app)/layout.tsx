import { Sidebar } from '@/components/layout/sidebar';
import { Topbar } from '@/components/layout/topbar';
import { WorkspaceParamGate } from '@/components/layout/workspace-param-gate';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AuthGate } from '@/lib/auth';
import { RepoEventsBridge } from '@/lib/queries/repos';
import { QueryProvider } from '@/lib/query-provider';
import { ConsoleGate, ScopeProvider } from '@/lib/scope';

/** The authenticated console shell: session gate → query cache → scope → chrome. */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthGate>
      <QueryProvider>
        <ScopeProvider>
          <WorkspaceParamGate>
            <ConsoleGate>
              <TooltipProvider delayDuration={200}>
                <RepoEventsBridge />
                <div className="flex min-h-dvh">
                  <Sidebar />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <Topbar />
                    <main className="flex-1">{children}</main>
                  </div>
                </div>
              </TooltipProvider>
            </ConsoleGate>
          </WorkspaceParamGate>
        </ScopeProvider>
      </QueryProvider>
    </AuthGate>
  );
}
