'use client';

import { GhAvatar } from '@/components/gh-avatar';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import type { DecisionHistoryEvent } from '@/lib/api';
import { pageFor } from '@/lib/decisions';
import { useDecisionHistory } from '@/lib/queries/decisions';
import { useDataMode } from '@/lib/queries/mode';
import type { Decision, DecisionEnforcement } from '@/lib/types';
import { Bot } from 'lucide-react';

/**
 * A decision's history as a timeline — who did what, and when — from the
 * workspace audit log (`decision.*` events). Newest first. Each event's `data`
 * is display-only and read defensively: an older event may lack a key.
 */

const FIELD_WORDS: Record<string, string> = {
  title: 'title',
  rationale: 'rationale',
  enforcement: 'enforcement',
  scope: 'scope',
  exemplars: 'exemplars',
};

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** "title and scope", "title, rationale and scope". */
function listWords(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

const isEnforcement = (v: string | null): v is DecisionEnforcement =>
  v === 'BLOCKING' || v === 'ADVISORY';

/**
 * What one event says, as a verb phrase after the actor ("approved it") plus
 * an optional detail line. Pure — exported for tests.
 */
export function describeHistoryEvent(event: Pick<DecisionHistoryEvent, 'action' | 'data'>): {
  summary: string;
  detail: string | null;
} {
  const data = event.data ?? {};
  switch (event.action) {
    case 'decision.created': {
      const tier = str(data.tier);
      if (tier === 'MINED')
        return { summary: 'mined it from the repository’s history', detail: null };
      if (tier === 'PROPOSED') return { summary: 'proposed it', detail: null };
      if (tier === 'EXPLICIT') return { summary: 'added it from the repository', detail: null };
      return { summary: 'added it', detail: null };
    }
    case 'decision.imported':
      return { summary: 'imported it from a document', detail: null };
    case 'decision.approved':
      return { summary: 'approved it', detail: null };
    case 'decision.rejected':
      return { summary: 'rejected it', detail: null };
    case 'decision.archived':
      return { summary: 'archived it', detail: null };
    case 'decision.restored':
      return {
        summary: str(data.to) === 'PROPOSED' ? 'restored it to the review queue' : 'restored it',
        detail: null,
      };
    case 'decision.deleted':
      return { summary: 'deleted it', detail: null };
    case 'decision.edited': {
      const fields = Array.isArray(data.fields)
        ? data.fields.filter((f): f is string => typeof f === 'string')
        : [];
      const words = fields.map((f) => FIELD_WORDS[f] ?? f);
      const details: string[] = [];
      const title = obj(data.title);
      if (title && str(title.from) !== null && str(title.to) !== null) {
        details.push(`Title: “${str(title.from)}” → “${str(title.to)}”`);
      }
      const enforcement = obj(data.enforcement);
      const to = str(enforcement?.to ?? null);
      if (isEnforcement(to)) details.push(`Now a ${pageFor(to).noun}`);
      const scope = obj(data.scope);
      const scopeTo = obj(scope?.to);
      if (scopeTo && Array.isArray(scopeTo.includePaths)) {
        const paths = scopeTo.includePaths.filter((p): p is string => typeof p === 'string');
        details.push(
          paths.length === 0 ? 'Applies to the whole repository' : `Applies to ${paths.join(', ')}`,
        );
      }
      return {
        summary: words.length > 0 ? `edited the ${listWords(words)}` : 'edited it',
        detail: details.length > 0 ? details.join(' · ') : null,
      };
    }
    default:
      return { summary: event.action.replace(/^decision\./, '').replace(/_/g, ' '), detail: null };
  }
}

export function DecisionHistory({ decision }: { decision: Decision }) {
  const mode = useDataMode();
  const history = useDecisionHistory(decision);

  if (history.isLoading) {
    return <p className="text-[13px] text-faint">Loading history…</p>;
  }
  if (history.isError) {
    return <p className="text-[13px] text-faint">Couldn’t load the history.</p>;
  }
  if (history.events.length === 0) {
    // Decisions older than the audit log have no events yet.
    return (
      <p className="text-[13px] text-muted-foreground">
        No recorded changes yet. Approvals, edits and archiving show up here.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <ol className="relative space-y-3 border-l border-border pl-4">
        {history.events.map((event) => {
          const { summary, detail } = describeHistoryEvent(event);
          return (
            <li key={event.id} className="relative text-[13px]">
              <span
                aria-hidden
                className="absolute -left-[22px] top-0.5 flex size-3 items-center justify-center rounded-full border border-border bg-overlay"
              />
              <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground">
                {event.actor ? (
                  <>
                    <GhAvatar login={event.actor.login} hotlink={mode === 'live'} size={16} />
                    <span className="font-medium text-foreground">{event.actor.login}</span>
                  </>
                ) : (
                  <>
                    <Bot className="size-3.5 text-faint" aria-hidden />
                    <span className="font-medium text-foreground">Tently</span>
                  </>
                )}
                <span>{summary}</span>
                <span aria-hidden>·</span>
                <RelativeTime iso={event.createdAt} className="text-faint" />
              </p>
              {detail ? <p className="mt-0.5 break-words text-xs text-faint">{detail}</p> : null}
            </li>
          );
        })}
      </ol>
      {history.hasMore ? (
        <Button variant="ghost" size="sm" onClick={history.loadMore}>
          Show older
        </Button>
      ) : null}
    </div>
  );
}
