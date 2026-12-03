'use client';

import { RelativeTime } from '@/components/relative-time';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { type UsagePrRow, type UsageRepoRow, formatDuration, formatUsd } from '@/lib/usage';
import Link from 'next/link';

/*
 * The Usage page's tables, on shadcn's Table primitive. Numeric columns are
 * right-aligned in the console's mono `readout` face. The cost column — an
 * estimate of what reviews cost to run, never billed — only renders when the
 * server exposes cost (`costVisible`).
 */

const num = 'readout text-right tabular-nums';

export function RepoUsageTable({
  rows,
  costVisible,
}: {
  rows: UsageRepoRow[];
  costVisible: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-5">Repository</TableHead>
            <TableHead className="hidden text-right sm:table-cell">PRs</TableHead>
            <TableHead className="text-right">Reviews</TableHead>
            <TableHead className="text-right">Findings</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Median time</TableHead>
            {costVisible ? (
              <TableHead
                className="pr-5 text-right"
                title="Estimated cost to run; not billed to you"
              >
                Est. cost
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.repoId}>
              <TableCell className="max-w-[160px] truncate pl-5 font-medium text-foreground sm:max-w-[260px]">
                <Link
                  href={`/repos/${r.repoId}`}
                  className="flex min-w-0 items-center gap-2.5 hover:underline"
                >
                  <RepoAvatar fullName={r.repoFullName} size={20} className="size-5 shrink-0" />
                  <span className="truncate">{r.repoFullName}</span>
                </Link>
              </TableCell>
              <TableCell className={`${num} hidden sm:table-cell`}>
                {r.prsReviewed.toLocaleString('en-US')}
              </TableCell>
              <TableCell className={num}>{r.reviews.toLocaleString('en-US')}</TableCell>
              <TableCell className={num}>{r.issues.toLocaleString('en-US')}</TableCell>
              <TableCell className={`${num} hidden sm:table-cell`}>
                {formatDuration(r.medianTimeToReviewMs)}
              </TableCell>
              {costVisible ? (
                <TableCell className={`${num} pr-5`}>{formatUsd(r.costUsd)}</TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function PrUsageTable({
  rows,
  costVisible,
}: {
  rows: UsagePrRow[];
  costVisible: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-5">Pull request</TableHead>
            <TableHead className="hidden sm:table-cell">Author</TableHead>
            <TableHead className="text-right">Reviews</TableHead>
            <TableHead className="text-right">Findings</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Last review</TableHead>
            {costVisible ? (
              <TableHead
                className="pr-5 text-right"
                title="Estimated cost to run; not billed to you"
              >
                Est. cost
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((pr) => (
            <TableRow key={`${pr.repoId}#${pr.prNumber}`}>
              <TableCell className="max-w-[170px] pl-5 sm:max-w-[340px]">
                <Link
                  href={`/repos/${pr.repoId}/prs/${pr.prNumber}`}
                  className="block truncate font-medium text-foreground hover:underline"
                  title={pr.prTitle ?? undefined}
                >
                  {pr.prTitle ?? `PR #${pr.prNumber}`}
                </Link>
                <p className="readout truncate text-xs text-muted-foreground">
                  {pr.repoFullName} #{pr.prNumber}
                  {pr.failedReviews > 0 ? (
                    <span className="text-critical"> · {pr.failedReviews} failed</span>
                  ) : null}
                </p>
              </TableCell>
              <TableCell className="hidden text-muted-foreground sm:table-cell">
                {pr.prAuthor ?? '—'}
              </TableCell>
              <TableCell className={num}>{pr.reviews.toLocaleString('en-US')}</TableCell>
              <TableCell className={num}>{pr.issues.toLocaleString('en-US')}</TableCell>
              <TableCell className="hidden text-right text-muted-foreground sm:table-cell">
                <RelativeTime iso={pr.lastReviewedAt} />
              </TableCell>
              {costVisible ? (
                <TableCell className={`${num} pr-5`}>{formatUsd(pr.costUsd)}</TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
