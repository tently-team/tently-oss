'use client';

import { SidebarBody } from '@/components/layout/sidebar-body';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Menu } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

/** The phone drawer: the same body as the desktop sidebar. */
export function MobileNav() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  // Close the drawer on navigation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the close signal
  useEffect(() => setOpen(false), [pathname]);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          aria-label="Open navigation"
          className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40 lg:hidden"
        >
          <Menu className="size-4.5" />
        </button>
      </SheetTrigger>
      {/* Matches the desktop sidebar: theme-aware surface. */}
      <SheetContent side="left" className="flex w-64 flex-col overflow-y-auto bg-surface p-4">
        <SheetTitle className="sr-only">Navigation</SheetTitle>
        <SidebarBody variant="mobile" />
      </SheetContent>
    </Sheet>
  );
}
