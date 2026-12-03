'use client';

import { cn } from '@/lib/utils';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * Tasteful markdown renderer for finding bodies and decision rationales.
 *
 * These strings are markdown — headings (usually `###`), bold, lists, inline
 * code, and fenced code blocks (often quoted diffs). We map each element to the
 * app's Tailwind tokens instead of shipping a stylesheet or a syntax
 * highlighter: code fences are clean bordered monospace blocks that scroll
 * horizontally on their own so a long diff line never widens the sheet.
 *
 * react-markdown does not use `dangerouslySetInnerHTML`, so it is safe to feed
 * it untrusted diff content (raw HTML in the source is escaped, not rendered).
 */

const components: Components = {
  h1: ({ children }) => (
    <h3 className="mt-5 mb-2 text-sm font-semibold leading-snug tracking-tight text-foreground first:mt-0">
      {children}
    </h3>
  ),
  h2: ({ children }) => (
    <h4 className="mt-5 mb-2 text-sm font-semibold leading-snug tracking-tight text-foreground first:mt-0">
      {children}
    </h4>
  ),
  h3: ({ children }) => (
    <h5 className="mt-4 mb-1.5 text-[13px] font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h5>
  ),
  h4: ({ children }) => (
    <h6 className="mt-4 mb-1.5 text-[13px] font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h6>
  ),
  h5: ({ children }) => (
    <h6 className="mt-4 mb-1.5 text-[13px] font-semibold leading-snug text-foreground first:mt-0">
      {children}
    </h6>
  ),
  h6: ({ children }) => (
    <h6 className="mt-4 mb-1.5 text-xs font-semibold uppercase tracking-wide text-faint first:mt-0">
      {children}
    </h6>
  ),
  p: ({ children }) => <p className="my-2 leading-relaxed first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => (
    <ul className="my-2 list-disc space-y-1 pl-5 marker:text-faint">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 list-decimal space-y-1 pl-5 marker:text-faint">{children}</ol>
  ),
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-anchor underline underline-offset-2 hover:no-underline"
    >
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-border-strong pl-3 text-muted-foreground italic">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-4 border-border" />,
  // `code` fires for both inline spans and the child of a fenced `pre`. A fenced
  // block is tagged with a `language-*` class, or — for a fence with no language
  // — its text spans multiple lines; either way we stay minimal and let `pre`
  // own the block styling. Everything else is a subtle inline chip.
  // `node` is react-markdown's internal AST handle; drop it so it never leaks
  // onto the DOM as an invalid attribute.
  code: ({ node: _node, className, children, ...props }) => {
    const hasLanguage = typeof className === 'string' && className.includes('language-');
    const text = typeof children === 'string' ? children : '';
    const isBlock = hasLanguage || text.includes('\n');
    if (isBlock) {
      // Render line-by-line with GitHub-style diff coloring (+ green / - red).
      // `w-max min-w-full` lets a long line overflow so the `pre` scrolls it,
      // rather than the line widening the whole sheet.
      const lines = text.replace(/\n$/, '').split('\n');
      return (
        <code
          className={cn('readout block w-max min-w-full text-[12px] leading-relaxed', className)}
          {...props}
        >
          {lines.map((line, i) => {
            const added = /^\+(?!\+)/.test(line);
            const removed = /^-(?!-)/.test(line);
            const meta = /^@@/.test(line);
            return (
              <span
                key={`${i}:${line}`}
                className={cn(
                  'block whitespace-pre px-3',
                  added && 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
                  removed && 'bg-rose-500/10 text-rose-700 dark:text-rose-300',
                  meta && 'text-anchor',
                )}
              >
                {line === '' ? ' ' : line}
              </span>
            );
          })}
        </code>
      );
    }
    return (
      <code className="readout rounded bg-surface-2 px-1 py-0.5 text-[0.85em] text-foreground">
        {children}
      </code>
    );
  },
  // Bounded scroll box: `min-w-0 max-w-full` lets it shrink so the inner `w-max`
  // code overflows and scrolls horizontally instead of widening the sheet.
  // Padding lives on each line so the diff-line backgrounds span full width.
  pre: ({ children }) => (
    <pre className="my-3 min-w-0 max-w-full overflow-x-auto rounded-md border border-border bg-surface-2 py-3 text-[12px] leading-relaxed text-muted-foreground">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-3 max-w-full overflow-x-auto rounded-md border border-border">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-surface-2">{children}</thead>,
  th: ({ children }) => (
    <th className="border-b border-border px-2.5 py-1.5 font-medium text-foreground">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-b border-border px-2.5 py-1.5 align-top">{children}</td>
  ),
};

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn('w-full min-w-0 break-words text-[13px] text-muted-foreground', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
