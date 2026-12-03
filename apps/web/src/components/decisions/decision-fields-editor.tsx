'use client';

import { Segmented } from '@/components/settings/settings-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { IconTooltip } from '@/components/ui/tooltip';
import type { CreateDecisionInput } from '@/lib/api';
import { DECISIONS_PAGE, PATTERNS_PAGE, pageFor } from '@/lib/decisions';
import { ICONS } from '@/lib/icons';
import { isRepoWideScope, serviceKeyForPaths } from '@/lib/services';
import type { DecisionEnforcement, DecisionScope, Exemplar, RepoService } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ChevronRight, HelpCircle, Plus, X } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';

/**
 * The decision field set, reused by the manual-create dialog and each row of the
 * doc-import review modal; its scope half ({@link DecisionScopeFields}) is also
 * the detail sheet's scope editor. Controlled: it owns no decision state (the
 * parent decides how edits persist) — only the local "show advanced" toggle.
 *
 * New-user friendly: the four fields that matter (title, why, enforcement, where
 * it applies) are always visible; everything power users occasionally need
 * (confidence, path exclusions, modules, exemplars, provenance) is tucked behind
 * "Advanced options". Enforcement is a two-option choice that explains the
 * picked one, not a bare dropdown.
 */

const labelClass = 'block text-[13px] font-medium text-muted-foreground';

