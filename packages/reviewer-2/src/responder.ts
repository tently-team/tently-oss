/**
 * Conversational responder — answers a maintainer's `@tently …` question on a PR.
 *
 * Scope is deliberately narrow (v1): it reasons over the repo's recorded
 * decisions (via {@link DecisionStorePort}) and the findings Tently already posted
 * on the PR — no repo checkout, so it's fast and cheap. A single model call
 * produces the markdown reply the worker posts as a PR comment.
 *
 * Pure but for the injected model + store; the host implements the port and wraps
 * the model with its cost/telemetry middleware.
 */
import { type LanguageModel, generateText } from 'ai';
import type { DecisionSearchResult, DecisionStorePort } from './ports.js';
import { RESPONDER_SYSTEM } from './prompts.js';

/** A finding Tently already posted on the PR, as context for a follow-up question. */
export interface PriorFinding {
  title: string;
  severity: string;
  category: string;
  /** One-line-ish summary of what the finding says. */
  summary: string;
}

/** What the maintainer asked, plus the findings already on the PR. */
export interface RespondRequest {
  /** The message addressed to the bot (the `@tently` token already stripped). */
  question: string;
  /** Findings Tently posted on this PR, most-relevant first. Optional. */
  priorFindings?: PriorFinding[];
}

export interface ResponderDeps {
  /** Injected AI SDK model (cost/telemetry middleware applied by the host). */
  model: LanguageModel;
  /** Decision store — the responder's only knowledge source beyond prior findings. */
  store: DecisionStorePort;
  /** How many decisions to pull as context. Default 6. */
  maxDecisions?: number;
  /** Per-call output-token ceiling. Default 1024. */
  maxOutputTokens?: number;
}

export interface ResponderResult {
  /** Markdown answer to post as a PR comment. */
  answer: string;
  /** The decisions surfaced as context (for logging/telemetry). */
  decisionsUsed: number;
}

const DEFAULT_MAX_DECISIONS = 6;
const DEFAULT_MAX_OUTPUT_TOKENS = 1_024;
const DECISION_BODY_BUDGET = 600;

/** Answer a PR question grounded in decisions + prior findings. */
export async function respondToMention(
  req: RespondRequest,
  deps: ResponderDeps,
): Promise<ResponderResult> {
  const decisions = await deps.store.searchSimilar(req.question, {
    k: deps.maxDecisions ?? DEFAULT_MAX_DECISIONS,
  });

  const { text } = await generateText({
    model: deps.model,
    system: RESPONDER_SYSTEM,
    prompt: buildResponderPrompt(req, decisions),
    maxOutputTokens: deps.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
  });

  return { answer: text.trim(), decisionsUsed: decisions.length };
}

/** Compose the responder user turn: the findings, the decisions, and the question. */
export function buildResponderPrompt(
  req: RespondRequest,
  decisions: DecisionSearchResult[],
): string {
  const sections: string[] = [];

  const findings = req.priorFindings ?? [];
  if (findings.length > 0) {
    const lines = findings.map(
      (f, i) => `${i + 1}. [${f.category}/${f.severity}] ${f.title}\n   ${f.summary.trim()}`,
    );
    sections.push(`## FINDINGS TENTLY POSTED ON THIS PR\n${lines.join('\n')}`);
  } else {
    sections.push('## FINDINGS TENTLY POSTED ON THIS PR\n(none)');
  }

  if (decisions.length > 0) {
    const lines = decisions.map(
      (d, i) => `${i + 1}. **${d.title}** (${d.tier})\n   ${clip(d.body, DECISION_BODY_BUDGET)}`,
    );
    sections.push(`## RELEVANT RECORDED DECISIONS\n${lines.join('\n')}`);
  } else {
    sections.push('## RELEVANT RECORDED DECISIONS\n(no matching decision found)');
  }

  sections.push(`## MAINTAINER'S COMMENT\n${req.question.trim()}`);
  sections.push(
    'Answer the maintainer, grounded only in the findings and decisions above. If ' +
      'answering would require reading source you do not have, say so and suggest a review.',
  );
  return sections.join('\n\n');
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max).trimEnd()}…` : trimmed;
}
