import { pageFor } from './decisions';
import { isRepoWideScope, serviceKeyForPaths } from './services';
import type { Decision, RepoService } from './types';

/**
 * Export a repo's active decisions and patterns — the store as a file you can
 * commit or hand to an agent. Built client-side from the same list the page
 * reads (so it works in demo too); nothing new is fetched beyond the rows.
 *
 * Markdown is AGENTS.md-shaped: grouped by where the rules apply (repo-wide,
 * then each detected service), decisions before patterns, each with its
 * rationale and scope. JSON is the plain data, for tooling.
 */

interface ExportGroup {
  heading: string;
  /** The service's globs, shown under the heading so a reader knows its reach. */
  globs: string[];
  decisions: Decision[];
}

const REPO_WIDE = 'Whole repository';
const OTHER_PATHS = 'Other paths';

/** Group by the same rule the Decisions tree uses, in manifest order. */
export function exportGroups(decisions: Decision[], services: RepoService[]): ExportGroup[] {
  const repoWide: Decision[] = [];
  const other: Decision[] = [];
  const byService = new Map<string, Decision[]>();
  for (const d of decisions) {
    if (isRepoWideScope(d.scope.includePaths)) {
      repoWide.push(d);
      continue;
    }
    const key = serviceKeyForPaths(d.scope.includePaths, services);
    if (key === null) other.push(d);
    else byService.set(key, [...(byService.get(key) ?? []), d]);
  }
  const groups: ExportGroup[] = [];
  if (repoWide.length > 0) groups.push({ heading: REPO_WIDE, globs: [], decisions: repoWide });
  for (const svc of services) {
    const rows = byService.get(svc.key);
    if (rows?.length) groups.push({ heading: svc.label, globs: svc.globs, decisions: rows });
  }
  if (other.length > 0) groups.push({ heading: OTHER_PATHS, globs: [], decisions: other });
  return groups;
}

const byTitle = (a: Decision, b: Decision) => a.title.localeCompare(b.title);
const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;

/** Indent every line of a (possibly multi-line) block under a list item. */
function indent(text: string, by = '  '): string {
  return text
    .split('\n')
    .map((line) => (line.trim() === '' ? '' : `${by}${line}`))
    .join('\n');
}

function scopeLine(d: Decision): string | null {
  const parts: string[] = [];
  if (d.scope.includePaths.length > 0 && !isRepoWideScope(d.scope.includePaths)) {
    parts.push(`Applies to ${d.scope.includePaths.map(code).join(', ')}`);
  }
  if (d.scope.excludePaths.length > 0) {
    parts.push(`except ${d.scope.excludePaths.map(code).join(', ')}`);
  }
  return parts.length > 0 ? `${parts.join(' — ')}.` : null;
}

function item(d: Decision): string {
  const lines = [`- **${d.title.trim()}**`];
  const rationale = d.rationale.trim();
  if (rationale) lines.push(indent(rationale));
  const scope = scopeLine(d);
  if (scope) lines.push(indent(scope));
  if (d.exemplars.length > 0) {
    lines.push(indent(`Example: ${d.exemplars.map((e) => code(e.path)).join(', ')}`));
  }
  return lines.join('\n');
}

export function decisionsToMarkdown({
  repo,
  decisions,
  services,
  exportedAt = new Date(),
}: {
  repo: string;
  decisions: Decision[];
  services: RepoService[];
  exportedAt?: Date;
}): string {
  const rules = decisions.filter((d) => d.enforcement === 'BLOCKING').length;
  const patterns = decisions.length - rules;
  const out: string[] = [
    `# ${repo}: decisions and patterns`,
    '',
    `Exported from Tently on ${exportedAt.toISOString().slice(0, 10)}: ${rules} ${rules === 1 ? 'decision' : 'decisions'} and ${patterns} ${patterns === 1 ? 'pattern' : 'patterns'}, all active.`,
    '',
    '- **Decisions**: violating one breaks something. Review can fail a pull request over them.',
    '- **Patterns**: conventions worth following. Violating one makes the code worse, but nothing breaks.',
  ];
  for (const group of exportGroups(decisions, services)) {
    out.push('', `## ${group.heading}`);
    if (group.globs.length > 0) out.push('', group.globs.map(code).join(', '));
    for (const enforcement of ['BLOCKING', 'ADVISORY'] as const) {
      const rows = group.decisions.filter((d) => d.enforcement === enforcement).sort(byTitle);
      if (rows.length === 0) continue;
      out.push('', `### ${pageFor(enforcement).plural}`, '', ...rows.map(item));
    }
  }
  return `${out.join('\n')}\n`;
}

export function decisionsToJson({
  repo,
  decisions,
  services,
  exportedAt = new Date(),
}: {
  repo: string;
  decisions: Decision[];
  services: RepoService[];
  exportedAt?: Date;
}): string {
  const service = (d: Decision) =>
    isRepoWideScope(d.scope.includePaths)
      ? null
      : (services.find((s) => s.key === serviceKeyForPaths(d.scope.includePaths, services))
          ?.label ?? null);
  const rows = [...decisions].sort(byTitle).map((d) => ({
    id: d.id,
    kind: pageFor(d.enforcement).noun,
    title: d.title,
    rationale: d.rationale,
    enforcement: d.enforcement,
    tier: d.tier,
    status: d.status,
    service: service(d),
    scope: d.scope,
    exemplars: d.exemplars,
    provenance: d.provenance,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  }));
  return `${JSON.stringify({ repo, exportedAt: exportedAt.toISOString(), decisions: rows }, null, 2)}\n`;
}

/** Hand the browser a text file to save. */
export function downloadText(filename: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Let the click start the download before the URL is revoked.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
