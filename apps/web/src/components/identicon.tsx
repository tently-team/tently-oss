import { cn } from '@/lib/utils';

/**
 * A GitHub-style identicon: a 5×5 horizontally-mirrored pixel pattern on a
 * tinted background, generated deterministically from a seed (the login). No
 * network fetch — we never hotlink a real avatar — so it's stable, offline, and
 * never a real person's photo, while reading like a GitHub default avatar.
 */
export function Identicon({
  seed,
  size = 32,
  className,
}: {
  seed: string;
  size?: number;
  className?: string;
}) {
  const h = hash(seed);
  const hue = h % 360;
  const fill = `hsl(${hue} 58% 48%)`;
  const bg = `hsl(${hue} 30% 90%)`;

  // Fill the 3 left columns (rows 0..4) from well-mixed bits of the single seed
  // hash, then mirror onto the right two so the mark is symmetric, like GitHub's.
  // (Deriving each cell from an avalanche mix — not FNV's low bit, which tracks
  // the input's parity and produces a checkerboard.)
  const cells: Array<[number, number]> = [];
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 3; col++) {
      if ((mix(h, row * 3 + col) & 1) === 1) {
        cells.push([col, row]);
        if (col < 2) cells.push([4 - col, row]);
      }
    }
  }

  return (
    <span
      aria-hidden
      className={cn('inline-block shrink-0 overflow-hidden rounded-full', className)}
      style={{ width: size, height: size }}
    >
      <svg viewBox="-1 -1 7 7" width={size} height={size} shapeRendering="crispEdges" aria-hidden>
        <title>identicon</title>
        <rect x="-1" y="-1" width="7" height="7" fill={bg} />
        {cells.map(([x, y]) => (
          <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={fill} />
        ))}
      </svg>
    </span>
  );
}

/** FNV-1a 32-bit hash → unsigned int. Deterministic and dependency-free. */
function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Mix a hash with an index into a well-avalanched value (murmur3 finalizer),
 * so per-cell bits are independent — no checkerboard artefacts. */
function mix(h: number, i: number): number {
  let x = (h ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}
