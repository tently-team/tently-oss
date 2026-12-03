'use client';

import { SeverityIcon } from '@/components/severity-icon';
import { categoryMeta, severityMeta } from '@/lib/domain';
import type { Decision, Finding, PrDiffFile } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ChevronRight, ExternalLink, FileText, Scale } from 'lucide-react';
import { useId, useState } from 'react';

/** The API's diff cap when an older one doesn't say (three pages of GitHub's 100). */
const DEFAULT_MAX_FILES = 300;

/** A changed file (at a line) on GitHub, at the commit reviewed; absent in demo. */
type FileUrl = (path: string, line?: number) => string;

/** Cited-decision provenance passed down to each inline finding card. */
interface Provenance {
  decisionsById: Map<string, Decision>;
  onSelectDecision: (id: string) => void;
}

type DiffLineType = 'context' | 'add' | 'del' | 'hunk';
interface DiffLine {
  type: DiffLineType;
  text: string;
  oldNo?: number;
  newNo?: number;
}

/** Cap the lines rendered per file so a huge diff can't blow up the DOM. */
const MAX_LINES_PER_FILE = 600;

/**
 * Parse a GitHub per-file unified patch (starts at `@@`, no `diff --git` header)
 * into display lines, tracking old/new line numbers so findings can anchor to a
 * new-file line. Pure — exported for tests.
 */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('@@')) {
      const m = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      out.push({ type: 'hunk', text: raw });
    } else if (raw.startsWith('+')) {
      out.push({ type: 'add', text: raw.slice(1), newNo });
      newNo++;
    } else if (raw.startsWith('-')) {
      out.push({ type: 'del', text: raw.slice(1), oldNo });
      oldNo++;
    } else if (raw.startsWith('\\')) {
      // "\ No newline at end of file" — not a real line.
    } else {
      out.push({ type: 'context', text: raw.replace(/^ /, ''), oldNo, newNo });
      oldNo++;
      newNo++;
    }
  }
  return out;
}

