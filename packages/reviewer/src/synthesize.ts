/**
 * `synthesize` — the orchestrator's final stage: one judge-tier call that
 * turns a `ReviewPlan` plus every `EvidencePacket` (`@repo/core`) into the
 * `Finding[]` actually posted on the pull request.
 *
 * Reads only the plan and packets — never investigator trajectories or raw
 * tool output, which stay inside `investigate.ts`. The re-plan decision (one
 * supplementary round when a packet surfaces a concern) lives in the
 * orchestrator (`orchestrate.ts`), not here: `synthesize` is always a single
 * call over whatever packets it's given.
 */
import type {
  CallAttribution,
  EvidencePacket,
  Finding,
  FindingWire,
  ModelTier,
  ReviewPlan,
} from '@repo/core';
import { findingSchema, findingWireSchema } from '@repo/core';
import { generateObject } from 'ai';
import type { GetModel } from './reviewer.js';
import { DEFAULT_MODEL_MAX_RETRIES, wrapUntrusted } from './reviewer.js';

/**
 * Per-call output-token ceiling for the synthesis call. Same headroom
 * rationale as `plan.ts`'s `DEFAULT_PLAN_MAX_TOKENS`: the judge tier's
 * `reasoning: { medium }` spend is drawn from this same ceiling before the
 * findings array is emitted, and this call — unlike `plan`'s — has no safe
 * degrade path if it throws (an empty-findings fallback would look
 * indistinguishable from a genuinely clean review), so it's left to
 * propagate and trigger the job-level retry. Sized generous since input here
 * (the plan plus every evidence packet) is still small against the 200k
 * context window.
 */
export const DEFAULT_SYNTHESIZE_MAX_TOKENS = 16384;

export interface SynthesizeInput {
  plan: ReviewPlan;
  packets: EvidencePacket[];
  /** System prompt text. Source of truth is `prompts/synthesize-system.md`. */
  systemPrompt: string;
}

export interface SynthesizeDeps {
  getModel: GetModel;
  attribution?: CallAttribution;
  /** Model tier synthesis runs on. Defaults to `'judge'`. */
  tier?: ModelTier;
  maxTokens?: number;
}

/** Render the (fenced) prompt body: the plan plus every packet's verdict and evidence. */
function buildPrompt(input: SynthesizeInput): string {
  const parts: string[] = [];
  parts.push(`${input.plan.hypotheses.length} hypothesis(es) were investigated.`);

  const byId = new Map(input.packets.map((p) => [p.hypothesisId, p]));
  for (const h of input.plan.hypotheses) {
    const packet = byId.get(h.id);
    parts.push(
      [
        `## Hypothesis [${h.id}] (${h.category})`,
        `Statement: ${h.statement}`,
        `Kill criteria: ${h.killCriteria}`,
        h.materials.decisionIds.length > 0
          ? `Decision ids: ${h.materials.decisionIds.join(', ')}`
          : undefined,
        packet
          ? wrapUntrusted(
              [
                `Verdict: ${packet.verdict} (confidence ${packet.confidence})`,
                `Reasoning: ${packet.reasoning}`,
                packet.evidence.length > 0
                  ? `Evidence:\n${packet.evidence
                      .map((e) => `- ${e.path}:${e.startLine}: ${e.quote}`)
                      .join('\n')}`
                  : 'Evidence: (none)',
                packet.surfacedConcerns.length > 0
                  ? `Surfaced concerns: ${packet.surfacedConcerns.join('; ')}`
                  : undefined,
              ]
                .filter((line): line is string => Boolean(line))
                .join('\n'),
              `evidence packet for [${h.id}]`,
            )
          : 'No evidence packet was produced for this hypothesis (investigator failure).',
      ]
        .filter((line): line is string => Boolean(line))
        .join('\n'),
    );
  }
  return parts.join('\n\n');
}

/**
 * Synthesize findings: one judge-tier structured call over the plan and its
 * packets. Never sees the diff or raw tool output directly.
 */
export async function synthesize(input: SynthesizeInput, deps: SynthesizeDeps): Promise<Finding[]> {
  // Provider-safe wire schema for structured output (Anthropic rejects numeric
  // min/max and string `format` in `output_config.format.schema`); sanitize and
  // re-validate against the strict `findingSchema` in code below.
  const { object } = await generateObject({
    model: deps.getModel(deps.tier ?? 'judge', { ...deps.attribution, stage: 'synthesize' }),
    schema: findingWireSchema,
    output: 'array',
    system: input.systemPrompt,
    prompt: buildPrompt(input),
    maxOutputTokens: deps.maxTokens ?? DEFAULT_SYNTHESIZE_MAX_TOKENS,
    maxRetries: DEFAULT_MODEL_MAX_RETRIES,
  });
  // Clamp/sanitize the fields the strict schema bounds, then drop any finding
  // that still fails validation — a malformed one must not fail the whole review.
  const findings: Finding[] = [];
  for (const raw of object) {
    const parsed = findingSchema.safeParse(sanitizeFinding(raw));
    if (parsed.success) findings.push(parsed.data);
  }
  return findings;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Coerce a wire finding toward the strict schema's bounds before validation. */
function sanitizeFinding(raw: FindingWire): Record<string, unknown> {
  const toPositiveInt = (n: number | undefined): number | undefined =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(1, Math.trunc(n)) : undefined;
  return {
    category: raw.category,
    severity: raw.severity,
    confidence: Math.min(1, Math.max(0, raw.confidence)),
    title: raw.title.slice(0, 300),
    body: raw.body,
    location: {
      path: raw.location.path,
      line: toPositiveInt(raw.location.line),
      endLine: toPositiveInt(raw.location.endLine),
    },
    // Only keep a decisionId that is actually a uuid (the strict schema requires it).
    decisionId: raw.decisionId && UUID_RE.test(raw.decisionId) ? raw.decisionId : undefined,
    impactedSymbolUids: raw.impactedSymbolUids ?? [],
    // Drop any evidence entry missing a path/quote or lacking a usable line — the
    // mechanical evidence gate: `findingSchema`'s `evidence.min(1)` then rejects
    // (via the `safeParse` above) any finding left with zero valid entries.
    evidence: (raw.evidence ?? [])
      .filter((e) => e.path.length > 0 && e.quote.length > 0 && Number.isFinite(e.startLine))
      .map((e) => ({
        path: e.path,
        startLine: Math.max(1, Math.trunc(e.startLine)),
        quote: e.quote,
      })),
  };
}
