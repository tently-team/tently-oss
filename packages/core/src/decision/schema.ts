import { z } from 'zod';

/**
 * The canonical Decision schema — the product's core domain object.
 *
 * zod-first: this one definition validates API input, generates the OpenAPI
 * spec, and (via z.infer) types the DB layer. A Decision is a ratified statement
 * about how a codebase should be built ("api/ never imports db/ directly"),
 * carrying its scope, provenance, lineage, and live signal strength.
 *
 * Keep this file pure data/shape — no I/O, no DB concerns. The DB layer maps its
 * rows onto `Decision`; it does not redefine the type.
 */

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

/**
 * How a decision entered the store, in descending order of evidentiary weight.
 * - EXPLICIT: written down by a human in the repo (ADR, rules file, ratified inference).
 * - MANUAL: added by a human in the dashboard — authored by hand or imported from an
 *   uploaded document. Distinguished from EXPLICIT (repo-sourced) and MINED (repo history)
 *   so the origin of a dashboard-added rule is never confused with a repo-derived one.
 * - MINED: extracted from history (PR threads, reverts) with provenance.
 * - PROPOSED: inferred or session-harvested, awaiting ratification.
 */
export const decisionTierSchema = z.enum(['EXPLICIT', 'MANUAL', 'MINED', 'PROPOSED']);
export type DecisionTier = z.infer<typeof decisionTierSchema>;

/**
 * Lifecycle state.
 * - ACTIVE: enforced at the gate.
 * - PROPOSED: candidate, not yet enforced (mirrors the PROPOSED tier's default).
 * - SUPERSEDED: replaced by a newer decision; kept for lineage/audit.
 * - REJECTED: explicitly declined during ratification.
 * - ARCHIVED: retired without a successor.
 */
export const decisionStatusSchema = z.enum([
  'ACTIVE',
  'PROPOSED',
  'SUPERSEDED',
  'REJECTED',
  'ARCHIVED',
]);
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

/**
 * What violating this decision actually costs — the one axis that classifies a
 * decision, and the one that governs how hard the review gate may push.
 *
 * - `BLOCKING`: violating it breaks something — an architectural one-way door, a
 *   tenancy/security invariant, a contract between modules. May produce findings
 *   at any severity.
 * - `ADVISORY`: violating it makes the code worse, but nothing breaks — style,
 *   size limits, preferred idioms. Severity is capped (see
 *   {@link clampSeverityForEnforcement}) so "this file is 305 lines, the rule says
 *   300" can never surface as a HIGH finding.
 *
 * ## Why this replaced `kind`
 *
 * Decisions used to also carry a `kind` taxonomy (`BOUNDARY`/`PATTERN`/`NAMING`/
 * `PROCESS`/`OTHER`), meant to route a rule to a compilable check. It was removed:
 * nothing in the codebase ever branched on it, and it did not predict consequence.
 * Measured over two indexed repos, three of four `BOUNDARY` decisions were product
 * descriptions that break nothing, while genuinely breaking rules ("LLM tool-use
 * must use native tool_use, never a wrapper framework", "MCP `isError` responses
 * must be checked, not parsed as data") were all tagged `PATTERN` — and `NAMING`
 * was picked ~1% of the time for rules that landed under `PATTERN` just as often.
 * A four-way guess nobody read cost the miner a required field on every candidate.
 *
 * Enforcement is asked as its own question instead — *if someone violates this,
 * does something break, or is the code just worse?* — which a model answers far
 * more reliably than "BOUNDARY or PATTERN?". If check compilation ever lands, it
 * should decide compilability from the rule itself rather than from a label
 * guessed months earlier at mining time.
 *
 * Defaults to `ADVISORY` everywhere (schema, DB column, backfill). The failure
 * mode of guessing wrong is then a real rule under-enforced — quiet, and fixed in
 * curation — rather than a PR blocked over line count, which is loud and costs
 * trust.
 */
export const decisionEnforcementSchema = z.enum(['BLOCKING', 'ADVISORY']);
export type DecisionEnforcement = z.infer<typeof decisionEnforcementSchema>;

// ---------------------------------------------------------------------------
// Sub-objects
// ---------------------------------------------------------------------------

/**
 * Where a decision applies. Scope is path-based (globs) plus optional module
 * identifiers; exclusions carve out ratified exceptions ("these 3 files are
 * allowed to deviate").
 */
export const decisionScopeSchema = z.object({
  /** Glob patterns the decision governs, e.g. `apps/api/**` or `packages/<pkg>/src/**`. */
  includePaths: z.array(z.string()).default([]),
  /** Glob patterns explicitly exempt from the decision (ratified exceptions). */
  excludePaths: z.array(z.string()).default([]),
  /** Optional module identifiers (from the code graph) the decision governs. */
  modules: z.array(z.string()).default([]),
});
export type DecisionScope = z.infer<typeof decisionScopeSchema>;

/**
 * A concrete file (or file+symbol) that exemplifies the decision — "copy the
 * shape of repositories/user_repo.py". Injected into MCP bundles and review
 * comments so guidance is showable, not just stateable.
 */
export const exemplarSchema = z.object({
  path: z.string(),
  /** Optional symbol / line anchor within the file. */
  symbol: z.string().optional(),
  /** One-line note on what makes this a good example. */
  note: z.string().optional(),
});
export type Exemplar = z.infer<typeof exemplarSchema>;

