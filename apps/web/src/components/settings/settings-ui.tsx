'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { IconConcept } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { Check, type LucideIcon } from 'lucide-react';
import { type ReactNode, useId } from 'react';

/**
 * The building blocks every settings screen shares — a repository's settings,
 * the workspace's repository defaults, "settings for all repositories" — so a
 * setting looks and behaves the same wherever it's changed: titled cards of
 * rows, each row an icon (`lib/icons.ts`) and a name over its control, choices
 * as compact tiles that explain the one picked, on/off as a switch row, and one
 * save bar per form.
 */

/** A titled group of setting rows; `danger` for irreversible actions. */
export function SettingsCard({
  title,
  description,
  concept,
  tone = 'default',
  children,
}: {
  title: string;
  description?: ReactNode;
  concept?: IconConcept;
  tone?: 'default' | 'danger';
  children: ReactNode;
}) {
  const danger = tone === 'danger';
  return (
    <section
      className={cn(
        'rounded-xl border bg-surface',
        danger ? 'border-critical/40' : 'border-border',
      )}
    >
      <header
        className={cn(
          'rounded-t-xl border-b px-5 py-3',
          danger ? 'border-critical/40' : 'border-border bg-surface-2/40',
        )}
      >
        <h3
          className={cn(
            'flex items-center gap-2 text-[13px] font-semibold',
            danger ? 'text-critical' : 'text-foreground',
          )}
        >
          {concept ? (
            <ConceptIcon concept={concept} className={cn('size-4', danger && 'text-critical')} />
          ) : null}
          {title}
        </h3>
        {description ? (
          <p className="mt-0.5 text-[12px] text-muted-foreground">{description}</p>
        ) : null}
      </header>
      <div className="divide-y divide-border">{children}</div>
    </section>
  );
}

/** One setting: its icon and name (and a one-line hint), the control under it. */
export function SettingRow({
  concept,
  title,
  hint,
  children,
  className,
}: {
  concept: IconConcept;
  title: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('px-5 py-4', className)}>
      <p className="flex items-center gap-2 text-[13px] font-medium text-foreground">
        <ConceptIcon concept={concept} />
        {title}
      </p>
      {hint ? <p className="mt-0.5 pl-[22px] text-[12px] text-muted-foreground">{hint}</p> : null}
      <div className="mt-3">{children}</div>
    </div>
  );
}

/** A setting that is on or off: name and hint on the left, the switch on the right. */
export function SettingSwitchRow({
  concept,
  title,
  hint,
  checked,
  onChange,
  disabled,
  ariaLabel,
  className,
}: {
  concept: IconConcept;
  title: string;
  hint: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <div className={cn('flex items-start justify-between gap-6 px-5 py-4', className)}>
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-[13px] font-medium text-foreground">
          <ConceptIcon concept={concept} />
          {title}
        </p>
        <p className="mt-0.5 pl-[22px] text-[12px] text-muted-foreground">{hint}</p>
      </div>
      <Switch
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        aria-label={ariaLabel}
        className="mt-0.5"
      />
    </div>
  );
}

/** A read-only fact: its name on the left, its value on the right. */
export function SettingInfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-3">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right text-[13px]">{children}</dd>
    </div>
  );
}

/** The form's one save: whether there are unsaved changes, Discard, and Save. */
export function SaveBar({
  dirty,
  saving,
  canSave = true,
  onSave,
  onDiscard,
  saveLabel = 'Save changes',
}: {
  dirty: boolean;
  saving: boolean;
  /** False while the form is invalid. */
  canSave?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  saveLabel?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface px-5 py-3">
      <p
        className={cn(
          'flex items-center gap-1.5 text-[12px]',
          dirty ? 'text-drift' : 'text-muted-foreground',
        )}
      >
        {dirty ? (
          <span className="size-1.5 rounded-full bg-drift" />
        ) : (
          <Check className="size-3.5" />
        )}
        {dirty ? 'Unsaved changes' : 'All changes saved'}
      </p>
      <div className="flex items-center gap-2">
        {dirty ? (
          <Button variant="ghost" size="sm" disabled={saving} onClick={onDiscard}>
            Discard
          </Button>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          disabled={!dirty || !canSave || saving}
          onClick={onSave}
        >
          {saving ? 'Saving…' : saveLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * A radio group drawn as a row of compact tiles (stacked on narrow screens),
 * with the picked option explained in one line under it.
 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; icon: LucideIcon; describe: string }[];
  onChange: (value: T) => void;
  disabled: boolean;
}) {
  const name = useId();
  const picked = options.find((o) => o.value === value);
  return (
    <fieldset disabled={disabled}>
      <legend className="sr-only">{label}</legend>
      <div
        className={cn('grid gap-1.5', options.length === 2 ? 'sm:grid-cols-2' : 'sm:grid-cols-3')}
      >
        {options.map((opt) => {
          const selected = value === opt.value;
          return (
            <label
              key={opt.value}
              className={cn(
                'flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-[13px] transition-colors has-[:disabled]:cursor-default has-[:disabled]:opacity-60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-anchor/40',
                selected
                  ? 'border-anchor bg-anchor/[0.06] font-medium text-foreground'
                  : 'border-border text-muted-foreground hover:bg-surface-2 hover:text-foreground',
              )}
            >
              <input
                type="radio"
                name={name}
                value={opt.value}
                checked={selected}
                onChange={() => onChange(opt.value)}
                // A picked radio fires no change when clicked again; report it anyway,
                // so "set all repositories to this" works on the value most have.
                onClick={() => selected && onChange(opt.value)}
                className="sr-only"
              />
              <opt.icon
                className={cn('size-4 shrink-0', selected ? 'text-anchor' : 'text-faint')}
              />
              <span className="min-w-0 flex-1 truncate">{opt.label}</span>
              {selected ? <Check className="size-3.5 shrink-0 text-anchor" /> : null}
            </label>
          );
        })}
      </div>
      {picked ? <p className="mt-2 text-[12px] text-muted-foreground">{picked.describe}</p> : null}
    </fieldset>
  );
}
