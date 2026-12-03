import { cn } from '@/lib/utils';

/** Tently mark — a 5-blade terracotta burst (way-finder). Fill tracks the
 * brand accent so it adapts to light/dark. */
export function LogoMark({ className, size = 22 }: { className?: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 200 200"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <title>Tently</title>
      <g transform="translate(100,100)" fill="var(--anchor)">
        {[0, 72, 144, 216, 288].map((deg) => (
          <path
            key={deg}
            d="M 0,0 C 6,-22 11,-46 9,-65 C 7,-78 4,-86 0,-90 C -4,-86 -7,-78 -9,-65 C -11,-46 -6,-22 0,0 Z"
            transform={`rotate(${deg})`}
          />
        ))}
      </g>
    </svg>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <LogoMark />
      <span className="text-[15px] font-semibold tracking-tight text-foreground">Tently</span>
    </div>
  );
}