/** The kind of external artifact a provenance link points at. */
export const provenanceKindSchema = z.enum([
  'ADR',
  'PR',
  'COMMIT',
  'ISSUE',
  'RULES_FILE', // CLAUDE.md, .cursorrules, etc.
  'DOC',
  'SESSION', // harvested from an agent session transcript
  'INFERENCE', // statistical inference over HEAD
  'OTHER',
]);
export type ProvenanceKind = z.infer<typeof provenanceKindSchema>;

/**
 * A link to the evidence a decision rests on — the receipt. `statistic` carries
 * inference receipts like "412/412 call sites go through repositories".
 */
export const provenanceLinkSchema = z.object({
  kind: provenanceKindSchema,
  /** URL or repo-relative path to the source artifact, when addressable. */
  ref: z.string().optional(),
  /** Human-readable label, e.g. "ADR-014: Repository pattern". */
  label: z.string().optional(),
  /** Statistical receipt for inferred decisions. */
  statistic: z
    .object({
      conforming: z.number().int().nonnegative(),
      total: z.number().int().positive(),
      note: z.string().optional(),
    })
    .optional(),
});
export type ProvenanceLink = z.infer<typeof provenanceLinkSchema>;

/**
 * Signal strengths that drive retrieval ranking and the review confidence gate.
 * All normalized to [0,1] except half-life (in days).
 *
 * There is no `liveness` ("fraction of governed sites that currently comply").
 * It was declared here but never computed — no code path ever wrote a value, so
 * it read `null` for every decision in every environment while the dashboard
 * rendered it as a permanently empty gauge. Signals are load-bearing (they rank
 * retrieval); a field that is structurally always null is not a signal, it is a
 * promise. Reintroduce it with the scan that populates it, not before.
 */
export const decisionSignalsSchema = z.object({
  /** How sure we are the decision is real and correctly scoped. */
  confidence: z.number().min(0).max(1).default(0.5),
  /** Times the decision has been reinforced (upheld) since ingest. */
  reinforcement: z.number().int().nonnegative().default(0),
  /** Recency decay half-life in days; older evidence weighs less. */
  halfLifeDays: z.number().positive().default(180),
  /**
   * Fraction of findings from this decision that reviewers accepted. Written by
   * `recordFeedback` when a reviewer reacts to a citing finding (PR thumbs or the
   * dashboard), so unlike liveness this one is real — it stays null only until
   * the decision's first piece of feedback.
   */
  acceptRate: z.number().min(0).max(1).nullable().default(null),
});
export type DecisionSignals = z.infer<typeof decisionSignalsSchema>;

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/**
 * The full Decision as stored and returned. `id`, `orgId`, `repoId`, and
 * timestamps are server-assigned. `lineage` links superseded ancestors so the
 * audit trail and the benchmark's ground truth are preserved across changes.
 */
export const decisionSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  repoId: z.string().uuid(),

  /** Short imperative statement, e.g. "api/ must not import db/ directly". */
  title: z.string().min(1).max(300),
  /** Fuller rationale — the *why*. */
  rationale: z.string().default(''),

  tier: decisionTierSchema,
  status: decisionStatusSchema,
  /** What a violation costs; caps review severity. Defaults to `ADVISORY`. */
  enforcement: decisionEnforcementSchema.default('ADVISORY'),

  scope: decisionScopeSchema,
  exemplars: z.array(exemplarSchema).default([]),
  provenance: z.array(provenanceLinkSchema).default([]),
  signals: decisionSignalsSchema,

  /** Monotonic version; bumped on each supersede. Starts at 1. */
  version: z.number().int().positive().default(1),
  /** The decision this one superseded, if any (lineage back-pointer). */
  supersedesId: z.string().uuid().nullable().default(null),
  /** The decision that superseded this one, if any (lineage forward-pointer). */
  supersededById: z.string().uuid().nullable().default(null),

  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Decision = z.infer<typeof decisionSchema>;

// ---------------------------------------------------------------------------
// Input variants (API surface)
// ---------------------------------------------------------------------------

/**
 * Fields a client may set when creating a decision. Server-assigned fields
 * (id, org/repo, version, lineage, timestamps) are omitted; signals and status
 * default appropriately for the tier.
 */
export const createDecisionSchema = z.object({
  title: z.string().min(1).max(300),
  rationale: z.string().default(''),
  tier: decisionTierSchema,
  status: decisionStatusSchema.optional(),
  enforcement: decisionEnforcementSchema.default('ADVISORY'),
  scope: decisionScopeSchema.default({ includePaths: [], excludePaths: [], modules: [] }),
  exemplars: z.array(exemplarSchema).default([]),
  provenance: z.array(provenanceLinkSchema).default([]),
  signals: decisionSignalsSchema.partial().optional(),
});
export type CreateDecisionInput = z.infer<typeof createDecisionSchema>;

/** Fields a client may patch. All optional; lineage/version are never client-set. */
export const updateDecisionSchema = createDecisionSchema.partial().extend({
  // status can move within the allowed lifecycle via update; supersede is a
  // separate, lineage-aware endpoint.
});
export type UpdateDecisionInput = z.infer<typeof updateDecisionSchema>;
