'use client';

import { Button } from '@/components/ui/button';
import { IconTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import { Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

/** Write `text` to the clipboard, guarded for SSR / unsupported runtimes. */
async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy-to-clipboard button that flips to a check for a moment on success. When
 * the browser refuses the clipboard (no permission, an insecure origin) it says
 * so, rather than looking like it worked.
 */
export function CopyButton({
  value,
  label = 'Copy',
  className,
  size = 'sm',
  variant = 'outline',
  tooltip = true,
}: {
  value: string;
  label?: string;
  className?: string;
  size?: 'sm' | 'icon-sm';
  variant?: 'outline' | 'ghost' | 'subtle';
  /** Show a hover label on the icon-only variant. Off where context is clear. */
  tooltip?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const onCopy = useCallback(async () => {
    const ok = await writeClipboard(value);
    if (!ok) {
      toast.error('Couldn’t copy', {
        id: 'copy-failed',
        description: 'Your browser blocked the clipboard. Select the text and copy it instead.',
      });
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  }, [value]);

  const iconOnly = size === 'icon-sm';
  const button = (
    <Button
      type="button"
      variant={variant}
      size={size}
      className={className}
      onClick={onCopy}
      aria-label={iconOnly ? (copied ? 'Copied' : label) : undefined}
    >
      {copied ? <Check className="text-success" /> : <Copy />}
      {iconOnly ? null : copied ? 'Copied' : label}
    </Button>
  );

  // The icon-only variant has no visible text, so surface the intent on hover
  // (unless the surrounding context already makes it obvious).
  return iconOnly && tooltip ? (
    <IconTooltip label={copied ? 'Copied' : label}>{button}</IconTooltip>
  ) : (
    button
  );
}

/**
 * A monospace code block with a copy affordance in the corner. Horizontal
 * scroll is contained so a long command never pushes the page sideways. Set
 * `wrap` for multi-line JSON that should soft-wrap instead of scroll.
 */
export function CopyBlock({
  code,
  className,
  wrap = false,
  'aria-label': ariaLabel,
}: {
  code: string;
  className?: string;
  wrap?: boolean;
  'aria-label'?: string;
}) {
  return (
    <div
      className={cn('group relative rounded-lg border border-border bg-surface-2/60', className)}
    >
      <div className="absolute right-2 top-2 z-10">
        <CopyButton
          value={code}
          size="icon-sm"
          variant="subtle"
          className="opacity-80 transition-opacity hover:opacity-100"
        />
      </div>
      <pre
        aria-label={ariaLabel}
        className={cn(
          'readout overflow-x-auto p-3.5 pr-12 text-[12.5px] leading-relaxed text-foreground',
          wrap && 'whitespace-pre-wrap break-words',
        )}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}
