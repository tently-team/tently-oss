'use client';

import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from '@/components/ui/chart';
import { type SpendMetric, type UsageDay, formatDay, formatUsd, spendSeries } from '@/lib/usage';
import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';

/*
 * The Usage page's daily series, on shadcn's chart primitives (Recharts). Colors
 * come from the console's semantic tokens through ChartConfig, so light/dark
 * follow the theme. Days are UTC buckets (`YYYY-MM-DD`).
 */

const reviewsConfig = {
  reviews: { label: 'Reviews', color: 'var(--info)' },
  failed: { label: 'Failed', color: 'var(--critical)' },
} satisfies ChartConfig;

const issuesConfig = {
  high: { label: 'High / critical', color: 'var(--critical)' },
  other: { label: 'Other', color: 'var(--faint)' },
} satisfies ChartConfig;

const costConfig = {
  value: { label: 'Est. cost', color: 'var(--anchor)' },
} satisfies ChartConfig;

/** Dollar ticks for the cost axis, one precision per range (`$0.045`, `$2.50`, `$12`). */
function axisUsd(v: number): string {
  if (v === 0) return '$0';
  if (v < 1) return `$${v.toFixed(3)}`;
  return v < 10 ? `$${v.toFixed(2)}` : `$${Math.round(v)}`;
}

/** Thin tick labels: every day for a week, fewer for 30/90 days. */
function tickInterval(days: number): number {
  return days <= 7 ? 0 : days <= 30 ? 4 : 13;
}

const axisProps = {
  tickLine: false,
  axisLine: false,
  tickMargin: 8,
} as const;

export function ReviewsChart({ daily }: { daily: UsageDay[] }) {
  return (
    <ChartContainer config={reviewsConfig} className="aspect-auto h-[220px] w-full">
      <BarChart data={daily} margin={{ left: 0, right: 4, top: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="date"
          {...axisProps}
          interval={tickInterval(daily.length)}
          tickFormatter={formatDay}
        />
        <YAxis {...axisProps} allowDecimals={false} width={32} />
        <ChartTooltip
          cursor={false}
          content={<ChartTooltipContent labelFormatter={(d) => formatDay(String(d))} />}
        />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="reviews" stackId="r" fill="var(--color-reviews)" />
        <Bar dataKey="failed" stackId="r" fill="var(--color-failed)" />
      </BarChart>
    </ChartContainer>
  );
}

export function IssuesChart({ daily }: { daily: UsageDay[] }) {
  const data = daily.map((d) => ({
    date: d.date,
    high: d.highSeverityIssues,
    other: d.issues - d.highSeverityIssues,
  }));
  return (
    <ChartContainer config={issuesConfig} className="aspect-auto h-[220px] w-full">
      <BarChart data={data} margin={{ left: 0, right: 4, top: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="date"
          {...axisProps}
          interval={tickInterval(data.length)}
          tickFormatter={formatDay}
        />
        <YAxis {...axisProps} allowDecimals={false} width={32} />
        <ChartTooltip
          cursor={false}
          content={<ChartTooltipContent labelFormatter={(d) => formatDay(String(d))} />}
        />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="high" stackId="i" fill="var(--color-high)" />
        <Bar dataKey="other" stackId="i" fill="var(--color-other)" radius={[3, 3, 0, 0]} />
      </BarChart>
    </ChartContainer>
  );
}

/**
 * What reviews cost per day, all-in (model calls + review sandbox + decision
 * ranking), as one number: the day's total, or — `perReview` — a trend line of
 * the day's cost divided by its reviews (a jump is a model, prompt or PR-size
 * change).
 */
export function CostChart({ daily, metric }: { daily: UsageDay[]; metric: SpendMetric }) {
  const data = spendSeries(daily, metric);
  const tooltip = (
    <ChartTooltip
      cursor={false}
      content={
        <ChartTooltipContent
          hideIndicator
          labelFormatter={(d) => formatDay(String(d))}
          formatter={(value) => (
            <span className="readout text-foreground">
              {formatUsd(Number(value))}
              {metric === 'perReview' ? ' per review' : ''}
            </span>
          )}
        />
      }
    />
  );
  const xAxis = (
    <XAxis
      dataKey="date"
      {...axisProps}
      interval={tickInterval(data.length)}
      tickFormatter={formatDay}
    />
  );
  const yAxis = <YAxis {...axisProps} width={56} tickFormatter={axisUsd} />;

  return (
    <ChartContainer config={costConfig} className="aspect-auto h-[220px] w-full">
      {metric === 'total' ? (
        <BarChart data={data} margin={{ left: 0, right: 4, top: 4 }}>
          <CartesianGrid vertical={false} />
          {xAxis}
          {yAxis}
          {tooltip}
          <Bar dataKey="value" fill="var(--color-value)" radius={[3, 3, 0, 0]} />
        </BarChart>
      ) : (
        <LineChart data={data} margin={{ left: 0, right: 4, top: 4 }}>
          <CartesianGrid vertical={false} />
          {xAxis}
          {yAxis}
          {tooltip}
          <Line
            dataKey="value"
            type="monotone"
            connectNulls
            stroke="var(--color-value)"
            strokeWidth={1.5}
            dot={{ r: 2, fill: 'var(--color-value)' }}
          />
        </LineChart>
      )}
    </ChartContainer>
  );
}
