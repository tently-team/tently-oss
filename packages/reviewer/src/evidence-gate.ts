/**
 * The mechanical evidence gate — a post-synthesis pass over `synthesize`'s
 * `Finding[]` that drops any finding whose cited quotes don't literally exist
 * in the reviewed code.
 *
 * `findingSchema.evidence.min(1)` (`@repo/core`) only guarantees a finding
 * *cites* something; a model can still hallucinate a plausible-looking quote
 * at a plausible-looking line. This gate is the mechanical check that closes
 * that gap: for each `evidence` entry, it reads a window of the actual file
 * around the cited line (via the injected `WorkspaceReader` — this module
 * stays pure-over-ports, like the rest of `@repo/reviewer`) and verifies the
 * quote occurs there with `quoteMatchesText` (`@repo/core`, whitespace-
 * tolerant literal substring match). It is mechanical, not semantic: it never
 * judges whether a quote is *relevant*, only whether it's real.
 *
 * Design decision: a finding survives if AT LEAST ONE cited quote verifies —
 * its evidence is narrowed to just the surviving entries (still schema-valid,
 * since `min(1)` only needs one). A finding is dropped only when EVERY quote
 * is fabricated or unlocatable, since at that point nothing grounds it in
 * real code at all.
 *
 * Scoping: this gate runs only in the orchestrated path (`orchestrate.ts`),
 * wired in right after `synthesize`. The single-loop `runReview` (`reviewer.ts`)
 * is untouched — it is the pinned path `bench`'s `replay:review` replays as-is.
 */
import type { Finding, FindingEvidence, WorkspaceReader } from '@repo/core';
import { findingSchema, quoteMatchesText } from '@repo/core';

/** Lines of slack read around a cited `startLine` — honors "at/near the line". */
export const DEFAULT_EVIDENCE_WINDOW = 25;

/** One evidence-gate event: a finding was dropped because every quote failed to verify. */
export interface EvidenceGateEvent {
  type: 'evidence_gate_failed';
}

export interface EvidenceGateResult {
  /** Input findings, in the same order, minus any dropped and with evidence narrowed to survivors. */
  findings: Finding[];
  /** One event per dropped finding, in drop order. */
  events: EvidenceGateEvent[];
}

export interface ApplyEvidenceGateDeps {
  workspace: WorkspaceReader;
  /** Lines of slack around the cited line to search. Defaults to `DEFAULT_EVIDENCE_WINDOW`. */
  window?: number;
}

/**
 * Verify one evidence entry against the workspace: read a window around its
 * cited line and check the quote occurs in it. Reads are defensive — a
 * throwing or empty read means the quote is unverifiable, which is treated
 * the same as a genuine mismatch, so one bad path never sinks the whole gate
 * (nor lets an unverifiable citation slide through).
 */
async function verifyEvidence(
  evidence: FindingEvidence,
  workspace: WorkspaceReader,
  window: number,
): Promise<boolean> {
  try {
    const startLine = Math.max(1, evidence.startLine - window);
    const endLine = evidence.startLine + window;
    const windowText = await workspace.readFile(evidence.path, { startLine, endLine });
    if (windowText.length === 0) return false;
    return quoteMatchesText(evidence.quote, windowText);
  } catch {
    return false;
  }
}

/**
 * Run the mechanical evidence gate over synthesized findings: for each
 * finding, keep only the evidence entries whose quote verifies against the
 * actual file content near its cited line; drop the finding entirely (and
 * emit an `evidence_gate_failed` event) when none survive. Finding order is
 * preserved among survivors.
 */
export async function applyEvidenceGate(
  findings: Finding[],
  deps: ApplyEvidenceGateDeps,
): Promise<EvidenceGateResult> {
  const window = deps.window ?? DEFAULT_EVIDENCE_WINDOW;
  const gated: Finding[] = [];
  const events: EvidenceGateEvent[] = [];

  for (const finding of findings) {
    const verifications = await Promise.all(
      finding.evidence.map((e) => verifyEvidence(e, deps.workspace, window)),
    );
    const survivingEvidence = finding.evidence.filter((_, i) => verifications[i]);

    if (survivingEvidence.length === 0) {
      events.push({ type: 'evidence_gate_failed' });
      continue;
    }

    // Re-validate: evidence.min(1) still holds since at least one entry survived.
    const narrowed = findingSchema.parse({ ...finding, evidence: survivingEvidence });
    gated.push(narrowed);
  }

  return { findings: gated, events };
}
