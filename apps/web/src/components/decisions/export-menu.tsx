'use client';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { decisionsToJson, decisionsToMarkdown, downloadText } from '@/lib/decision-export';
import { useActiveDecisionsLoader } from '@/lib/queries/decisions';
import { useRepoServices, useRepos } from '@/lib/queries/repos';
import { Braces, Download, FileText, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

type Format = 'markdown' | 'json';

/**
 * Export a repo's active decisions and patterns — both pages' worth, since a
 * file for an agent wants the whole rule set — as AGENTS.md-style Markdown or
 * as JSON. Built in the browser from the list API (every page), so it needs no
 * export endpoint and works in demo.
 */
export function ExportMenu({ repoId }: { repoId: string }) {
  const load = useActiveDecisionsLoader(repoId);
  const services = useRepoServices(repoId);
  const { data: repos } = useRepos();
  const repo = repos?.find((r) => r.id === repoId);
  const [busy, setBusy] = useState(false);

  const run = async (format: Format) => {
    setBusy(true);
    try {
      const decisions = await load();
      if (decisions.length === 0) {
        toast('Nothing to export yet', {
          description: 'Approve a decision or pattern and it can be exported.',
        });
        return;
      }
      const name = repo?.name ?? 'repository';
      const args = { repo: repo?.fullName ?? name, decisions, services };
      if (format === 'markdown') {
        downloadText(`${name}-decisions.md`, decisionsToMarkdown(args), 'text/markdown');
      } else {
        downloadText(`${name}-decisions.json`, decisionsToJson(args), 'application/json');
      }
      toast.success(
        `Exported ${decisions.length} active ${decisions.length === 1 ? 'rule' : 'rules'}`,
      );
    } catch (err) {
      toast.error('Couldn’t export', {
        description: err instanceof Error ? err.message : 'Request failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={busy}>
        <Button variant="ghost" size="sm" aria-label="Export active decisions and patterns">
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
          Export
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel>Active decisions and patterns</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => void run('markdown')}>
          <FileText />
          <span className="flex flex-col">
            <span className="text-foreground">Markdown</span>
            <span className="text-[11px] text-faint">AGENTS.md style, grouped by service</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void run('json')}>
          <Braces />
          <span className="flex flex-col">
            <span className="text-foreground">JSON</span>
            <span className="text-[11px] text-faint">Every field, for tooling</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
