import { ConceptIcon } from '@/components/concept-icon';
import type { IconConcept } from '@/lib/icons';
import { cn } from '@/lib/utils';

export function PageShell({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('mx-auto w-full max-w-[960px] px-4 py-8 md:px-6 md:py-10', className)}>
      {children}
    </div>
  );
}

/** A page's h1, after the icon its sidebar item carries (`lib/icons.ts`). */
export function PageTitle({
  concept,
  children,
}: {
  concept?: IconConcept;
  children: React.ReactNode;
}) {
  return (
    <h1 className="flex items-center gap-2.5 text-xl font-semibold tracking-tight text-foreground">
      {concept ? <ConceptIcon concept={concept} className="size-5 text-muted-foreground" /> : null}
      {children}
    </h1>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  concept,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  /** The sidebar icon of the page, shown before the title. */
  concept?: IconConcept;
}) {
  return (
    <div className="mb-7 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <PageTitle concept={concept}>{title}</PageTitle>
        {description ? (
          <p className="mt-1 max-w-xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}
