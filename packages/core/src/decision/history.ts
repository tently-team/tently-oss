import { z } from 'zod';
import type { Decision, UpdateDecisionInput } from './schema.js';

/**
 * What a decision's history (the `decision.edited` audit event, see
 * `audit/schema.ts`) records about an edit: which fields changed, and a compact
 * before → after for the ones a person scans for. Pure — the API builds it from
 * the stored row and the patch before writing the update.
 *
 * Deliberately small. The event is display-only, so the rationale is recorded
 * as "changed" with its lengths rather than as a diff, and paths/strings are
 * capped — an edit that pastes a long document must not write a long row.
 */

/** Longest string kept in a before/after value. */
const MAX_TEXT = 200;
/** Most paths kept per scope list. */
const MAX_PATHS = 10;

const clippedText = z.string().max(MAX_TEXT + 1);
const pathList = z.array(clippedText).max(MAX_PATHS);
const scopeSnapshot = z.object({
  includePaths: pathList,
  excludePaths: pathList,
  modules: pathList,
});

export const decisionEditedFieldSchema = z.enum([
  'title',
  'rationale',
  'enforcement',
  'scope',
  'exemplars',
]);
export type DecisionEditedField = z.infer<typeof decisionEditedFieldSchema>;

export const decisionEditAuditDataSchema = z.object({
  fields: z.array(decisionEditedFieldSchema).min(1),
  title: z.object({ from: clippedText, to: clippedText }).optional(),
  enforcement: z.object({ from: z.string(), to: z.string() }).optional(),
  rationale: z.object({ fromLength: z.number().int(), toLength: z.number().int() }).optional(),
  scope: z.object({ from: scopeSnapshot, to: scopeSnapshot }).optional(),
  exemplars: z.object({ from: z.number().int(), to: z.number().int() }).optional(),
});
export type DecisionEditAuditData = z.infer<typeof decisionEditAuditDataSchema>;

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

function clipPaths(paths: string[]): string[] {
  return paths.slice(0, MAX_PATHS).map(clip);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameExemplars(a: Decision['exemplars'], b: NonNullable<UpdateDecisionInput['exemplars']>) {
  return (
    a.length === b.length &&
    a.every((e, i) => e.path === b[i]?.path && e.symbol === b[i]?.symbol && e.note === b[i]?.note)
  );
}

/**
 * The `decision.edited` payload for applying `patch` to `before`, or `null`
 * when the patch changes none of the editable fields (status changes are their
 * own events — approved/rejected/archived/restored).
 */
export function decisionEditAuditData(
  before: Pick<Decision, 'title' | 'rationale' | 'enforcement' | 'scope' | 'exemplars'>,
  patch: UpdateDecisionInput,
): DecisionEditAuditData | null {
  const fields: DecisionEditedField[] = [];
  const data: Omit<DecisionEditAuditData, 'fields'> = {};

  if (patch.title !== undefined && patch.title !== before.title) {
    fields.push('title');
    data.title = { from: clip(before.title), to: clip(patch.title) };
  }
  if (patch.rationale !== undefined && patch.rationale !== before.rationale) {
    fields.push('rationale');
    data.rationale = { fromLength: before.rationale.length, toLength: patch.rationale.length };
  }
  if (patch.enforcement !== undefined && patch.enforcement !== before.enforcement) {
    fields.push('enforcement');
    data.enforcement = { from: before.enforcement, to: patch.enforcement };
  }
  if (patch.scope !== undefined) {
    const next = {
      includePaths: patch.scope.includePaths ?? [],
      excludePaths: patch.scope.excludePaths ?? [],
      modules: patch.scope.modules ?? [],
    };
    const changed =
      !sameList(before.scope.includePaths, next.includePaths) ||
      !sameList(before.scope.excludePaths, next.excludePaths) ||
      !sameList(before.scope.modules, next.modules);
    if (changed) {
      fields.push('scope');
      data.scope = {
        from: {
          includePaths: clipPaths(before.scope.includePaths),
          excludePaths: clipPaths(before.scope.excludePaths),
          modules: clipPaths(before.scope.modules),
        },
        to: {
          includePaths: clipPaths(next.includePaths),
          excludePaths: clipPaths(next.excludePaths),
          modules: clipPaths(next.modules),
        },
      };
    }
  }
  if (patch.exemplars !== undefined && !sameExemplars(before.exemplars, patch.exemplars)) {
    fields.push('exemplars');
    data.exemplars = { from: before.exemplars.length, to: patch.exemplars.length };
  }

  return fields.length === 0 ? null : { fields, ...data };
}
