'use client';

import { GhAvatar } from '@/components/gh-avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useAuth } from '@/lib/auth';
import { BookOpen, Keyboard, LogOut } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { openCommandPalette } from './command-palette';

/** The MCP client's public README: how coding agents use Tently. */
const MCP_DOCS_URL = 'https://github.com/tently-team/tently-mcp#readme';

/** The avatar menu: who you're signed in as, search and shortcuts, docs, and sign-out. */
export function AccountMenu() {
  const { session, signOut } = useAuth();
  const router = useRouter();
  const login = session?.login ?? 'you';

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Account menu"
              className="ml-1.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40"
            >
              <GhAvatar
                login={login}
                hotlink={session?.mode === 'live'}
                size={28}
                className="size-7"
              />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Account</TooltipContent>
      </Tooltip>

      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="flex items-center gap-2.5 normal-case tracking-normal">
          <GhAvatar login={login} hotlink={session?.mode === 'live'} size={32} className="size-8" />
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium text-foreground">{login}</span>
            <span className="block text-[11px] font-normal text-faint">
              {session?.mode === 'live' ? 'Signed in with GitHub' : 'Demo session'}
            </span>
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => openCommandPalette()}>
          <Keyboard className="size-4" /> Search and shortcuts
          <kbd className="ml-auto text-[11px] text-faint">⌘K</kbd>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={MCP_DOCS_URL} target="_blank" rel="noreferrer">
            <BookOpen className="size-4" /> Docs: the MCP client
          </a>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={async () => {
            await signOut();
            router.push('/login');
          }}
        >
          <LogOut className="size-4" /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
