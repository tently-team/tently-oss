'use client';

import { StatusBadge } from '@/components/domain-badges';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { IconTooltip } from '@/components/ui/tooltip';
import { Can } from '@/lib/permissions';
import { type Anchored, globAnchor, serviceKeyForAnchors } from '@/lib/services';

import { useCurateDecision } from '@/lib/queries/decisions';
import type { Decision, ProvenanceKind, RepoService } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  Boxes,
  Check,
  ChevronRight,
  File,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderTree,
  Globe,
  List,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * Service view over decisions. Top-level rows are the repo's **detected
 * services** (from the indexer's manifest) — never raw path prefixes. A decision
 * lands in the service whose globs contain its scope; folders exist only *inside*
 * a service, as the optional sub-view behind the per-service folders toggle.
 *
 * Two passes keep a large monorepo readable:
 *
 * 1. **Service tier** — decisions are homed by matching their scope anchors
 *    against the manifest globs. Services collapse independently and
 *    default-collapse past a handful.
 * 2. **Single anchor** — a decision scoped to several paths lives once, at its
 *    broadest path; the other paths surface as an "also governs" chip rather than
 *    a duplicate row.
 *
 * Unscoped decisions (empty `includePaths` or a bare `**`) and anything no
 * service claims live in a pinned "Whole repository" group. A repo with no manifest yet
 * has no service tier at all, so the page shows the flat List view instead of
 * this one (see `decisions-view.tsx`).
 */

// ── Tree building (pure — exported for tests) ────────────────────────────────

export interface DecisionRef {
  decision: Decision;
  /** The scope glob that anchored the decision at this node ('' = repo-wide). */
  glob: string;
  /** Other globs the decision is scoped to — rendered as an "also governs" chip. */
  alsoGlobs: string[];
}

export interface TreeNode {
  name: string;
  /** Full path from the repo root, e.g. `src/http`. */
  path: string;
  /** Stable collapse/React identity — the node's own path. */
  key: string;
  kind: 'folder' | 'file';
  children: TreeNode[];
  /** Decisions anchored directly at this node. */
  decisions: DecisionRef[];
  /** Decisions here plus in every descendant. */
  totalCount: number;
}

/**
 * A top-level grouping row: one detected service. Shape mirrors a node so the
 * renderer treats a service like the root of its own subtree.
 */
export interface ServiceGroup {
  /** The manifest label, e.g. "Backend API". */
  name: string;
  /** The manifest key — stable collapse/React identity. */
  key: string;
  children: TreeNode[];
  totalCount: number;
}

export interface RepoGroup {
  repo: string;
  services: ServiceGroup[];
  repoWide: DecisionRef[];
  totalCount: number;
}

const WILDCARD = /[*?]/;

/** Services default-collapse once a repo has more than this many of them. */
const SERVICE_COLLAPSE_THRESHOLD = 4;

/**
 * Order anchors broadest-first so the primary (home) anchor is the widest scope:
 * fewer path segments = wider reach; a folder outranks a file at the same depth;
 * ties break alphabetically for determinism.
 */
function byBreadth(a: Anchored, b: Anchored): number {
  if (a.anchor.segments.length !== b.anchor.segments.length)
    return a.anchor.segments.length - b.anchor.segments.length;
  if (a.anchor.isFile !== b.anchor.isFile) return a.anchor.isFile ? 1 : -1;
  return a.glob.localeCompare(b.glob);
}

interface MutableNode {
  name: string;
  path: string;
  kind: 'folder' | 'file';
  children: Map<string, MutableNode>;
  decisions: DecisionRef[];
}

/** Frozen node plus the set of unique decision ids in its whole subtree. */
interface FrozenNode {
  node: TreeNode;
  ids: Set<string>;
}

function freeze(mutable: MutableNode): FrozenNode {
  const frozenChildren = [...mutable.children.values()].map(freeze);
  const children = frozenChildren.map((c) => c.node).sort(byFoldersFirst);
  const ids = new Set<string>();
  for (const ref of mutable.decisions) ids.add(ref.decision.id);
  for (const child of frozenChildren) for (const id of child.ids) ids.add(id);
  return {
    node: {
      name: mutable.name,
      path: mutable.path,
      key: mutable.path,
      kind: mutable.kind,
      children,
      decisions: mutable.decisions,
      totalCount: ids.size,
    },
    ids,
  };
}

function byFoldersFirst(a: TreeNode, b: TreeNode): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/** Resolve a decision's scope globs to concrete anchors, flagging repo-wide. */
function anchorDecision(decision: Decision): { isRepoWide: boolean; anchored: Anchored[] } {
  const globs = decision.scope.includePaths;
  const anchored: Anchored[] = [];
  // A null anchor (bare `**` / empty glob) or no globs at all means repo-wide.
  let isRepoWide = globs.length === 0;
  for (const glob of globs) {
    const anchor = globAnchor(glob);
    if (!anchor) isRepoWide = true;
    else anchored.push({ glob, anchor });
  }
  return { isRepoWide, anchored };
}

/**
 * Home a (non-repo-wide) decision into `roots` at its broadest anchor path; the
 * other anchors become "also governs" chips rather than duplicate rows.
 */
function insertAnchored(
  roots: Map<string, MutableNode>,
  decision: Decision,
  anchored: Anchored[],
): void {
  const sorted = [...anchored].sort(byBreadth);
  const primary = sorted[0] as Anchored;
  const alsoGlobs = sorted.slice(1).map((a) => a.glob);

  let level = roots;
  let node: MutableNode | undefined;
  let path = '';
  primary.anchor.segments.forEach((seg, i) => {
    path = path ? `${path}/${seg}` : seg;
    const isLast = i === primary.anchor.segments.length - 1;
    let next = level.get(seg);
    if (!next) {
      next = {
        name: seg,
        path,
        kind: isLast && primary.anchor.isFile ? 'file' : 'folder',
        children: new Map(),
        decisions: [],
      };
      level.set(seg, next);
    } else if (isLast && primary.anchor.isFile) {
      next.kind = 'file';
    }
    node = next;
    level = next.children;
  });
  node?.decisions.push({ decision, glob: primary.glob, alsoGlobs });
}

/**
 * Build one grouped tree per repo from the **detected manifest** (frontend /
 * backend / agent / shared). A decision lands in the service whose globs contain
 * its scope; unscoped or unmatched decisions fall into Repo-wide. Folder nesting
 * inside each service is preserved (via the same trie), so the per-service
 * folders toggle can reveal it.
 */
export function buildServiceForest(decisions: Decision[], services: RepoService[]): RepoGroup[] {
  const byRepo = new Map<string, Decision[]>();
  for (const d of decisions) {
    const list = byRepo.get(d.repo) ?? [];
    list.push(d);
    byRepo.set(d.repo, list);
  }

  const groups: RepoGroup[] = [];
  for (const [repo, repoDecisions] of byRepo) {
    const rootsByService = new Map<string, Map<string, MutableNode>>();
    const repoWide: DecisionRef[] = [];

    for (const decision of repoDecisions) {
      const { isRepoWide, anchored } = anchorDecision(decision);
      const svcKey = isRepoWide ? null : serviceKeyForAnchors(anchored, services);
      if (!svcKey) {
        repoWide.push({ decision, glob: '', alsoGlobs: anchored.map((a) => a.glob) });
        continue;
      }
      let roots = rootsByService.get(svcKey);
      if (!roots) {
        roots = new Map();
        rootsByService.set(svcKey, roots);
      }
      insertAnchored(roots, decision, anchored);
    }

    // Emit services in manifest order, keeping only those that caught decisions.
    const serviceGroups: ServiceGroup[] = [];
    const repoIds = new Set<string>();
    for (const svc of services) {
      const roots = rootsByService.get(svc.key);
      if (!roots) continue;
      const frozen = [...roots.values()].map(freeze);
      const children = frozen.map((f) => f.node).sort(byFoldersFirst);
      const ids = new Set<string>();
      for (const f of frozen) for (const id of f.ids) ids.add(id);
      for (const id of ids) repoIds.add(id);
      serviceGroups.push({ name: svc.label, key: svc.key, children, totalCount: ids.size });
    }
    for (const ref of repoWide) repoIds.add(ref.decision.id);
    groups.push({ repo, services: serviceGroups, repoWide, totalCount: repoIds.size });
  }
  return groups.sort((a, b) => a.repo.localeCompare(b.repo));
}

/** Service collapse keys to seed as collapsed-by-default (large repos only). */
function defaultCollapsed(groups: RepoGroup[]): Set<string> {
  const collapsed = new Set<string>();
  for (const group of groups) {
    if (group.services.length > SERVICE_COLLAPSE_THRESHOLD) {
      for (const service of group.services) collapsed.add(serviceKey(group.repo, service.key));
    }
  }
  return collapsed;
}

/**
 * Every decision in a service subtree, flattened for the default folder-less view:
 * a service reads as "service → its decisions" rather than a nested folder tree.
 * Sorted by anchor glob so rows group by location.
 */
export function flattenRefs(children: TreeNode[]): DecisionRef[] {
  const out: DecisionRef[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      for (const ref of node.decisions) out.push(ref);
      walk(node.children);
    }
  };
  walk(children);
  return out.sort((a, b) => a.glob.localeCompare(b.glob));
}

