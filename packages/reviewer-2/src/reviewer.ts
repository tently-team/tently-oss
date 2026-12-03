/**
 * AgenticReviewer — the orchestrator, a TypeScript mirror of the original Python reviewer's
 * `agentic/reviewer.py`. It assembles the tool set (search + report
 * always; impact zone and file-context when their ports are provided), runs the
 * `AgentLoop` (a Vercel AI SDK `generateText` tool loop), then applies the same
 * post-hoc precision filter the Python reviewer does: drop findings below
 * `minConfidence`, sort by confidence descending, and cap at `maxFindings`.
 *
 * Output is this package's Python-shaped `Finding[]` plus the loop metadata. A
 * host adapter maps those onto the system's finding type at the boundary.
 */

import type { LanguageModel } from 'ai';
import { AgentLoop, type AgentLoopResult } from './agent-loop.js';
import { classifyPath, packDiff, reviewPaths } from './diff-pack.js';
import type { Finding } from './models.js';
import type {
  CodeGraphPort,
  DecisionRankerPort,
  DecisionScore,
  DecisionSearchResult,
  DecisionStorePort,
  ImpactNode,
  ImpactZone,
  WorkspacePort,
} from './ports.js';
import { AGENTIC_SYSTEM, AGENTIC_USER_PREFIX, REVIEW_WRAP_UP, decisionCheck } from './prompts.js';
import { publicSymbols, removedNamesStillUsed, repoSupport } from './repo-facts.js';
import { ReviewContext } from './review-context.js';
import type { Tool } from './tools/base.js';
import { FindUsagesTool } from './tools/find-usages.js';
import { ImpactZoneTool } from './tools/impact-zone.js';
import { ReadFileContextTool } from './tools/read-file-context.js';
import { ReadSymbolTool } from './tools/read-symbol.js';
import { ReportFindingTool } from './tools/report-finding.js';
import { SearchDecisionsTool } from './tools/search-decisions.js';

/** Diff truncation budget handed to the agent — Python `MAX_DIFF_CHARS`. */
export const MAX_DIFF_CHARS = 20_000;
/** PR-description truncation budget — Python `_PR_DESCRIPTION_BUDGET`. */
export const MAX_PR_DESCRIPTION_CHARS = 4_000;
/** Default precision floor — Python `Config.min_confidence`. */
export const DEFAULT_MIN_CONFIDENCE = 0.6;
/** Default cap on reported findings — Python `Config.max_findings_per_pr`. */
export const DEFAULT_MAX_FINDINGS = 3;
/**
 * A REGRESSION the agent rates below this is posted as a "possible" regression:
 * worth a check, never an alarm. Measured on vite (Sonnet 5.5): real catches
 * came in at 0.2–0.45 as often as plausible-but-unconfirmed ones on clean
 * commits, so the line separates how loudly a finding is posted, not whether.
 */
export const CONFIRMED_REGRESSION_CONFIDENCE = 0.5;
/** A REGRESSION the agent itself rates below this is dropped. */
export const MIN_REGRESSION_CONFIDENCE = 0.2;
/** Possible regressions kept per review, after every confirmed one. */
export const MAX_POSSIBLE_FINDINGS = 1;

/** The injected ports and knobs the reviewer runs over. */
export interface AgenticReviewerDeps {
  /** Injected AI SDK model driving the loop (cost/telemetry middleware applied by the host). */
  model: LanguageModel;
  /** Decision store — always present (the reviewer is decision-store-first). */
  store: DecisionStorePort;
  /** Optional code graph; when present, `query_impact_zone` is offered. */
  graph?: CodeGraphPort;
  /** Optional workspace; when present, `read_file_context` is offered. */
  workspace?: WorkspacePort;
  /**
   * Optional decision ranker; when present it scores the whole store (or an
   * embedding shortlist when the store can't list) and picks the decisions the
   * agent is shown. Without it the closest decisions by embedding are shown.
   */
  decisionRanker?: DecisionRankerPort;
  /**
   * Precision floor for DRIFT findings; those below it are dropped. REGRESSION
   * findings are admitted by report_finding's evidence check instead. Default
   * {@link DEFAULT_MIN_CONFIDENCE}.
   */
  minConfidence?: number;
  /** Cap on findings kept after filtering. Default {@link DEFAULT_MAX_FINDINGS}. */
  maxFindings?: number;
  /** Hard turn cap for the loop. Default is the loop's own default (15). */
  maxIterations?: number;
  /** Per-call output-token ceiling passed to the loop. */
  maxOutputTokens?: number;
  /** Retries per model call passed to the loop. */
  maxRetries?: number;
}

