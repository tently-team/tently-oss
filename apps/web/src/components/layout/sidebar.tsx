'use client';

import { SidebarBody } from '@/components/layout/sidebar-body';

export function Sidebar() {
  return (
    // Theme-aware like the rest of the console: light in light mode, dark in dark.
    <aside className="sticky top-0 hidden h-dvh w-[220px] shrink-0 flex-col border-r border-border bg-surface px-3 py-4 lg:flex">
      <SidebarBody variant="sidebar" />
    </aside>
  );
}