/** Every decision in a folder subtree, in the order the folder view renders it. */
function walkRefs(nodes: TreeNode[]): DecisionRef[] {
  const out: DecisionRef[] = [];
  for (const node of nodes) {
    out.push(...node.decisions, ...walkRefs(node.children));
  }
  return out;
}

/** The collapse/folders key a service row persists under. */
const serviceKey = (repo: string, key: string) => `svc:${repo}:${key}`;

/**
 * The decision ids in the order the tree shows them — Repo-wide first, then
 * each service flat (by path) or as its folder tree — so the detail sheet's
 * previous/next steps through what you see, not the server's order. Pure —
 * exported for tests.
 */
export function treeOrder(groups: RepoGroup[], foldersShown: Set<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (refs: DecisionRef[]) => {
    for (const ref of refs) {
      if (seen.has(ref.decision.id)) continue;
      seen.add(ref.decision.id);
      out.push(ref.decision.id);
    }
  };
  for (const group of groups) {
    add(group.repoWide);
    for (const service of group.services) {
      add(
        foldersShown.has(serviceKey(group.repo, service.key))
          ? walkRefs(service.children)
          : flattenRefs(service.children),
      );
    }
  }
  return out;
}

const EMPTY_KEYS: Set<string> = new Set();

/** Read a persisted key set; null when absent or storage is unavailable (SSR). */
function readKeySet(storageKey: string): Set<string> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? new Set(JSON.parse(raw) as string[]) : null;
  } catch {
    return null;
  }
}