/** Diff truncation budget for a manual reviewer instruction. */
export const MAX_INSTRUCTION_CHARS = 2_000;

/** What the agent reviews. */
export interface ReviewRequest {
  /** Optional PR title (author's stated intent). */
  prTitle?: string;
  /** Optional PR description/body (author's stated intent). */
  prDescription?: string;
  /**
   * Optional free-text steering from a human who triggered the review by hand
   * (a `@tently review <instruction>` mention) — e.g. "focus on the migrations".
   * Surfaced to the agent as an explicit reviewer request to prioritize, without
   * overriding its finding-emitting contract.
   */
  instruction?: string;
}

/** The outcome of a review: the kept findings plus the loop's metrics. */
export interface ReviewOutcome {
  findings: Finding[];
  loop: AgentLoopResult;
}

export class AgenticReviewer {
  constructor(private readonly deps: AgenticReviewerDeps) {}

  /**
   * Review a unified diff for design-intent regressions. Returns the findings
   * that survive the precision filter, each numbered 1-based, plus loop metrics.
   */
  async review(diff: string, request: ReviewRequest = {}): Promise<ReviewOutcome> {
    const paths = reviewPaths(diff);
    const context = new ReviewContext(diff);
    const reportTool = new ReportFindingTool({ diff, context });
    // A store that can list its decisions and holds none has nothing to check for
    // drift, so the agent is not offered a search that can only come back empty.
    const { store } = this.deps;
    const storeEmpty = store.listAll
      ? await store.listAll({ limit: 1 }).then(
          (rows) => rows.length === 0,
          () => false,
        )
      : false;
    const tools: Tool[] = storeEmpty ? [reportTool] : [new SearchDecisionsTool(store), reportTool];
    const { graph, workspace } = this.deps;
    if (graph) tools.push(new ImpactZoneTool(graph, context));
    if (workspace) {
      tools.push(new ReadSymbolTool(workspace, context, graph));
      tools.push(new ReadFileContextTool(workspace, context));
      if (workspace.grep) tools.push(new FindUsagesTool(workspace, context));
    }

    const [changedCode, { decisions, scores }] = await Promise.all([
      this.changedCode(paths),
      this.decisionsToCheck(diff, request),
    ]);
    const loop = new AgentLoop({
      model: this.deps.model,
      tools,
      system: AGENTIC_SYSTEM,
      maxIterations: this.deps.maxIterations,
      maxOutputTokens: this.deps.maxOutputTokens,
      maxRetries: this.deps.maxRetries,
      wrapUp: REVIEW_WRAP_UP,
      // Shown decisions get a second, explicit verdict once the review has its
      // evidence; without any there is nothing to re-check.
      ...(decisions.length > 0 ? { beforeFinish: decisionCheck(decisions) } : {}),
    });
    if (changedCode) context.addZone(changedCode, true);
    const facts = await this.repoFacts(diff, paths, changedCode);
    if (facts.removedNames) context.addCode(facts.removedNames);
    const loopResult = await loop.run(
      buildUserMessage(diff, request, changedCode, decisions, { storeEmpty, ...facts }),
    );

    const minConfidence = this.deps.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
    const maxFindings = this.deps.maxFindings ?? DEFAULT_MAX_FINDINGS;
    // A REGRESSION is admitted by its evidence, which report_finding already
    // checked (concrete input, old and new behaviour, a quote from the diff, the
    // named code read); the model's own confidence orders it and sets how loudly
    // it is posted: below CONFIRMED it is a "possible" regression, below MIN it is
    // dropped. DRIFT keeps the floor.
    // Collapse duplicate reports of the same issue: a conservative agent
    // sometimes calls report_finding twice for one contradiction. Two findings
    // are "the same" when they cite the same decision and quote the same diff.
    // Dedup after sorting by confidence so the highest-confidence copy survives.
    const seen = new Set<string>();
    let possible = 0;
    const findings = reportTool.findings
      .filter(
        (f) =>
          (f.category === 'REGRESSION' && f.confidence >= MIN_REGRESSION_CONFIDENCE) ||
          (f.category === 'DRIFT' && f.confidence >= minConfidence) ||
          // A second, independent signal: the ranker rated the cited decision as
          // likely contradicted. The agent still had to find and report it.
          (f.decisionId !== undefined &&
            (scores.get(f.decisionId)?.contradicts ?? 0) >= FLAG_CONTRADICTS),
      )
      .sort((a, b) => b.confidence - a.confidence)
      .filter((f) => {
        const subject = f.decisionId ?? f.impactedSymbols.slice().sort().join(',');
        const key = `${f.category}::${subject}::${f.quotedDiff.trim().replace(/\s+/g, ' ')}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((f) =>
        f.category === 'REGRESSION' && f.confidence < CONFIRMED_REGRESSION_CONFIDENCE
          ? { ...f, possible: true }
          : f,
      )
      // Sorted by confidence, so every confirmed finding comes before a possible one.
      .filter((f) => !f.possible || ++possible <= MAX_POSSIBLE_FINDINGS)
      .slice(0, maxFindings)
      .map((f, i) => ({ ...f, findingNumber: i + 1 }));

    return { findings, loop: loopResult };
  }

  /**
   * The decisions the agent is shown up front, so the drift check never depends
   * on the agent choosing to search. With a ranker: score the whole store (or a
   * wide embedding shortlist), show the most relevant few plus any it rates as
   * likely contradicted. Without one, or when it fails: the closest decisions by
   * embedding. Best-effort: a store failure shows none.
   */
  private async decisionsToCheck(
    diff: string,
    request: ReviewRequest,
  ): Promise<{ decisions: DecisionSearchResult[]; scores: Map<string, DecisionScore> }> {
    const { store, decisionRanker } = this.deps;
    const query =
      [request.prTitle ?? '', ...diffPaths(diff)].join('\n').trim() || diff.slice(0, 2000);
    const nearest = async () => ({
      decisions: await store.searchSimilar(query, { k: MAX_SHOWN_DECISIONS }).catch(() => []),
      scores: new Map<string, DecisionScore>(),
    });
    if (!decisionRanker) return nearest();
    try {
      const pool = store.listAll
        ? await store.listAll({ limit: MAX_RANKED_DECISIONS })
        : await store.searchSimilar(query, { k: RANKER_SHORTLIST });
      if (pool.length === 0) return { decisions: [], scores: new Map() };
      const scores = await decisionRanker.score({
        prTitle: request.prTitle,
        prDescription: request.prDescription,
        diff,
        decisions: pool,
      });
      const score = (d: DecisionSearchResult) =>
        scores.get(d.id) ?? { relevance: 0, contradicts: 0 };
      const byRelevance = [...pool].sort((a, b) => score(b).relevance - score(a).relevance);
      const shown = byRelevance.slice(0, MAX_SHOWN_DECISIONS);
      for (const d of byRelevance.slice(MAX_SHOWN_DECISIONS)) {
        if (score(d).contradicts >= FLAG_CONTRADICTS) shown.push(d);
      }
      return { decisions: shown, scores };
    } catch {
      return nearest();
    }
  }

  /**
   * Facts the harness reads from the checkout before the agent starts: removed
   * names the code still uses, the public surface among the changed symbols, and
   * what the repo's manifests say it supports. Best-effort: no workspace, or a
   * failing read, leaves a fact out.
   */
  private async repoFacts(
    diff: string,
    paths: string[],
    changedCode: ImpactZone | undefined,
  ): Promise<RepoFacts> {
    const { workspace } = this.deps;
    if (!workspace) return {};
    const [removedNames, publicSet, support] = await Promise.all([
      removedNamesStillUsed(diff, workspace).catch(() => undefined),
      publicSymbols(changedCode, workspace).catch(() => new Set<string>()),
      repoSupport(paths, workspace).catch(() => undefined),
    ]);
    return {
      ...(removedNames ? { removedNames } : {}),
      ...(publicSet.size > 0 ? { publicSymbols: publicSet } : {}),
      ...(support ? { support } : {}),
    };
  }

  /**
   * The diff's changed symbols and their callers, from the code graph, so the
   * agent starts from a list to work through rather than deciding whether to
   * look. Best-effort: no graph, no code paths, or a failing query → undefined,
   * and the agent still has `query_impact_zone`.
   */
  private async changedCode(paths: string[]): Promise<ImpactZone | undefined> {
    if (!this.deps.graph || paths.length === 0) return undefined;
    try {
      const zone = await this.deps.graph.impactZone(paths, 1);
      return zone.changed.length > 0 ? zone : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Post-image paths of a unified diff, in order (`diff --git a/x b/y` → `y`). */
export function diffPaths(diff: string): string[] {
  const out: string[] = [];
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    if (m[2]) out.push(m[2]);
  }
  return out;
}

/** The decisions section when the repository has recorded none. */
export const NO_DECISIONS =
  '## DECISIONS\nThis repository has no recorded decisions yet, so there is nothing to check ' +
  'for drift in this review.';

/** Decisions shown up front by relevance (plus any rated likely contradicted). */
export const MAX_SHOWN_DECISIONS = 5;
/**
 * A decision rated at least this likely contradicted is shown even outside the top
 * few, and a DRIFT finding citing it is kept below the confidence floor.
 */
export const FLAG_CONTRADICTS = 0.5;
/** Most decisions a ranker scores per review when the store can list them all. */
export const MAX_RANKED_DECISIONS = 300;
/** Embedding shortlist a ranker scores when the store cannot list every decision. */
export const RANKER_SHORTLIST = 30;
/** Characters of each decision's text shown in the decisions section. */
const DECISION_BODY_CHARS = 600;

/** The decisions section of the user turn. */
export function renderDecisions(decisions: DecisionSearchResult[]): string {
  const lines = ['## DECISIONS THAT MAY GOVERN THIS CHANGE (from the decision store)'];
  for (const d of decisions) {
    const body = d.body.trim().replace(/\s+/g, ' ');
    const text =
      body.length > DECISION_BODY_CHARS ? `${body.slice(0, DECISION_BODY_CHARS)}…` : body;
    lines.push(`- \`${d.id}\` **${d.title}** (${d.tier})${text ? `: ${text}` : ''}`);
  }
  lines.push(
    'Check the diff against each decision above. A diff that does what a decision forbids, ' +
      'or stops doing what it requires, is a DRIFT finding citing its id; a decision the ' +
      'diff does not touch needs nothing. `search_decisions` finds others.',
  );
  return lines.join('\n');
}

/** Callers listed in the changed-code section; the rest are counted. */
export const MAX_LISTED_CALLERS = 25;

function nodeLabel(n: ImpactNode): string {
  return n.filePath ? `\`${n.name}\` (${n.filePath})` : `\`${n.name}\``;
}

/** Facts gathered from the checkout for the user turn (see `repo-facts.ts`). */
export interface RepoFacts {
  /** The removed-names-still-used section. */
  removedNames?: string;
  /** Changed symbols a published package exports, as `path::name`. */
  publicSymbols?: Set<string>;
  /** The what-this-repo-supports section. */
  support?: string;
}

/** The changed-code section of the user turn; `publicSet` marks exported public API. */
export function renderChangedCode(zone: ImpactZone, publicSet?: Set<string>): string {
  const lines = ['## CHANGED CODE (from the code graph)'];
  const changedLabel = (n: ImpactNode) =>
    publicSet?.has(`${n.filePath}::${n.name}`) ? `${nodeLabel(n)} [public]` : nodeLabel(n);
  lines.push(`Changed: ${zone.changed.map(changedLabel).join(', ')}`);
  if (zone.neighbors.length > 0) {
    // Production callers before tests: a test is a dependent, but rarely the one that breaks.
    const ordered = [...zone.neighbors].sort(
      (a, b) =>
        Number(classifyPath(a.filePath ?? '') === 'test') -
        Number(classifyPath(b.filePath ?? '') === 'test'),
    );
    const shown = ordered.slice(0, MAX_LISTED_CALLERS).map(nodeLabel).join(', ');
    const more = zone.neighbors.length - MAX_LISTED_CALLERS;
    lines.push(
      `Callers and dependents: ${shown}${more > 0 ? `, and ${more} more (query_impact_zone lists them)` : ''}`,
    );
  } else {
    lines.push('Callers and dependents: none found by the graph.');
  }
  lines.push(
    'Judge each changed symbol for a behaviour change, and read each caller to see how it ' +
      'uses what changed. The graph can miss callers, so a short or empty list is not proof ' +
      'that there are no others.',
  );
  if (publicSet && publicSet.size > 0) {
    lines.push(
      'Symbols marked [public] are exported by a published package, so code outside this ' +
        'repository calls them too: a change in what they accept, return, throw or do breaks ' +
        'those callers even though you cannot see them.',
    );
  }
  return lines.join('\n');
}

/** Clip `text` to `max` chars with an explicit marker — mirrors the Python budgets. */
function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max).trimEnd()}\n... [truncated]` : trimmed;
}

/**
 * Compose the user turn: the prefix, the changed code and its callers (when the
 * code graph supplied them), the decisions to check, the author's stated intent, a
 * manual reviewer request, and the truncated diff.
 */
export function buildUserMessage(
  diff: string,
  request: ReviewRequest = {},
  changedCode?: ImpactZone,
  decisions: DecisionSearchResult[] = [],
  options: { storeEmpty?: boolean } & RepoFacts = {},
): string {
  const sections: string[] = [AGENTIC_USER_PREFIX];
  if (changedCode) sections.push(renderChangedCode(changedCode, options.publicSymbols));
  if (options.removedNames) sections.push(options.removedNames);
  if (options.support) sections.push(options.support);
  if (decisions.length > 0) sections.push(renderDecisions(decisions));
  if (options.storeEmpty) sections.push(NO_DECISIONS);

  const { prTitle, prDescription, instruction } = request;
  if (prTitle || prDescription) {
    const intent: string[] = ["## AUTHOR'S STATED INTENT (current PR)"];
    if (prTitle) intent.push(`**Title:** ${prTitle}`);
    if (prDescription)
      intent.push(`**Description:**\n${clip(prDescription, MAX_PR_DESCRIPTION_CHARS)}`);
    intent.push(
      'This says what the author meant to change, and that change itself is intended. ' +
        'Effects it does not mention, on callers or on inputs the old code handled, are ' +
        'still yours to check, and a recorded decision it contradicts is still drift.',
    );
    sections.push(intent.join('\n'));
  }

  // A human triggered this review by hand and gave steering. Prioritize it, but
  // keep the same bar: it directs attention, it doesn't lower the evidence gate.
  const steer = instruction?.trim();
  if (steer) {
    sections.push(
      [
        '## REVIEWER REQUEST (manual trigger)',
        `A reviewer triggered this review and asked:\n> ${clip(steer, MAX_INSTRUCTION_CHARS)}`,
        'Prioritize what they asked for and address it. This scopes and focuses your review; ' +
          'it does not lower the bar for a finding, and it does not narrow what counts as ' +
          'one — report every contradiction you can back with a decision, every caller ' +
          'you confirmed the change breaks, and every behaviour change you showed in the ' +
          'changed code, with the same evidence as any other review.',
      ].join('\n'),
    );
  }

  sections.push(`## DIFF\n\n${packDiff(diff, MAX_DIFF_CHARS).text}`);
  return sections.join('\n\n');
}
