'use client';

import { cn } from '@/lib/utils';
import { Check, GitBranch, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

/**
 * Multi-select for PR-review branch targeting. Primary interaction is picking the
 * repo's real branches (fetched from GitHub); a typed value that isn't a known
 * branch can still be added as a glob pattern (e.g. `release/*`), so the selector
 * covers both the common case and the advanced one. Selected entries render as
 * removable chips; the repo's default branch is always reviewed and is shown as a
 * locked hint rather than a selectable option.
 */
export interface BranchSelectProps {
  value: string[];
  onChange: (next: string[]) => void;
  /** Real branch names from GitHub (may be empty while loading or unavailable). */
  branches: string[];
  /** Always-reviewed default branch — excluded from options, shown as a hint. */
  defaultBranch: string;
  loading?: boolean;
}

const isGlob = (s: string) => s.includes('*');

export function BranchSelect({
  value,
  onChange,
  branches,
  defaultBranch,
  loading = false,
}: BranchSelectProps) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => new Set(value), [value]);
  const q = query.trim();

  const options = useMemo(() => {
    const available = branches.filter((b) => b !== defaultBranch && !selected.has(b));
    return q ? available.filter((b) => b.toLowerCase().includes(q.toLowerCase())) : available;
  }, [branches, defaultBranch, selected, q]);

  // Offer "add as pattern" when the typed value is novel (not an already-listed
  // branch, not already selected) — this is the glob escape hatch.
  const canAddCustom =
    q.length > 0 && !selected.has(q) && q !== defaultBranch && !options.includes(q);
  const rows = canAddCustom
    ? [
        { kind: 'custom' as const, value: q },
        ...options.map((v) => ({ kind: 'branch' as const, value: v })),
      ]
    : options.map((v) => ({ kind: 'branch' as const, value: v }));

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const add = (v: string) => {
    if (!v || selected.has(v)) return;
    onChange([...value, v]);
    setQuery('');
    setActive(0);
    inputRef.current?.focus();
  };

  const remove = (v: string) => onChange(value.filter((x) => x !== v));

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, rows.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const row = rows[active];
      if (row) add(row.value);
    } else if (e.key === 'Backspace' && q === '' && value.length > 0) {
      remove(value[value.length - 1]!);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      {/* A label so clicking anywhere in the box focuses the input natively — no
          click handler on a non-interactive element. */}
      <label
        htmlFor={inputId}
        className={cn(
          'flex min-h-10 flex-wrap items-center gap-1.5 rounded-lg border border-border-strong bg-input px-2 py-1.5',
          'focus-within:border-anchor/60',
        )}
      >
        {value.map((v) => (
          <span
            key={v}
            className="inline-flex items-center gap-1 rounded-md bg-surface-2 py-0.5 pl-2 pr-1 text-[13px] text-foreground"
          >
            <span className="readout">{v}</span>
            {isGlob(v) && (
              <span className="rounded bg-surface-3 px-1 text-[10px] uppercase tracking-wide text-faint">
                pattern
              </span>
            )}
            <button
              type="button"
              aria-label={`Remove ${v}`}
              onClick={(e) => {
                e.stopPropagation();
                remove(v);
              }}
              className="rounded p-0.5 text-muted-foreground hover:bg-surface-3 hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          id={inputId}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoComplete="off"
          placeholder={value.length === 0 ? 'Add branches or patterns…' : ''}
          className="readout min-w-[8rem] flex-1 bg-transparent px-1 py-0.5 text-[13px] text-foreground outline-none placeholder:text-faint placeholder:not-italic"
        />
      </label>

      {open && (
        <div className="absolute z-20 mt-1 max-h-60 w-full overflow-auto rounded-lg border border-border-strong bg-overlay p-1 shadow-2xl">
          {loading && (
            <p className="px-2.5 py-2 text-[13px] text-muted-foreground">Loading branches…</p>
          )}
          {!loading && rows.length === 0 && (
            <p className="px-2.5 py-2 text-[13px] text-muted-foreground">
              {branches.length === 0
                ? 'No branches to suggest. Type a branch name or pattern.'
                : 'All matching branches are selected.'}
            </p>
          )}
          {rows.map((row, i) => (
            <button
              key={`${row.kind}:${row.value}`}
              type="button"
              onMouseEnter={() => setActive(i)}
              onClick={() => add(row.value)}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px]',
                i === active ? 'bg-surface-2 text-foreground' : 'text-muted-foreground',
              )}
            >
              {row.kind === 'custom' ? (
                <>
                  <span className="text-faint">Add pattern</span>
                  <span className="readout text-foreground">{row.value}</span>
                </>
              ) : (
                <>
                  <GitBranch className="size-3.5 shrink-0 text-faint" />
                  <span className="readout truncate">{row.value}</span>
                </>
              )}
            </button>
          ))}
        </div>
      )}

      <p className="mt-1.5 flex items-center gap-1 text-[13px] text-faint">
        <Check className="size-3.5" />
        <span>
          <span className="readout text-muted-foreground">
            {defaultBranch || 'the default branch'}
          </span>{' '}
          is always reviewed.
        </span>
      </p>
    </div>
  );
}