/**
 * A Set of string keys mirrored to `localStorage[storageKey]`, so collapse state
 * and per-service view choices survive refresh, tab switches, and repo changes.
 * Seeds from `fallback` the first time a repo is seen; re-reads storage whenever
 * `storageKey` changes (i.e. when the route switches repos).
 *
 * The stored value is read *synchronously* in the initializer — not in an effect —
 * so the first paint already reflects saved state. Reading in an effect would
 * paint the seed first, then swap, which reads as a flash/reorder on refresh. The
 * tree only mounts client-side (after the decisions query resolves), so there is
 * no SSR value to mismatch against.
 */
function usePersistedKeySet(
  storageKey: string,
  fallback: Set<string>,
): [Set<string>, (key: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => readKeySet(storageKey) ?? fallback);
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const keyRef = useRef(storageKey);

  useEffect(() => {
    // Skip the initial mount (the initializer already read storage); only react to
    // an actual repo switch, where the component persists but the key changes.
    if (keyRef.current === storageKey) return;
    keyRef.current = storageKey;
    setSet(readKeySet(storageKey) ?? new Set(fallbackRef.current));
  }, [storageKey]);

  const toggle = useCallback(
    (key: string) =>
      setSet((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        try {
          window.localStorage.setItem(storageKey, JSON.stringify([...next]));
        } catch {
          // Storage full/unavailable — keep the in-memory toggle, drop persistence.
        }
        return next;
      }),
    [storageKey],
  );

  return [set, toggle];
}

