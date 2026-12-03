import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** Tailwind-aware className combiner (shadcn convention). */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** A placeholder origin to resolve against: only its sameness matters. */
const INTERNAL_ORIGIN = 'https://app.invalid';

/**
 * Constrain a redirect target (e.g. `/login?next=…`) to an in-app path so a
 * crafted link can't bounce a fresh sign-in to another origin. The value is
 * resolved the way the browser will resolve it — URL parsing drops tabs and
 * newlines and reads `\` as `/`, so `/\t/evil.com` is `//evil.com` — and kept
 * only when it stays on this origin; what comes back is the normalized path,
 * query and hash. Anything carrying a control character or a backslash is
 * refused outright.
 */
export function safeInternalPath(path: string | null, fallback = '/overview'): string {
  if (!path || !path.startsWith('/')) return fallback;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return fallback;
  try {
    const url = new URL(path, INTERNAL_ORIGIN);
    if (url.origin !== INTERNAL_ORIGIN) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}
