'use client';

import { useAuth } from '../auth';
import type { DataMode } from './keys';

/**
 * The data mode every query/mutation keys off: a real cookie session reads and
 * writes through the dashboard API; anything else (the self-issued demo
 * session) stays on the seeded in-memory dataset. Demo caches never expire and
 * demo mutations resolve locally, so the product is fully explorable offline.
 */
export function useDataMode(): DataMode {
  const { session } = useAuth();
  return session?.mode === 'live' ? 'live' : 'demo';
}
