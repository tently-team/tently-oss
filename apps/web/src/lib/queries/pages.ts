import type { InfiniteData } from '@tanstack/react-query';

/**
 * Map every page of an infinite query's cached data, preserving pageParams.
 * The optimistic-update helpers in decisions/findings/repos share this.
 */
export function mapPages<TPage>(
  data: InfiniteData<TPage> | undefined,
  transform: (page: TPage) => TPage,
): InfiniteData<TPage> | undefined {
  if (!data) return data;
  return { ...data, pages: data.pages.map(transform) };
}
