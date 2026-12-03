'use client';

import { type NavItem, repoNavItems, workspaceNav } from '@/components/layout/nav-items';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useAuth } from '@/lib/auth';
import { decisionHref } from '@/lib/decisions';
import { usePermissions } from '@/lib/permissions';
import { useDecisions } from '@/lib/queries/decisions';
import { useRepos } from '@/lib/queries/repos';
import { useScope } from '@/lib/scope';
import type { Decision } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  CornerDownLeft,
  LogOut,
  type LucideIcon,
  Monitor,
  Moon,
  Plug,
  Search,
  Shield,
  Sun,
  UserPlus,
} from 'lucide-react';
import { useTheme } from 'next-themes';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';

const OPEN_EVENT = 'tently:command-palette';

/** Open the palette from anywhere (the account menu's "Search and shortcuts"). */
export function openCommandPalette(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

interface Command {
  id: string;
  group: 'Go to' | 'Repositories' | 'Decisions' | 'Actions';
  label: string;
  hint?: string;
  icon?: LucideIcon;
  repo?: string;
  run: () => void;
}

/** Keyboard shortcuts across the console, listed in the palette's footer. */
const SHORTCUTS: Array<[string, string]> = [
  ['⌘K / Ctrl K', 'Search and run commands'],
  ['/', 'Search the list on this page'],
  ['1 · 2 · 3', 'Switch decision tabs'],
  ['← →', 'Previous / next decision'],
  ['Esc', 'Close a sheet or dialog'],
];

/**
 * ⌘K: jump to any page, repository or decision, or run an action, from the
 * keyboard. Decisions are searched on the server (this repository's inside a
 * repo, every repository's elsewhere) once two characters are typed.
 */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const router = useRouter();
  const { setTheme } = useTheme();
  const { signOut } = useAuth();
  const { can } = usePermissions();
  const { activeRepoId } = useScope();
  const repos = useRepos().data ?? [];
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const q = query.trim().toLowerCase();
  // Server search, only while open and once there's something to search for —
  // the palette is always mounted, so the query lives in a child that isn't.
  const [found, setFound] = useState<{ query: string; decisions: Decision[]; loading: boolean }>({
    query: '',
    decisions: [],
    loading: false,
  });

  const commands = useMemo<Command[]>(() => {
    const go = (href: string) => () => {
      setOpen(false);
      router.push(href);
    };
    const visible = (item: NavItem) => !item.requires || can(item.requires);
    const pages: Command[] = [
      ...workspaceNav.filter(visible).map((item) => ({
        id: `page:${item.href}`,
        group: 'Go to' as const,
        label: item.label,
        icon: item.icon,
        run: go(item.href),
      })),
      ...(activeRepoId !== 'all'
        ? repoNavItems(activeRepoId)
            .filter(visible)
            .map((item) => ({
              id: `repo-page:${item.href}`,
              group: 'Go to' as const,
              label: `${item.label}`,
              hint: repos.find((r) => r.id === activeRepoId)?.name,
              icon: item.icon,
              run: go(item.href),
            }))
        : []),
    ];
    const repoCommands: Command[] = repos.map((r) => ({
      id: `repo:${r.id}`,
      group: 'Repositories',
      label: r.name,
      hint: r.fullName,
      repo: r.fullName,
      run: go(`/repos/${r.id}`),
    }));
    const decisions: Command[] =
      q.length >= 2 && found.query === q
        ? found.decisions.slice(0, 6).map((d) => ({
            id: `decision:${d.id}`,
            group: 'Decisions',
            label: d.title,
            hint: d.repo,
            icon: Shield,
            run: go(decisionHref(d)),
          }))
        : [];
    const actions: Command[] = [
      {
        id: 'act:connect',
        group: 'Actions',
        label: 'Connect a coding agent',
        icon: Plug,
        run: go('/connect'),
      },
      ...(can('invites.manage')
        ? [
            {
              id: 'act:invite',
              group: 'Actions' as const,
              label: 'Invite teammates',
              icon: UserPlus,
              run: go('/settings?tab=invites'),
            },
          ]
        : []),
      ...(['light', 'dark', 'system'] as const).map((t) => ({
        id: `act:theme:${t}`,
        group: 'Actions' as const,
        label: `Theme: ${t[0]?.toUpperCase()}${t.slice(1)}`,
        icon: t === 'light' ? Sun : t === 'dark' ? Moon : Monitor,
        run: () => {
          setTheme(t);
          setOpen(false);
        },
      })),
      {
        id: 'act:signout',
        group: 'Actions',
        label: 'Sign out',
        icon: LogOut,
        run: () => {
          setOpen(false);
          void signOut().then(() => router.push('/login'));
        },
      },
    ];
    const all = [...pages, ...repoCommands, ...actions];
    const matched = q
      ? all.filter((c) => `${c.label} ${c.hint ?? ''}`.toLowerCase().includes(q))
      : all.filter((c) => c.group !== 'Repositories' || repoCommands.indexOf(c) < 5);
    // Server-matched decisions go after pages and repos, before actions.
    const order: Command['group'][] = ['Go to', 'Repositories', 'Decisions', 'Actions'];
    return [...matched, ...decisions].sort(
      (a, b) => order.indexOf(a.group) - order.indexOf(b.group),
    );
  }, [q, repos, activeRepoId, can, router, setTheme, signOut, found]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query is the reset signal
  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, commands.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commands[active]?.run();
    }
  };

  let lastGroup: string | null = null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Search and commands (⌘K)"
        className="hidden h-7 items-center gap-2 rounded-md border border-border bg-surface px-2 text-[12px] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40 md:flex"
      >
        <Search className="size-3.5" />
        Search
        <kbd className="rounded border border-border px-1 text-[10px] text-faint">⌘K</kbd>
      </button>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Search and commands"
        className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-surface-2 hover:text-foreground md:hidden"
      >
        <Search className="size-4" />
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="top-[12vh] max-w-xl translate-y-0 gap-0 overflow-hidden p-0">
          <DialogTitle className="sr-only">Search and commands</DialogTitle>
          {q.length >= 2 ? <DecisionMatches query={q} onResults={setFound} /> : null}
          <div className="flex items-center gap-2 border-b border-border px-4">
            <Search className="size-4 shrink-0 text-faint" />
            <input
              // biome-ignore lint/a11y/noAutofocus: the palette exists to be typed into
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Search pages, repositories, decisions…"
              aria-label="Search pages, repositories, decisions and commands"
              aria-controls="command-list"
              aria-activedescendant={commands[active] ? `cmd-${active}` : undefined}
              className="h-12 w-full bg-transparent text-sm text-foreground outline-none placeholder:text-faint"
            />
          </div>
          {/* A combobox's listbox: focus stays in the input, which points at the
              active option (aria-activedescendant). */}
          <div
            ref={listRef}
            id="command-list"
            // biome-ignore lint/a11y/useSemanticElements: rich rows a <select> can't draw
            role="listbox"
            aria-label="Results"
            tabIndex={-1}
            className="max-h-[50vh] overflow-y-auto p-1.5"
          >
            {commands.length === 0 ? (
              <p className="px-3 py-6 text-center text-[13px] text-muted-foreground">
                {q.length >= 2 && found.loading ? 'Searching…' : 'Nothing matches.'}
              </p>
            ) : (
              commands.map((c, i) => {
                const header = c.group !== lastGroup ? c.group : null;
                lastGroup = c.group;
                const Icon = c.icon;
                return (
                  <div key={c.id}>
                    {header ? (
                      <p className="px-2.5 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-faint">
                        {header}
                      </p>
                    ) : null}
                    <div
                      id={`cmd-${i}`}
                      data-index={i}
                      // biome-ignore lint/a11y/useSemanticElements: an option of the listbox above
                      role="option"
                      aria-selected={i === active}
                      tabIndex={-1}
                      onMouseMove={() => setActive(i)}
                      onClick={c.run}
                      onKeyDown={(e) => e.key === 'Enter' && c.run()}
                      className={cn(
                        'flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-[13px] text-foreground',
                        i === active && 'bg-surface-2',
                      )}
                    >
                      {c.repo ? (
                        <RepoAvatar fullName={c.repo} size={18} />
                      ) : Icon ? (
                        <Icon className="size-4 shrink-0 text-faint" />
                      ) : null}
                      <span className="min-w-0 flex-1 truncate">{c.label}</span>
                      {c.hint ? (
                        <span className="max-w-[45%] truncate text-[12px] text-faint">
                          {c.hint}
                        </span>
                      ) : null}
                      {i === active ? <CornerDownLeft className="size-3.5 text-faint" /> : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <div className="border-t border-border px-4 py-2.5">
            <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-faint">
              Keyboard shortcuts
            </p>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-[12px] sm:grid-cols-2">
              {SHORTCUTS.map(([keys, what]) => (
                <div key={keys} className="flex items-center justify-between gap-3">
                  <dt>
                    <kbd className="rounded border border-border px-1 text-[11px] text-muted-foreground">
                      {keys}
                    </kbd>
                  </dt>
                  <dd className="text-muted-foreground">{what}</dd>
                </div>
              ))}
            </dl>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Runs the decision search for the palette and hands the matches up. */
function DecisionMatches({
  query,
  onResults,
}: {
  query: string;
  onResults: (r: { query: string; decisions: Decision[]; loading: boolean }) => void;
}) {
  const { decisions, isLoading } = useDecisions({ query });
  // Hand results up only when they change (by id), so a fresh array from a
  // re-render can't loop through the parent's state.
  const signature = `${query}|${isLoading}|${decisions.map((d) => d.id).join(',')}`;
  const latest = useRef(decisions);
  latest.current = decisions;
  useEffect(() => {
    const [q, loading] = signature.split('|');
    onResults({ query: q ?? '', decisions: latest.current, loading: loading === 'true' });
  }, [signature, onResults]);
  return null;
}
