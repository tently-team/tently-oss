'use client';

import { AccountMenu } from '@/components/layout/account-menu';
import { CommandPalette } from '@/components/layout/command-palette';
import { MobileNav } from '@/components/layout/mobile-nav';
import { RepoSwitcher } from '@/components/layout/repo-switcher';
import { ThemeToggle } from '@/components/layout/theme-toggle';
import { WorkspaceSwitcher } from '@/components/layout/workspace-switcher';
import { useScope } from '@/lib/scope';
import { Sparkles } from 'lucide-react';

/**
 * The console's top bar: the drawer button (phones), workspace / repository
 * breadcrumb (it shrinks before anything else), then search, theme and the
 * account menu.
 */
export function Topbar() {
  const { dataMode } = useScope();

  return (
    <header className="sticky top-0 z-30 flex h-13 items-center gap-2 border-b border-border bg-background/85 px-4 backdrop-blur-md md:px-6">
      <MobileNav />

      <div className="flex min-w-0 flex-1 items-center gap-1 text-sm">
        <WorkspaceSwitcher />
        <span className="hidden text-faint sm:inline">/</span>
        <RepoSwitcher />
        {dataMode === 'demo' ? (
          <span className="ml-1 hidden shrink-0 items-center gap-1 rounded-full border border-anchor/30 bg-anchor-soft px-2 py-0.5 text-[10px] font-medium text-anchor sm:flex">
            <Sparkles className="size-2.5" /> Demo data
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <CommandPalette />
        <ThemeToggle />
        <AccountMenu />
      </div>
    </header>
  );
}