// ── Rendering ────────────────────────────────────────────────────────────────

const PROVENANCE_LABEL: Record<ProvenanceKind, string> = {
  ADR: 'ADR',
  PR: 'PR',
  COMMIT: 'Commit',
  ISSUE: 'Issue',
  RULES_FILE: 'Rules file',
  DOC: 'Doc',
  SESSION: 'Conversation',
  INFERENCE: 'Inferred',
  OTHER: 'Source',
};

function sourceText(decision: Decision): string {
  const p = decision.provenance[0];
  if (!p) return 'Unknown source';
  if (p.label) return p.label;
  if (p.ref) return `${PROVENANCE_LABEL[p.kind]} ${p.ref}`;
  return PROVENANCE_LABEL[p.kind];
}

/**
 * The tree view. A service reads as "service → its decisions" by default; the
 * per-service folders toggle reveals the nested folder tree when a subtree is deep
 * enough to warrant it. Services collapse individually and large repos start with
 * their services collapsed, so ten services read as ten rows, not a wall.
 *
 * Collapse state and folder choices persist per repo (localStorage), so they
 * survive refresh, tab switches, and repo changes. When a filter is active,
 * `forceExpanded` overrides collapse so matches are never hidden — without
 * mutating (or losing) the user's saved collapse state.
 */