/** An empty decision to seed a fresh manual form. */
export function emptyDecisionInput(
  enforcement: DecisionEnforcement = 'ADVISORY',
): CreateDecisionInput {
  return {
    title: '',
    rationale: '',
    // Dashboard-authored decisions are flagged MANUAL (not shown/editable in the
    // form) so their origin is never confused with repo-mined ones.
    tier: 'MANUAL',
    // Defaults to the tab the dialog was opened from (Decisions → BLOCKING,
    // Patterns → ADVISORY) so the common case needs no toggle.
    enforcement,
    scope: { includePaths: [], excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [],
    signals: { confidence: 0.9 },
  };
}

/** Trim each entry and drop the blank ones an unused "Add path" row leaves. */
function cleanList(values: string[]): string[] {
  return values.map((v) => v.trim()).filter((v) => v !== '');
}

/** A scope as saved: trimmed paths, no blank rows. Pure — exported for tests. */
export function cleanScope(scope: DecisionScope): DecisionScope {
  return {
    includePaths: cleanList(scope.includePaths),
    excludePaths: cleanList(scope.excludePaths),
    modules: cleanList(scope.modules),
  };
}

/** Exemplars as saved: trimmed, a row without a path dropped. Pure — exported for tests. */
export function cleanExemplars(exemplars: Exemplar[]): Exemplar[] {
  return exemplars.flatMap((e) => {
    const path = e.path.trim();
    if (!path) return [];
    const symbol = e.symbol?.trim();
    const note = e.note?.trim();
    return [{ path, ...(symbol ? { symbol } : {}), ...(note ? { note } : {}) }];
  });
}

/** A create input as saved — trimmed title, cleaned scope and exemplars. */
export function cleanDecisionInput(input: CreateDecisionInput): CreateDecisionInput {
  return {
    ...input,
    title: input.title.trim(),
    scope: cleanScope(input.scope),
    exemplars: cleanExemplars(input.exemplars),
  };
}

/** A field label with an optional help icon (focusable, so keyboard users get it too). */
function FieldLabel({
  children,
  hint,
  htmlFor,
}: {
  children: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <label htmlFor={htmlFor} className={labelClass}>
        {children}
      </label>
      {hint ? (
        <IconTooltip label={hint}>
          <button
            type="button"
            className="rounded-sm text-faint transition-colors hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40"
            // The tooltip opens on focus too, and Radix ties it to the button.
            aria-label="More info"
          >
            <HelpCircle className="size-3.5" />
          </button>
        </IconTooltip>
      ) : null}
    </div>
  );
}

/** Editor for a list of short path/glob strings. */
function StringListField({
  label,
  hint,
  placeholder,
  values,
  onChange,
  addLabel = 'Add path',
}: {
  label: string;
  hint?: ReactNode;
  placeholder: string;
  values: string[];
  onChange: (next: string[]) => void;
  addLabel?: string;
}) {
  // "Add path" puts the cursor in the new row, so typing goes where it's expected.
  const focusNew = useRef(false);
  return (
    <div className="space-y-1.5">
      <FieldLabel hint={hint}>{label}</FieldLabel>
      <div className="space-y-1.5">
        {values.map((value, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: positional rows
          <div key={i} className="flex items-center gap-1.5">
            <Input
              ref={
                i === values.length - 1
                  ? (el) => {
                      if (el && focusNew.current) {
                        focusNew.current = false;
                        el.focus();
                      }
                    }
                  : undefined
              }
              value={value}
              placeholder={placeholder}
              aria-label={`${label} ${i + 1}`}
              onChange={(e) => onChange(values.map((v, j) => (j === i ? e.target.value : v)))}
              className="h-8 text-[13px]"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => onChange(values.filter((_, j) => j !== i))}
              aria-label={`Remove ${value || 'this row'}`}
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            focusNew.current = true;
            onChange([...values, '']);
          }}
        >
          <Plus className="size-3.5" /> {addLabel}
        </Button>
      </div>
    </div>
  );
}

/** No service owns this — the rule applies everywhere. Empty include paths. */
const REPO_WIDE_SERVICE = '__repo_wide__';
/** Scoped to paths, but narrower than (or outside) any detected service. */
const CUSTOM_SERVICE = '__custom__';

/**
 * Which option the picker shows. Uses the same containment rule the tree groups
 * by, not string equality — a hand-narrowed `apps/api/src/**` reads as the service
 * that owns it, so the picker and the tree can never disagree about where a
 * decision lives.
 */
export function currentServiceKey(includePaths: string[], services: RepoService[]): string {
  if (isRepoWideScope(includePaths)) return REPO_WIDE_SERVICE;
  return serviceKeyForPaths(includePaths, services) ?? CUSTOM_SERVICE;
}

/**
 * The enforcement choice — the one classification a decision carries, and the
 * control that moves it between the Decisions and Patterns pages, so the
 * picked option states its consequence. Pattern first: the safe default.
 */
export function EnforcementChoice({
  value,
  onChange,
}: {
  value: DecisionEnforcement;
  onChange: (value: DecisionEnforcement) => void;
}) {
  return (
    <Segmented
      label="Enforcement"
      value={value}
      onChange={onChange}
      disabled={false}
      options={[PATTERNS_PAGE, DECISIONS_PAGE].map((page) => ({
        value: page.enforcement,
        label: page.Noun,
        icon: page.enforcement === 'BLOCKING' ? ICONS.decisions : ICONS.patterns,
        describe: page.blurb,
      }))}
    />
  );
}

/**
 * Where a decision applies: the service picker (once the repo has detected
 * services), the include paths, and — behind "Advanced options" — exclusions,
 * modules and exemplars. `advancedLead`/`advancedTail` add fields the caller
 * owns to the advanced block (the create form's confidence and source).
 */
export function DecisionScopeFields({
  scope,
  exemplars,
  onChange,
  services,
  noun,
  idPrefix,
  advancedLead,
  advancedTail,
}: {
  scope: DecisionScope;
  exemplars: Exemplar[];
  onChange: (next: { scope: DecisionScope; exemplars: Exemplar[] }) => void;
  services: RepoService[];
  /** "decision" or "pattern" — for the help copy. */
  noun: string;
  idPrefix: string;
  advancedLead?: ReactNode;
  advancedTail?: ReactNode;
}) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const patchScope = (partial: Partial<DecisionScope>) =>
    onChange({ scope: { ...scope, ...partial }, exemplars });
  const setExemplars = (next: Exemplar[]) => onChange({ scope, exemplars: next });

  const selectedService = currentServiceKey(scope.includePaths, services);
  const pickService = (key: string) => {
    if (key === CUSTOM_SERVICE) return; // keep whatever paths are there
    if (key === REPO_WIDE_SERVICE) return patchScope({ includePaths: [] });
    const svc = services.find((s) => s.key === key);
    if (svc) patchScope({ includePaths: [...svc.globs] });
  };

  const updateExemplar = (i: number, partial: Partial<Exemplar>) =>
    setExemplars(exemplars.map((e, j) => (j === i ? { ...e, ...partial } : e)));
  const advancedId = `${idPrefix}-advanced`;

  return (
    <div className="space-y-4">
      {/* Service — sets the scope to a detected service's paths in one pick. Only
          shown once the repo has been indexed and has services. */}
      {services.length > 0 ? (
        <div className="space-y-1.5">
          <FieldLabel
            htmlFor={`${idPrefix}-service`}
            hint={`Which part of the repo this ${noun} governs. Picking a service fills the paths below; edit them for a narrower scope. Whole repository applies everywhere.`}
          >
            Service
          </FieldLabel>
          <Select
            id={`${idPrefix}-service`}
            value={selectedService}
            onChange={pickService}
            className="w-full"
            options={[
              { value: REPO_WIDE_SERVICE, label: 'Whole repository — applies to every path' },
              ...services.map((s) => ({
                value: s.key,
                label: s.label,
                ...(s.description ? { description: s.description } : {}),
              })),
              // Only shown when the paths are narrower than, or outside, every
              // service — never a choice the user makes, so it can't be picked into.
              ...(selectedService === CUSTOM_SERVICE
                ? [{ value: CUSTOM_SERVICE, label: 'Custom paths…' }]
                : []),
            ]}
          />
        </div>
      ) : null}

      {/* Applies to — the primary scope input */}
      <StringListField
        label="Applies to"
        hint={`Glob paths this ${noun} governs, e.g. apps/api/** or packages/*/src/**. Leave empty to apply across the whole repository.`}
        placeholder="apps/api/**"
        values={scope.includePaths}
        onChange={(includePaths) => patchScope({ includePaths })}
      />

      {/* Advanced — everything a new user can safely ignore */}
      <div className="pt-1">
        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          aria-expanded={showAdvanced}
          aria-controls={advancedId}
          className="flex items-center gap-1.5 rounded-sm text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40"
        >
          <ChevronRight
            className={cn('size-3.5 transition-transform', showAdvanced && 'rotate-90')}
          />
          Advanced options
        </button>

        {showAdvanced ? (
          <div id={advancedId} className="mt-3 space-y-4 border-l-2 border-border pl-4">
            {advancedLead}
            <StringListField
              label="Exclude paths"
              hint={`Ratified exceptions — paths the ${noun} explicitly does not govern.`}
              placeholder="apps/api/legacy/**"
              values={scope.excludePaths}
              onChange={(excludePaths) => patchScope({ excludePaths })}
            />
            <StringListField
              label="Modules"
              hint={`Optional module identifiers from the code graph the ${noun} governs.`}
              placeholder="module identifier"
              values={scope.modules}
              onChange={(modules) => patchScope({ modules })}
              addLabel="Add module"
            />

            {/* Exemplars */}
            <div className="space-y-1.5">
              <FieldLabel hint="Files that show the rule done right — surfaced in review comments as 'copy this shape'.">
                Exemplars
              </FieldLabel>
              <div className="space-y-2">
                {exemplars.map((ex, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: positional rows
                  <div key={i} className="space-y-1.5 rounded-md border border-border p-2">
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={ex.path}
                        placeholder="path/to/exemplar.ts"
                        aria-label={`Exemplar ${i + 1} path`}
                        onChange={(e) => updateExemplar(i, { path: e.target.value })}
                        className="h-8 text-[13px]"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setExemplars(exemplars.filter((_, j) => j !== i))}
                        aria-label="Remove exemplar"
                      >
                        <X className="size-3.5" />
                      </Button>
                    </div>
                    <Input
                      value={ex.symbol ?? ''}
                      placeholder="symbol (optional)"
                      aria-label={`Exemplar ${i + 1} symbol`}
                      onChange={(e) => updateExemplar(i, { symbol: e.target.value || undefined })}
                      className="h-8 text-[13px]"
                    />
                    <Input
                      value={ex.note ?? ''}
                      placeholder="what makes it a good example (optional)"
                      aria-label={`Exemplar ${i + 1} note`}
                      onChange={(e) => updateExemplar(i, { note: e.target.value || undefined })}
                      className="h-8 text-[13px]"
                    />
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setExemplars([...exemplars, { path: '' }])}
                >
                  <Plus className="size-3.5" /> Add exemplar
                </Button>
              </div>
            </div>
            {advancedTail}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function DecisionFieldsEditor({
  value,
  onChange,
  idPrefix = 'decision',
  services = [],
}: {
  value: CreateDecisionInput;
  onChange: (next: CreateDecisionInput) => void;
  /** Unique prefix so labels/inputs stay associated when several editors render. */
  idPrefix?: string;
  /** The repo's detected services — when present, a picker sets scope to one. */
  services?: RepoService[];
}) {
  const patch = (partial: Partial<CreateDecisionInput>) => onChange({ ...value, ...partial });
  const noun = pageFor(value.enforcement).noun;

  return (
    <div className="space-y-4">
      {/* Title */}
      <div className="space-y-1.5">
        <FieldLabel htmlFor={`${idPrefix}-title`}>
          Title <span className="text-critical">*</span>
        </FieldLabel>
        <Input
          id={`${idPrefix}-title`}
          value={value.title}
          maxLength={300}
          required
          placeholder="e.g. api/ must not import db/ directly"
          onChange={(e) => patch({ title: e.target.value })}
        />
      </div>

      {/* Rationale */}
      <div className="space-y-1.5">
        <FieldLabel
          htmlFor={`${idPrefix}-rationale`}
          hint={`The reasoning a reviewer should see when this ${noun} is cited. Optional but recommended.`}
        >
          Why this {noun}
        </FieldLabel>
        <Textarea
          id={`${idPrefix}-rationale`}
          value={value.rationale}
          placeholder="What this protects, and why it matters."
          onChange={(e) => patch({ rationale: e.target.value })}
        />
      </div>

      {/* Enforcement — a two-option choice that explains the picked one */}
      <div className="space-y-1.5">
        <FieldLabel hint="A decision can fail a pull request; a pattern only leaves a note. When unsure, choose pattern.">
          Enforcement
        </FieldLabel>
        <EnforcementChoice
          value={value.enforcement}
          onChange={(enforcement) => patch({ enforcement })}
        />
      </div>

      <DecisionScopeFields
        scope={value.scope}
        exemplars={value.exemplars}
        onChange={(next) => patch(next)}
        services={services}
        noun={noun}
        idPrefix={idPrefix}
        advancedLead={
          <div className="space-y-1.5">
            <FieldLabel
              htmlFor={`${idPrefix}-confidence`}
              hint={`How strongly to weight this ${noun} when retrieving decisions (0–1). Higher surfaces it first.`}
            >
              Confidence
            </FieldLabel>
            <Input
              id={`${idPrefix}-confidence`}
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={value.signals?.confidence ?? 0.9}
              onChange={(e) =>
                patch({
                  signals: {
                    ...value.signals,
                    // Clamp to [0,1]: browser max= doesn't stop a typed 1.5, which
                    // would 400 against createDecisionSchema's confidence.max(1).
                    confidence: Math.min(1, Math.max(0, Number(e.target.value))),
                  },
                })
              }
              className="w-28"
            />
          </div>
        }
        advancedTail={
          // Source — read-only receipt of where the rule came from (the imported
          // file). Not editable: the source is derived, not something the user
          // sets. Hidden entirely when there is none (e.g. a hand-authored rule).
          value.provenance.some((p) => p.ref || p.label) ? (
            <div className="space-y-1.5">
              <FieldLabel hint="Where this rule came from — the document it was extracted from.">
                Source
              </FieldLabel>
              <div className="flex flex-wrap gap-1.5">
                {value.provenance
                  .filter((p) => p.ref || p.label)
                  .map((p, i) => (
                    <span
                      // biome-ignore lint/suspicious/noArrayIndexKey: positional, read-only
                      key={i}
                      className="max-w-full truncate rounded-md border border-border bg-surface-2/40 px-2 py-1 text-[12px] text-muted-foreground"
                      title={p.ref ?? p.label}
                    >
                      {p.label ?? p.ref}
                    </span>
                  ))}
              </div>
            </div>
          ) : null
        }
      />
    </div>
  );
}