/** An inline finding card rendered under the diff line it anchors to. */
function InlineFinding({
  finding,
  onSelect,
  provenance,
}: {
  finding: Finding;
  onSelect: (id: string) => void;
  provenance: Provenance;
}) {
  const sev = severityMeta[finding.severity];
  const cited = finding.decisionId ? provenance.decisionsById.get(finding.decisionId) : undefined;
  // A resolved or dismissed finding stays in place, dimmed and labelled.
  const settled = finding.state !== 'POSTED';
  return (
    <div
      className={cn(
        'border-l-2 bg-surface-2/60',
        settled ? 'border-border opacity-60' : 'border-drift',
      )}
    >
      <button
        type="button"
        onClick={() => onSelect(finding.id)}
        className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-surface-2"
      >
        <SeverityIcon severity={finding.severity} className="mt-0.5" />
        <span className="min-w-0">
          <span
            className={cn(
              'block text-[13px] font-medium text-foreground',
              settled && 'line-through decoration-faint',
            )}
          >
            {finding.title}
          </span>
          <span className="mt-0.5 block text-xs text-faint">
            {sev.label} · {categoryMeta[finding.category].label}
            {finding.location.line ? ` · line ${finding.location.line}` : ''}
            {settled ? (
              <span className="font-medium text-muted-foreground">
                {' · '}
                {finding.state === 'RESOLVED' ? 'Resolved' : 'Dismissed'}
              </span>
            ) : null}
          </span>
        </span>
      </button>
      {cited ? (
        <button
          type="button"
          onClick={() => provenance.onSelectDecision(cited.id)}
          className="flex w-full items-center gap-1.5 px-3 pb-2 pl-[1.375rem] text-left text-xs text-drift transition-colors hover:text-foreground"
          title={cited.title}
        >
          <Scale className="size-3 shrink-0" />
          <span className="truncate">
            Violates <span className="font-medium underline decoration-dotted">{cited.title}</span>
          </span>
        </button>
      ) : null}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  added: 'added',
  removed: 'deleted',
  modified: 'modified',
  renamed: 'renamed',
  copied: 'copied',
  changed: 'changed',
};

function FileBlock({
  file,
  findings,
  onSelect,
  provenance,
  fileUrl,
}: {
  file: PrDiffFile;
  findings: Finding[];
  onSelect: (id: string) => void;
  provenance: Provenance;
  fileUrl?: FileUrl;
}) {
  const [open, setOpen] = useState(findings.length > 0);
  const bodyId = useId();
  const lines = file.patch ? parsePatch(file.patch) : [];
  const capped = lines.slice(0, MAX_LINES_PER_FILE);

  // Anchor findings to a new-file line present in the diff; the rest surface at
  // the top of the file so nothing is lost when a finding falls outside a hunk.
  const anchored = new Map<number, Finding[]>();
  const unanchored: Finding[] = [];
  const presentNewLines = new Set(capped.filter((l) => l.newNo != null).map((l) => l.newNo));
  for (const f of findings) {
    const ln = f.location.line;
    if (ln && presentNewLines.has(ln)) {
      const arr = anchored.get(ln) ?? [];
      arr.push(f);
      anchored.set(ln, arr);
    } else {
      unanchored.push(f);
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface">
      <div className="flex items-center">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={bodyId}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-surface-2/50"
        >
          <ChevronRight
            className={cn('size-4 shrink-0 text-faint transition-transform', open && 'rotate-90')}
          />
          <FileText className="size-3.5 shrink-0 text-faint" />
          <span
            className="readout min-w-0 flex-1 truncate text-[13px] text-foreground"
            title={file.path}
          >
            {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
          </span>
          {findings.length > 0 ? (
            <span className="rounded bg-drift/15 px-1.5 py-0.5 text-xs font-medium text-drift">
              {findings.length} finding{findings.length === 1 ? '' : 's'}
            </span>
          ) : null}
          <span className="readout shrink-0 text-xs text-faint">
            {STATUS_LABEL[file.status] ?? file.status}
          </span>
          <span className="readout shrink-0 text-xs">
            <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>{' '}
            <span className="text-rose-600 dark:text-rose-400">−{file.deletions}</span>
          </span>
        </button>
        {fileUrl && file.status !== 'removed' ? (
          <a
            href={fileUrl(file.path)}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${file.path} on GitHub`}
            title="Open on GitHub"
            className="mr-1.5 grid size-7 shrink-0 place-items-center rounded-md text-faint transition-colors hover:bg-surface-2 hover:text-foreground"
          >
            <ExternalLink className="size-3.5" />
          </a>
        ) : null}
      </div>

      {open ? (
        <div id={bodyId} className="border-t border-border">
          {unanchored.length > 0 ? (
            <div className="divide-y divide-border border-b border-border">
              {unanchored.map((f) => (
                <InlineFinding key={f.id} finding={f} onSelect={onSelect} provenance={provenance} />
              ))}
            </div>
          ) : null}

          {file.patch ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse font-mono text-xs">
                <tbody>
                  {capped.map((line, i) => {
                    const anchoredHere = line.newNo != null ? anchored.get(line.newNo) : undefined;
                    // Diff lines never reorder within a render; a positional key
                    // (index + line coords) is stable and unique.
                    const key = `${i}:${line.type}:${line.oldNo ?? ''}:${line.newNo ?? ''}`;
                    return (
                      <DiffRow
                        key={key}
                        line={line}
                        anchored={anchoredHere}
                        onSelect={onSelect}
                        provenance={provenance}
                      />
                    );
                  })}
                </tbody>
              </table>
              {lines.length > MAX_LINES_PER_FILE ? (
                <p className="px-3 py-2 text-xs text-faint">
                  Diff truncated — {lines.length - MAX_LINES_PER_FILE} more lines. Open on GitHub
                  for the full file.
                </p>
              ) : null}
            </div>
          ) : (
            <p className="px-3 py-3 text-xs text-faint">
              No text diff available (binary or too large).
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

function DiffRow({
  line,
  anchored,
  onSelect,
  provenance,
}: {
  line: DiffLine;
  anchored: Finding[] | undefined;
  onSelect: (id: string) => void;
  provenance: Provenance;
}) {
  if (line.type === 'hunk') {
    return (
      <tr className="bg-surface-2/70">
        <td colSpan={3} className="px-3 py-1 text-faint">
          {line.text}
        </td>
      </tr>
    );
  }
  const tone =
    line.type === 'add' ? 'bg-emerald-500/10' : line.type === 'del' ? 'bg-rose-500/10' : '';
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
  return (
    <>
      <tr className={tone}>
        <td className="w-10 select-none border-r border-border px-2 text-right text-faint">
          {line.type === 'add' ? '' : (line.oldNo ?? '')}
        </td>
        <td className="w-10 select-none border-r border-border px-2 text-right text-faint">
          {line.type === 'del' ? '' : (line.newNo ?? '')}
        </td>
        <td className="whitespace-pre-wrap break-all px-3 py-0.5 text-foreground/90">
          <span className="select-none text-faint">{sign} </span>
          {line.text}
        </td>
      </tr>
      {anchored?.length
        ? anchored.map((f) => (
            <tr key={f.id}>
              <td colSpan={3} className="p-0">
                <InlineFinding finding={f} onSelect={onSelect} provenance={provenance} />
              </td>
            </tr>
          ))
        : null}
    </>
  );
}

export function DiffView({
  files,
  findings,
  truncated,
  maxFiles = DEFAULT_MAX_FILES,
  fileUrl,
  onSelectFinding,
  decisionsById,
  onSelectDecision,
}: {
  files: PrDiffFile[];
  findings: Finding[];
  truncated: boolean;
  /** The most files the API returns; "showing the first N" when it cut the rest. */
  maxFiles?: number;
  /** Links each file to GitHub at the reviewed commit (live only). */
  fileUrl?: FileUrl;
  onSelectFinding: (id: string) => void;
  decisionsById: Map<string, Decision>;
  onSelectDecision: (id: string) => void;
}) {
  const provenance: Provenance = { decisionsById, onSelectDecision };
  const paths = new Set(files.map((f) => f.path));
  const byPath = new Map<string, Finding[]>();
  for (const f of findings) {
    const arr = byPath.get(f.location.path) ?? [];
    arr.push(f);
    byPath.set(f.location.path, arr);
  }
  const outside = findings.filter((f) => !paths.has(f.location.path));

  const totalAdd = files.reduce((n, f) => n + f.additions, 0);
  const totalDel = files.reduce((n, f) => n + f.deletions, 0);

  return (
    <div className="space-y-3">
      <p className="px-1 text-xs text-faint">
        {files.length} file{files.length === 1 ? '' : 's'} changed ·{' '}
        <span className="text-emerald-600 dark:text-emerald-400">+{totalAdd}</span>{' '}
        <span className="text-rose-600 dark:text-rose-400">−{totalDel}</span>
        {truncated ? ` · showing the first ${maxFiles} files` : ''}
      </p>

      {files.map((file) => (
        <FileBlock
          key={file.path}
          file={file}
          findings={byPath.get(file.path) ?? []}
          onSelect={onSelectFinding}
          provenance={provenance}
          fileUrl={fileUrl}
        />
      ))}

      {outside.length > 0 ? (
        <section className="overflow-hidden rounded-xl border border-border bg-surface">
          <p className="border-b border-border px-3 py-2.5 text-xs font-medium text-muted-foreground">
            Findings outside the changed files
          </p>
          <div className="divide-y divide-border">
            {outside.map((f) => (
              <InlineFinding
                key={f.id}
                finding={f}
                onSelect={onSelectFinding}
                provenance={provenance}
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