export function DecisionTree({
  decisions,
  repoId,
  services,
  forceExpanded = false,
  onSelect,
  onOrderChange,
}: {
  decisions: Decision[];
  repoId: string;
  /** The repo's detected services. The caller only renders this view when non-empty. */
  services: RepoService[];
  forceExpanded?: boolean;
  onSelect: (id: string) => void;
  /** Reports the on-screen order (see {@link treeOrder}) whenever it changes. */
  onOrderChange?: (ids: string[]) => void;
}) {
  const groups = useMemo(() => buildServiceForest(decisions, services), [decisions, services]);
  const seedCollapsed = useMemo(() => defaultCollapsed(groups), [groups]);
  const [collapsed, toggle] = usePersistedKeySet(`decisions-collapsed:${repoId}`, seedCollapsed);
  const [foldersShown, toggleFolders] = usePersistedKeySet(
    `decisions-folders:${repoId}`,
    EMPTY_KEYS,
  );

  const order = useMemo(() => treeOrder(groups, foldersShown), [groups, foldersShown]);
  const orderKey = order.join(',');
  const reportRef = useRef(onOrderChange);
  reportRef.current = onOrderChange;
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the order's content
  useEffect(() => {
    reportRef.current?.(order);
  }, [orderKey]);

  const isExpanded = (key: string) => forceExpanded || !collapsed.has(key);
  const showRepoHeaders = groups.length > 1;

  return (
    <div className="rounded-xl border border-border bg-surface p-2">
      {groups.map((group) => (
        <div key={group.repo}>
          {showRepoHeaders ? (
            <NodeRow
              icon={<FolderGit2 className="size-4 text-faint" />}
              label={group.repo}
              count={group.totalCount}
              expanded={isExpanded(`repo:${group.repo}`)}
              onToggle={() => toggle(`repo:${group.repo}`)}
            />
          ) : null}
          <div
            className={cn(
              showRepoHeaders && 'ml-[18px] border-l border-border pl-2',
              showRepoHeaders && !isExpanded(`repo:${group.repo}`) && 'hidden',
            )}
          >
            {group.repoWide.length > 0 ? (
              <RepoWideSection
                repo={group.repo}
                refs={group.repoWide}
                isExpanded={isExpanded}
                onToggle={toggle}
                onSelect={onSelect}
              />
            ) : null}
            {group.services.map((service) => (
              <ServiceView
                key={service.key}
                repo={group.repo}
                service={service}
                isExpanded={isExpanded}
                onToggle={toggle}
                foldersShown={foldersShown}
                onToggleFolders={toggleFolders}
                onSelect={onSelect}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function RepoWideSection({
  repo,
  refs,
  isExpanded,
  onToggle,
  onSelect,
}: {
  repo: string;
  refs: DecisionRef[];
  isExpanded: (key: string) => boolean;
  onToggle: (key: string) => void;
  onSelect: (id: string) => void;
}) {
  const key = `${repo}:repo-wide`;
  const expanded = isExpanded(key);
  return (
    <div>
      <NodeRow
        icon={<Globe className="size-4 text-faint" />}
        label="Whole repository"
        hint="applies to every path"
        count={refs.length}
        expanded={expanded}
        onToggle={() => onToggle(key)}
      />
      {expanded ? (
        <div className="ml-[18px] border-l border-border pl-2">
          {refs.map((ref) => (
            <TreeDecisionRow
              key={`${ref.decision.id}:${ref.glob}`}
              entry={ref}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A service-tier group. By default its whole subtree renders as one flat list of
 * decisions (each tagged with its path); the folders toggle swaps in the nested
 * folder tree for services deep enough to want it.
 */
function ServiceView({
  repo,
  service,
  isExpanded,
  onToggle,
  foldersShown,
  onToggleFolders,
  onSelect,
}: {
  repo: string;
  service: ServiceGroup;
  isExpanded: (key: string) => boolean;
  onToggle: (key: string) => void;
  foldersShown: Set<string>;
  onToggleFolders: (key: string) => void;
  onSelect: (id: string) => void;
}) {
  const key = serviceKey(repo, service.key);
  const expanded = isExpanded(key);
  const hasFolders = service.children.length > 0;
  const showTree = foldersShown.has(key);
  const flat = useMemo(() => (showTree ? [] : flattenRefs(service.children)), [showTree, service]);
  return (
    <div>
      <NodeRow
        icon={<Boxes className="size-4 text-faint" />}
        label={service.name}
        count={service.totalCount}
        expanded={expanded}
        onToggle={() => onToggle(key)}
        trailing={
          expanded && hasFolders ? (
            <FoldersToggle shown={showTree} onClick={() => onToggleFolders(key)} />
          ) : null
        }
      />
      {expanded ? (
        <div className="ml-[18px] border-l border-border pl-2">
          {showTree
            ? service.children.map((child) => (
                <NodeView
                  key={child.key}
                  repo={repo}
                  node={child}
                  isExpanded={isExpanded}
                  onToggle={onToggle}
                  onSelect={onSelect}
                />
              ))
            : flat.map((ref) => (
                <TreeDecisionRow
                  key={`${ref.decision.id}:${ref.glob}`}
                  entry={ref}
                  showPath
                  onSelect={onSelect}
                />
              ))}
        </div>
      ) : null}
    </div>
  );
}

/** The nested folder tree — rendered only when a service opts into folders. */
function NodeView({
  repo,
  node,
  isExpanded,
  onToggle,
  onSelect,
}: {
  repo: string;
  node: TreeNode;
  isExpanded: (key: string) => boolean;
  onToggle: (key: string) => void;
  onSelect: (id: string) => void;
}) {
  const key = `${repo}:${node.key}`;
  const expanded = isExpanded(key);
  return (
    <div>
      <NodeRow
        icon={
          node.kind === 'file' ? (
            <File className="size-4 text-faint" />
          ) : expanded ? (
            <FolderOpen className="size-4 text-faint" />
          ) : (
            <Folder className="size-4 text-faint" />
          )
        }
        label={node.name}
        mono
        count={node.totalCount}
        expanded={expanded}
        onToggle={() => onToggle(key)}
      />
      {expanded ? (
        <div className="ml-[18px] border-l border-border pl-2">
          {node.decisions.map((ref) => (
            <TreeDecisionRow
              key={`${ref.decision.id}:${ref.glob}`}
              entry={ref}
              onSelect={onSelect}
            />
          ))}
          {node.children.map((child) => (
            <NodeView
              key={child.key}
              repo={repo}
              node={child}
              isExpanded={isExpanded}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Per-service switch between the flat decision list and the nested folder tree. */
function FoldersToggle({ shown, onClick }: { shown: boolean; onClick: () => void }) {
  const label = shown ? 'Hide folders' : 'Group by folder';
  return (
    <IconTooltip label={label}>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={label}
        aria-pressed={shown}
        onClick={onClick}
        className={cn('mr-1 shrink-0 text-faint hover:text-foreground', shown && 'text-foreground')}
      >
        {shown ? <List className="size-4" /> : <FolderTree className="size-4" />}
      </Button>
    </IconTooltip>
  );
}

/**
 * One folder/file (or group header) row: chevron, icon, name, rolled-up count.
 * `trailing` renders an extra control (e.g. the folders toggle) outside the
 * toggle button, so it stays independently clickable.
 */
function NodeRow({
  icon,
  label,
  hint,
  mono,
  count,
  expanded,
  onToggle,
  trailing,
}: {
  icon: React.ReactNode;
  label: string;
  hint?: string;
  mono?: boolean;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  trailing?: React.ReactNode;
}) {
  return (
    <div className="flex items-center">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface-2/50"
      >
        <ChevronRight
          className={cn(
            'size-3.5 shrink-0 text-faint transition-transform',
            expanded && 'rotate-90',
          )}
        />
        {icon}
        <span
          className={cn('truncate text-[13px] font-medium text-foreground', mono && 'readout')}
          title={label}
        >
          {label}
        </span>
        {hint ? <span className="hidden truncate text-xs text-faint sm:inline">{hint}</span> : null}
        <span className="readout ml-auto shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {count}
        </span>
      </button>
      {trailing}
    </div>
  );
}

/**
 * A decision inline in the tree — the whole story without opening the sheet:
 * title, rationale, source, scope glob, status/kind, date. Proposed rows keep
 * the queue's inline approve/reject verbs.
 */
function TreeDecisionRow({
  entry,
  showPath = false,
  onSelect,
}: {
  entry: DecisionRef;
  /** Flat view: always show the anchor path, since there's no folder nesting. */
  showPath?: boolean;
  onSelect: (id: string) => void;
}) {
  const d = entry.decision;
  const curate = useCurateDecision();
  // In the folder tree, show the glob chip only when it widens beyond the anchor
  // node (wildcards); in the flat view, always show where the decision lives.
  const globChip = entry.glob && (showPath || WILDCARD.test(entry.glob)) ? entry.glob : null;
  const alsoCount = entry.alsoGlobs.length;

  return (
    <div className="group flex items-start gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-surface-2/50">
      <button type="button" onClick={() => onSelect(d.id)} className="min-w-0 flex-1 text-left">
        <p className="truncate text-[13px] font-medium text-foreground" title={d.title}>
          {d.title}
        </p>
        <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{d.rationale}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <StatusBadge status={d.status} />
          <span className="text-[11px] text-faint">{sourceText(d)}</span>
          {globChip ? (
            <span className="readout max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {globChip}
            </span>
          ) : null}
          {alsoCount > 0 ? (
            <span
              className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground"
              title={`Also governs: ${entry.alsoGlobs.join(', ')}`}
            >
              +{alsoCount} {alsoCount === 1 ? 'path' : 'paths'}
            </span>
          ) : null}
          <span className="text-[11px] text-faint">
            <RelativeTime iso={d.updatedAt} />
          </span>
        </div>
      </button>

      {d.status === 'PROPOSED' ? (
        <Can I="decisions.curate">
          <div className="flex shrink-0 items-center gap-1">
            <IconTooltip label="Approve proposal">
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Approve “${d.title}”`}
                onClick={() => curate.approve(d)}
                className="text-faint hover:text-success"
              >
                <Check className="size-4" />
              </Button>
            </IconTooltip>
            <IconTooltip label="Reject proposal">
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Reject “${d.title}”`}
                onClick={() => curate.reject(d)}
                className="text-faint hover:text-critical"
              >
                <X className="size-4" />
              </Button>
            </IconTooltip>
          </div>
        </Can>
      ) : null}
    </div>
  );
}
